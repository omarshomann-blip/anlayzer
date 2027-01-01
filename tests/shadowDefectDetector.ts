/**
 * ChessLab V9 — Release Hardening: Deterministic Shadow Run Defect Detector
 *
 * Replaces the previous hardcoded `defectsFound: 0` and magic `0.1%` threshold
 * with genuine contract, chess-legality, perspective, WDL, mate, terminal,
 * completeness, and reporting consistency checks.
 */
import { Chess } from 'chess.js';
import type { AnalysisReportV9, IntegrityViolation, MoveRecordV9, PositionEvaluationV9 } from '../v9/reporting';

export type ShadowFindingCategory =
  | 'expected_semantic_difference'
  | 'actual_functional_defect'
  | 'invalid_input'
  | 'engine_failure'
  | 'reporting_inconsistency'
  | 'incomplete_analysis';

export interface ShadowFinding {
  id: string;
  category: ShadowFindingCategory;
  rule: string;
  gameId: string;
  ply: number | null;
  reason: string;
  evidence: Record<string, unknown>;
}

export interface ShadowMoveEvidence {
  ply: number;
  san: string;
  uci: string;
  sideToMove: 'w' | 'b';
  fenBefore: string;
  fenAfter: string;
  beforeBestMoveUci: string | null;
  beforeOk: boolean;
  afterOk: boolean;
  beforeStopReason: string;
  afterStopReason: string;
  v8SigmoidWinWhitePct: number | null;
  v8WinLossPct: number | null;
  v9Move: MoveRecordV9;
}

export interface ShadowDetectionInput {
  gameId: string;
  report: AnalysisReportV9;
  integrityViolations: IntegrityViolation[];
  moves: ShadowMoveEvidence[];
}

export interface ShadowDetectionResult {
  gameId: string;
  defectsFound: number;
  countsByCategory: Record<ShadowFindingCategory, number>;
  findings: ShadowFinding[];
  defects: ShadowFinding[];
  expectedSemanticDifferences: ShadowFinding[];
}

const DEFECT_CATEGORIES: ReadonlySet<ShadowFindingCategory> = new Set([
  'actual_functional_defect',
  'engine_failure',
  'reporting_inconsistency',
  'incomplete_analysis',
]);

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function isLegalMoveInFen(fen: string, uci: string): boolean {
  if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) return false;
  try {
    const c = new Chess(fen);
    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    const promotion = uci.length === 5 ? uci[4] : undefined;
    const mv = c.move({ from, to, ...(promotion ? { promotion } : {}) });
    return Boolean(mv);
  } catch {
    return false;
  }
}

function expectedPctWhiteFromWdl(wdl: { win: number; draw: number; loss: number }): number | null {
  const sum = wdl.win + wdl.draw + wdl.loss;
  if (sum <= 0) return null;
  return ((wdl.win + 0.5 * wdl.draw) / sum) * 100;
}

