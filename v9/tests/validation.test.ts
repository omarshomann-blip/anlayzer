import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { validateFenStrict, validatePgnStrict } from '../validation/index';

const FIXTURES_PATH = path.resolve(process.cwd(), 'v9/tests/validation_fixtures.json');
const fixtures = JSON.parse(fs.readFileSync(FIXTURES_PATH, 'utf8'));

describe('ChessLab V9 Phase 2 Stage A — FEN & PGN Validation', () => {
  it('validates all FEN fixture cases (valid, edge-legal, and illegal)', () => {
    for (const tc of fixtures.fenCases) {
      const res = validateFenStrict(tc.fen);
      assert.equal(res.valid, tc.expectedValid, `${tc.id}: valid mismatch, errors=${JSON.stringify(res.errors)}`);

      if (tc.expectedValid) {
        assert.equal(res.errors.length, 0, tc.id);
        assert.equal(res.analysisErrors.length, 0, tc.id);
        assert.equal(res.inCheck, tc.expectedInCheck, `${tc.id}: inCheck mismatch`);
        assert.equal(res.terminal?.reason ?? null, tc.expectedTerminalReason, `${tc.id}: terminal mismatch`);
        assert.equal(res.fen, tc.fen.trim(), `${tc.id}: must not silently alter valid FEN`);
      } else {
        assert.ok(res.errors.length >= 1, `${tc.id}: expected at least 1 error`);
        const codes = res.errors.map((e) => e.code);
        assert.ok(
          codes.includes(tc.expectedErrorCode),
          `${tc.id}: expected code ${tc.expectedErrorCode}, got ${JSON.stringify(codes)}`,
        );
        // Verify Phase 1 errorRecord exact shape compatibility ({ code, message, ply })
        for (const ae of res.analysisErrors) {
          assert.deepEqual(Object.keys(ae).sort(), ['code', 'message', 'ply']);
          assert.ok(typeof ae.code === 'string' && ae.code.length > 0);
          assert.ok(typeof ae.message === 'string' && ae.message.length > 0);
          assert.ok(ae.ply === null || (Number.isInteger(ae.ply) && ae.ply >= 1));
        }
      }
    }
  });

  it('rejects non-string inputs without throwing', () => {
    assert.equal(validateFenStrict(null).errors[0]?.code, 'INPUT_NOT_STRING');
    assert.equal(validatePgnStrict(undefined).errors[0]?.code, 'INPUT_NOT_STRING');
  });

  it('validates all PGN fixture cases including multi-game, coordinates, and strict no-guessing', () => {
    for (const tc of fixtures.pgnCases) {
      const res = validatePgnStrict(tc.pgn);
      assert.equal(res.status, tc.expectedStatus, `${tc.id}: got status=${res.status}, errors=${JSON.stringify(res.errors)}`);

      if (tc.expectedGameCount !== undefined) {
        assert.equal(res.gameCount, tc.expectedGameCount, `${tc.id}: gameCount`);
      }
      if (tc.expectedValidGameCount !== undefined) {
        assert.equal(res.validGameCount, tc.expectedValidGameCount, `${tc.id}: validGameCount`);
      }
      if (tc.expectedInvalidGameCount !== undefined) {
        assert.equal(res.invalidGameCount, tc.expectedInvalidGameCount, `${tc.id}: invalidGameCount`);
      }
      if (tc.expectedMoves !== undefined) {
        assert.equal(res.games[0].moves.length, tc.expectedMoves, `${tc.id}: move count`);
        assert.equal(res.games[0].expectedPlyCount, tc.expectedMoves, `${tc.id}: expectedPlyCount`);
      }
      if (tc.expectedTerminalReason !== undefined) {
        assert.equal(res.games[0].terminal?.reason ?? null, tc.expectedTerminalReason, `${tc.id}: terminal`);
      }
      if (tc.expectedPromotionAtPly !== undefined) {
        const promo = res.games[0].moves.find((m) => m.ply === tc.expectedPromotionAtPly);
        assert.equal(promo?.isPromotion, true, `${tc.id}: promotion flag`);
      }
      if (tc.expectedErrorCode !== undefined) {
        const match = res.errors.find((e) => e.code === tc.expectedErrorCode);
        assert.ok(match, `${tc.id}: expected ${tc.expectedErrorCode}, got ${JSON.stringify(res.errors)}`);
        if (tc.expectedErrorGameIndex !== undefined) {
          assert.equal(match.gameIndex, tc.expectedErrorGameIndex, `${tc.id}: gameIndex`);
        }
        if (tc.expectedErrorPly !== undefined) {
          assert.equal(match.ply, tc.expectedErrorPly, `${tc.id}: ply`);
        }
        if (tc.expectedErrorLine !== undefined) {
          assert.equal(match.line, tc.expectedErrorLine, `${tc.id}: line`);
        }
      }
      // Every emitted analysis error matches Phase 1 schema errorRecord strictly
      for (const ae of res.analysisErrors) {
        assert.deepEqual(Object.keys(ae).sort(), ['code', 'message', 'ply']);
        assert.ok(typeof ae.code === 'string' && ae.code.length > 0);
        assert.ok(typeof ae.message === 'string' && ae.message.length > 0);
        assert.ok(ae.ply === null || (Number.isInteger(ae.ply) && ae.ply >= 1));
      }
    }
  });

  it('tracks exact 1-based line and column for illegal moves and handles Black-to-move custom FEN PGN', () => {
    const blackStart = validatePgnStrict(
      '[SetUp "1"]\n[FEN "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1"]\n\n1... e5 2. Nf3 Nc6 *',
    );
    assert.equal(blackStart.status, 'valid');
    assert.equal(blackStart.games[0].moves.length, 3);
    assert.equal(blackStart.games[0].moves[0].sideToMove, 'b');
    assert.equal(blackStart.games[0].moves[0].uci, 'e7e5');

    const badCol = validatePgnStrict('1. e4 e5\n2. Nf3 Qf9 *');
    assert.equal(badCol.status, 'invalid_input');
    const err = badCol.errors.find((e) => e.token === 'Qf9');
    assert.ok(err);
    assert.equal(err.line, 2);
    assert.equal(err.column, 8);
    assert.equal(err.ply, 4);
  });

  it('handles zero-move header-only game without crashing or fabricating moves', () => {
    const res = validatePgnStrict('[Event "Abandoned"]\n[Result "*"]\n\n*');
    assert.equal(res.status, 'valid');
    assert.equal(res.gameCount, 1);
    assert.equal(res.games[0].moves.length, 0);
    assert.equal(res.games[0].expectedPlyCount, 0);
  });
});