function checkEvaluationInvariants(
  ev: PositionEvaluationV9,
  gameId: string,
  ply: number | null,
  label: 'before' | 'after',
  push: (f: Omit<ShadowFinding, 'id'>) => void,
): void {
  // 1. WDL normalization & exact expected score consistency
  if (ev.wdlWhite !== null) {
    const { win, draw, loss } = ev.wdlWhite;
    const intsOk =
      Number.isInteger(win) &&
      Number.isInteger(draw) &&
      Number.isInteger(loss) &&
      win >= 0 &&
      win <= 1000 &&
      draw >= 0 &&
      draw <= 1000 &&
      loss >= 0 &&
      loss <= 1000;
    const sum = win + draw + loss;
    if (!intsOk || sum < 998 || sum > 1002) {
      push({
        category: 'actual_functional_defect',
        rule: 'WDL_NORMALIZATION_INVALID',
        gameId,
        ply,
        reason: `WDL values (${win}/${draw}/${loss}, sum=${sum}) violate [0..1000] / sum≈1000 invariant (${label}).`,
        evidence: { label, wdlWhite: ev.wdlWhite, sum },
      });
    } else if (ev.expectedScoreSource === 'wdl_exact' && ev.expectedScorePctWhite !== null) {
      const calc = expectedPctWhiteFromWdl(ev.wdlWhite);
      if (calc !== null && Math.abs(ev.expectedScorePctWhite - calc) > 0.1) {
        push({
          category: 'actual_functional_defect',
          rule: 'WDL_EXPECTED_SCORE_MISMATCH',
          gameId,
          ply,
          reason: `expectedScorePctWhite (${ev.expectedScorePctWhite}) contradicts exact WDL formula (${round2(calc)}) (${label}).`,
          evidence: { label, wdlWhite: ev.wdlWhite, reported: ev.expectedScorePctWhite, computed: round2(calc) },
        });
      }
    }
  }

  // 2. Mate expected score perspective
  if (ev.score.kind === 'mate') {
    const expected = ev.score.mateInWhite > 0 ? 100 : ev.score.mateInWhite < 0 ? 0 : null;
    if (expected === null || ev.expectedScorePctWhite !== expected) {
      push({
        category: 'actual_functional_defect',
        rule: 'MATE_EXPECTED_SCORE_MISMATCH',
        gameId,
        ply,
        reason: `Mate score mateInWhite=${ev.score.mateInWhite} has inconsistent expectedScorePctWhite=${ev.expectedScorePctWhite}.`,
        evidence: { label, score: ev.score, expectedScorePctWhite: ev.expectedScorePctWhite, expected },
      });
    }
  }

  // 3. Terminal state expected score consistency
  if (ev.score.kind === 'terminal') {
    const expected =
      ev.score.outcome === 'white_wins' ? 100 : ev.score.outcome === 'black_wins' ? 0 : 50;
    if (ev.expectedScorePctWhite !== expected) {
      push({
        category: 'actual_functional_defect',
        rule: 'TERMINAL_EXPECTED_SCORE_MISMATCH',
        gameId,
        ply,
        reason: `Terminal outcome ${ev.score.outcome} expected ${expected}%, got ${ev.expectedScorePctWhite}%.`,
        evidence: { label, score: ev.score, expectedScorePctWhite: ev.expectedScorePctWhite, expected },
      });
    }
  }
}

export function detectShadowDefects(input: ShadowDetectionInput): ShadowDetectionResult {
  const { gameId, report, integrityViolations, moves } = input;
  const findings: ShadowFinding[] = [];
  let seq = 0;

  const push = (f: Omit<ShadowFinding, 'id'>) => {
    seq += 1;
    findings.push({ id: `${gameId}-f${seq}`, ...f });
  };

  // A. Report integrity gate violations
  for (const v of integrityViolations) {
    push({
      category: 'reporting_inconsistency',
      rule: `INTEGRITY_${v.ruleId}`,
      gameId,
      ply: null,
      reason: v.message,
      evidence: { path: v.path, ruleId: v.ruleId },
    });
  }

  // B. Report completeness & numeric contradictions
  if (report.completeness.analyzedPlyCount !== report.moves.length) {
    push({
      category: 'reporting_inconsistency',
      rule: 'ANALYZED_PLY_COUNT_MISMATCH',
      gameId,
      ply: null,
      reason: `analyzedPlyCount (${report.completeness.analyzedPlyCount}) !== moves.length (${report.moves.length}).`,
      evidence: {
        analyzedPlyCount: report.completeness.analyzedPlyCount,
        movesLength: report.moves.length,
      },
    });
  }

  if (report.status === 'complete') {
    if (report.errors.length > 0 || report.completeness.failedPlies.length > 0) {
      push({
        category: 'reporting_inconsistency',
        rule: 'COMPLETE_STATUS_WITH_ERRORS',
        gameId,
        ply: null,
        reason: `Report marked 'complete' while containing ${report.errors.length} error(s) and ${report.completeness.failedPlies.length} failed plies.`,
        evidence: {
          errorCount: report.errors.length,
          failedPlies: report.completeness.failedPlies,
        },
      });
    }
    if (
      report.completeness.expectedPlyCount !== null &&
      report.moves.length !== report.completeness.expectedPlyCount
    ) {
      push({
        category: 'incomplete_analysis',
        rule: 'COMPLETE_MISSING_EXPECTED_PLIES',
        gameId,
        ply: null,
        reason: `Report marked 'complete' with ${report.moves.length} moves out of ${report.completeness.expectedPlyCount} expected.`,
        evidence: {
          movesLength: report.moves.length,
          expectedPlyCount: report.completeness.expectedPlyCount,
        },
      });
    }
  }

  const expectedFailed = report.completeness.failedPlies.length;
  const expectedAnalyzed = report.moves.length - expectedFailed;
  if (
    report.summary.moveCountByStatus.analyzed !== expectedAnalyzed ||
    report.summary.moveCountByStatus.failed !== expectedFailed
  ) {
    push({
      category: 'reporting_inconsistency',
      rule: 'SUMMARY_MOVE_COUNTS_CONTRADICTION',
      gameId,
      ply: null,
      reason: 'summary.moveCountByStatus contradicts moves.length and failedPlies.',
      evidence: {
        moveCountByStatus: report.summary.moveCountByStatus,
        expectedAnalyzed,
        expectedFailed,
      },
    });
  }

  // C. Calibration honesty check (must remain null while blocked/pending)
  if (report.summary.accuracyStatus === 'PENDING_SPEC_AND_VALIDATION') {
    if (report.summary.whiteAccuracyPct !== null || report.summary.blackAccuracyPct !== null) {
      push({
        category: 'reporting_inconsistency',
        rule: 'UNAPPROVED_ACCURACY_FABRICATED',
        gameId,
        ply: null,
        reason: 'Accuracy percentages must be null while accuracyStatus is PENDING_SPEC_AND_VALIDATION.',
        evidence: {
          whiteAccuracyPct: report.summary.whiteAccuracyPct,
          blackAccuracyPct: report.summary.blackAccuracyPct,
        },
      });
    }
  }

  // D. Per-move deep invariant, engine, legality, mate, promotion & perspective checks
  for (const me of moves) {
    const mv = me.v9Move;

    // D1. Engine failure check
    if (!me.beforeOk || !me.afterOk) {
      push({
        category: 'engine_failure',
        rule: 'ENGINE_EVAL_FAILED',
        gameId,
        ply: mv.ply,
        reason: `Engine failed for ply ${mv.ply} (beforeOk=${me.beforeOk}, afterOk=${me.afterOk}).`,
        evidence: {
          beforeStopReason: me.beforeStopReason,
          afterStopReason: me.afterStopReason,
        },
      });
    }

    // D2. Incomplete move evaluations
    if (!mv.evalBefore || !mv.evalAfter) {
      push({
        category: 'incomplete_analysis',
        rule: 'MOVE_MISSING_EVALUATION',
        gameId,
        ply: mv.ply,
        reason: `Ply ${mv.ply} (${mv.san}) is missing evalBefore or evalAfter.`,
        evidence: { hasBefore: Boolean(mv.evalBefore), hasAfter: Boolean(mv.evalAfter) },
      });
      continue;
    }

    // D3. Played move legality & FEN transition validity
    if (!isLegalMoveInFen(me.fenBefore, me.uci)) {
      push({
        category: 'actual_functional_defect',
        rule: 'ILLEGAL_PLAYED_MOVE',
        gameId,
        ply: mv.ply,
        reason: `Played move ${mv.uci} (${mv.san}) is illegal in fenBefore.`,
        evidence: { fenBefore: me.fenBefore, uci: me.uci, san: mv.san },
      });
    }

    // D4. Best move legality (when engine evaluated non-terminal position)
    if (me.beforeBestMoveUci !== null && mv.evalBefore.score.kind !== 'terminal') {
      if (!isLegalMoveInFen(me.fenBefore, me.beforeBestMoveUci)) {
        push({
          category: 'actual_functional_defect',
          rule: 'ILLEGAL_ENGINE_BESTMOVE',
          gameId,
          ply: mv.ply,
          reason: `Engine bestMove ${me.beforeBestMoveUci} is illegal in fenBefore at ply ${mv.ply}.`,
          evidence: { fenBefore: me.fenBefore, bestMoveUci: me.beforeBestMoveUci },
        });
      }
    }

    // D5. Promotion metadata consistency
    const uciHasPromotion = me.uci.length === 5 && /[qrbn]/.test(me.uci[4]);
    if (uciHasPromotion !== mv.isPromotion) {
      push({
        category: 'actual_functional_defect',
        rule: 'PROMOTION_FLAG_MISMATCH',
        gameId,
        ply: mv.ply,
        reason: `Promotion flag (${mv.isPromotion}) disagrees with UCI '${me.uci}' at ply ${mv.ply}.`,
        evidence: { uci: me.uci, isPromotion: mv.isPromotion },
      });
    }

    // D6. Classification must stay null while unapproved
    if (report.summary.accuracyStatus === 'PENDING_SPEC_AND_VALIDATION' && mv.classification !== null) {
      push({
        category: 'reporting_inconsistency',
        rule: 'UNAPPROVED_CLASSIFICATION_LEAK',
        gameId,
        ply: mv.ply,
        reason: `Move classification must be null while unapproved, got '${String(mv.classification)}'.`,
        evidence: { classification: mv.classification },
      });
    }

    // D7. Eval invariants (WDL, mate, terminal)
    checkEvaluationInvariants(mv.evalBefore, gameId, mv.ply, 'before', push);
    checkEvaluationInvariants(mv.evalAfter, gameId, mv.ply, 'after', push);

    // D8. Forced mate missed / allowed transition semantics
    const bScore = mv.evalBefore.score;
    const aScore = mv.evalAfter.score;
    const moverSign = mv.sideToMove === 'w' ? 1 : -1;

    if (bScore.kind === 'mate' && bScore.mateInWhite * moverSign > 0) {
      // Mover had a forced mate before the move
      if (aScore.kind === 'cp' && mv.lossTransitionKind !== 'mate_for_to_cp') {
        push({
          category: 'actual_functional_defect',
          rule: 'MISSED_FORCED_MATE_TRANSITION_MISLABELED',
          gameId,
          ply: mv.ply,
          reason: `Mover dropped forced mate to CP at ply ${mv.ply}, expected transition 'mate_for_to_cp', got '${mv.lossTransitionKind}'.`,
          evidence: { beforeScore: bScore, afterScore: aScore, lossTransitionKind: mv.lossTransitionKind },
        });
      }
      if (aScore.kind === 'mate' && aScore.mateInWhite * moverSign < 0 && mv.lossTransitionKind !== 'mate_for_to_mate_against') {
        push({
          category: 'actual_functional_defect',
          rule: 'MATE_REVERSAL_MISLABELED',
          gameId,
          ply: mv.ply,
          reason: `Mover reversed forced mate into getting mated, got transition '${mv.lossTransitionKind}'.`,
          evidence: { beforeScore: bScore, afterScore: aScore, lossTransitionKind: mv.lossTransitionKind },
        });
      }
    }

    if (bScore.kind === 'cp' && aScore.kind === 'mate' && aScore.mateInWhite * moverSign < 0) {
      if (mv.lossTransitionKind !== 'cp_to_mate_against') {
        push({
          category: 'actual_functional_defect',
          rule: 'ALLOWED_MATE_TRANSITION_MISLABELED',
          gameId,
          ply: mv.ply,
          reason: `Mover allowed forced mate from CP at ply ${mv.ply}, expected 'cp_to_mate_against', got '${mv.lossTransitionKind}'.`,
          evidence: { beforeScore: bScore, afterScore: aScore, lossTransitionKind: mv.lossTransitionKind },
        });
      }
    }

    // D9. cpLoss contract checks (exact CP math on cp_to_cp, null on ALL mate/terminal transitions)
    if (bScore.kind === 'cp' && aScore.kind === 'cp') {
      const moverBeforeCp = bScore.cpWhite * moverSign;
      const moverAfterCp = aScore.cpWhite * moverSign;
      const expectedCpLoss = Math.max(0, Math.round(moverBeforeCp - moverAfterCp));
      if (mv.cpLoss !== expectedCpLoss) {
        push({
          category: 'actual_functional_defect',
          rule: 'CP_LOSS_CALCULATION_MISMATCH',
          gameId,
          ply: mv.ply,
          reason: `cpLoss (${mv.cpLoss}) disagrees with mover perspective formula (${expectedCpLoss}) at ply ${mv.ply}.`,
          evidence: {
            sideToMove: mv.sideToMove,
            cpWhiteBefore: bScore.cpWhite,
            cpWhiteAfter: aScore.cpWhite,
            reportedCpLoss: mv.cpLoss,
            expectedCpLoss,
          },
        });
      }
    } else if (mv.cpLoss !== null) {
      push({
        category: 'actual_functional_defect',
        rule: 'NON_NULL_CP_LOSS_ON_MATE_OR_TERMINAL',
        gameId,
        ply: mv.ply,
        reason: `cpLoss must be null for non-CP transitions (${bScore.kind}->${aScore.kind}), got ${mv.cpLoss}.`,
        evidence: { beforeKind: bScore.kind, afterKind: aScore.kind, cpLoss: mv.cpLoss },
      });
    }

    // D10. Mover perspective expectedScoreLossPct check
    const eBeforeW = mv.evalBefore.expectedScorePctWhite;
    const eAfterW = mv.evalAfter.expectedScorePctWhite;
    if (eBeforeW !== null && eAfterW !== null) {
      const moverBefore = mv.sideToMove === 'w' ? eBeforeW : 100 - eBeforeW;
      const moverAfter = mv.sideToMove === 'w' ? eAfterW : 100 - eAfterW;
      const expectedDelta = round2(moverAfter - moverBefore);
      const expectedLoss = round2(Math.max(0, moverBefore - moverAfter));
      if (
        mv.rawMoverExpectedScoreDeltaPct === null ||
        Math.abs(mv.rawMoverExpectedScoreDeltaPct - expectedDelta) > 0.11
      ) {
        push({
          category: 'actual_functional_defect',
          rule: 'PERSPECTIVE_DELTA_INVERTED_OR_WRONG',
          gameId,
          ply: mv.ply,
          reason: `rawMoverExpectedScoreDeltaPct (${mv.rawMoverExpectedScoreDeltaPct}) disagrees with ${mv.sideToMove} perspective (${expectedDelta}).`,
          evidence: { sideToMove: mv.sideToMove, eBeforeW, eAfterW, reported: mv.rawMoverExpectedScoreDeltaPct, expectedDelta },
        });
      }
      if (mv.expectedScoreLossPct === null || Math.abs(mv.expectedScoreLossPct - expectedLoss) > 0.11) {
        push({
          category: 'actual_functional_defect',
          rule: 'EXPECTED_SCORE_LOSS_WRONG',
          gameId,
          ply: mv.ply,
          reason: `expectedScoreLossPct (${mv.expectedScoreLossPct}) disagrees with ${mv.sideToMove} perspective loss (${expectedLoss}).`,
          evidence: { sideToMove: mv.sideToMove, eBeforeW, eAfterW, reported: mv.expectedScoreLossPct, expectedLoss },
        });
      }
    }

    // D11. Terminal position check against actual chess.js board state
    try {
      const boardAfter = new Chess(me.fenAfter);
      if (boardAfter.isCheckmate()) {
        const expectedOutcome = boardAfter.turn() === 'w' ? 'black_wins' : 'white_wins';
        if (aScore.kind !== 'terminal' || aScore.outcome !== expectedOutcome || aScore.reason !== 'checkmate') {
          push({
            category: 'actual_functional_defect',
            rule: 'CHECKMATE_TERMINAL_OUTCOME_WRONG',
            gameId,
            ply: mv.ply,
            reason: `Board after ply ${mv.ply} is checkmate (${expectedOutcome}), got score=${JSON.stringify(aScore)}.`,
            evidence: { fenAfter: me.fenAfter, expectedOutcome, actualScore: aScore },
          });
        }
      } else if (boardAfter.isStalemate()) {
        if (aScore.kind !== 'terminal' || aScore.outcome !== 'draw' || aScore.reason !== 'stalemate') {
          push({
            category: 'actual_functional_defect',
            rule: 'STALEMATE_TERMINAL_OUTCOME_WRONG',
            gameId,
            ply: mv.ply,
            reason: `Board after ply ${mv.ply} is stalemate, got score=${JSON.stringify(aScore)}.`,
            evidence: { fenAfter: me.fenAfter, actualScore: aScore },
          });
        }
      }
    } catch {
      push({
        category: 'invalid_input',
        rule: 'INVALID_FEN_AFTER',
        gameId,
        ply: mv.ply,
        reason: `Could not parse fenAfter '${me.fenAfter}' at ply ${mv.ply}.`,
        evidence: { fenAfter: me.fenAfter },
      });
    }

    // D12. Semantic contract difference tracking (by semantic source, NOT a magic percentage threshold!)
    if (
      me.v8SigmoidWinWhitePct !== null &&
      eAfterW !== null &&
      mv.evalAfter.expectedScoreSource === 'wdl_exact' &&
      mv.evalAfter.wdlWhite !== null
    ) {
      if (round2(eAfterW) !== round2(me.v8SigmoidWinWhitePct)) {
        push({
          category: 'expected_semantic_difference',
          rule: 'WDL_EXACT_VS_V8_SIGMOID',
          gameId,
          ply: mv.ply,
          reason: `Intentional contract shift: Stockfish exact WDL (${round2(eAfterW)}%) differs from V8 CP sigmoid curve (${round2(me.v8SigmoidWinWhitePct)}%).`,
          evidence: {
            v8SigmoidWinWhitePct: round2(me.v8SigmoidWinWhitePct),
            v9ExpectedScorePctWhite: round2(eAfterW),
            diffPct: round2(Math.abs(eAfterW - me.v8SigmoidWinWhitePct)),
            wdlWhite: mv.evalAfter.wdlWhite,
            expectedScoreSource: mv.evalAfter.expectedScoreSource,
          },
        });
      }
    }

    if ((bScore.kind !== 'cp' || aScore.kind !== 'cp') && mv.cpLoss === null) {
      push({
        category: 'expected_semantic_difference',
        rule: 'NON_CP_TRANSITION_NULL_CP_LOSS',
        gameId,
        ply: mv.ply,
        reason: `Intentional contract shift: cpLoss is explicitly null on ${bScore.kind}→${aScore.kind} (${mv.lossTransitionKind}).`,
        evidence: {
          beforeKind: bScore.kind,
          afterKind: aScore.kind,
          lossTransitionKind: mv.lossTransitionKind,
        },
      });
    }
  }

  const countsByCategory: Record<ShadowFindingCategory, number> = {
    expected_semantic_difference: 0,
    actual_functional_defect: 0,
    invalid_input: 0,
    engine_failure: 0,
    reporting_inconsistency: 0,
    incomplete_analysis: 0,
  };

  for (const f of findings) {
    countsByCategory[f.category] += 1;
  }

  const defects = findings.filter((f) => DEFECT_CATEGORIES.has(f.category));
  const expectedSemanticDifferences = findings.filter(
    (f) => f.category === 'expected_semantic_difference',
  );

  return {
    gameId,
    defectsFound: defects.length,
    countsByCategory,
    findings,
    defects,
    expectedSemanticDifferences,
  };
}
