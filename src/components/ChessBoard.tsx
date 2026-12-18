import React, { useMemo, useState } from 'react';
import { Chess, Square } from 'chess.js';
import type { MoveClassification, PieceColor } from '../types/chess';
import { CLASSIFICATION_META } from '../engine/tacticalTags';
import { ChessPiece } from './ChessPiece';

export interface BoardArrow {
  from: string;
  to: string;
  color: string;
  opacity?: number;
  kind: 'best' | 'played' | 'threat';
}

interface ChessBoardProps {
  fen: string;
  flipped: boolean;
  interactive: boolean;
  lastMove?: { from: string; to: string } | null;
  classification?: MoveClassification | null;
  hideClassificationBadge?: boolean;
  arrows?: BoardArrow[];
  onMakeMove?: (from: string, to: string, promotion?: string) => boolean;
}

const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
const RANKS = ['8', '7', '6', '5', '4', '3', '2', '1'];

function squareToCoords(sq: string, flipped: boolean): { x: number; y: number } | null {
  if (sq.length < 2) return null;
  const fIdx = FILES.indexOf(sq[0]);
  const rIdx = RANKS.indexOf(sq[1]);
  if (fIdx === -1 || rIdx === -1) return null;
  const col = flipped ? 7 - fIdx : fIdx;
  const row = flipped ? 7 - rIdx : rIdx;
  return { x: col * 100 + 50, y: row * 100 + 50 };
}

export const ChessBoard: React.FC<ChessBoardProps> = ({
  fen,
  flipped,
  interactive,
  lastMove,
  classification,
  hideClassificationBadge = false,
  arrows = [],
  onMakeMove,
}) => {
  const [selectedSquare, setSelectedSquare] = useState<Square | null>(null);
  const [dragFrom, setDragFrom] = useState<Square | null>(null);
  const [pendingPromotion, setPendingPromotion] = useState<{
    from: Square;
    to: Square;
    color: PieceColor;
  } | null>(null);

  const chess = useMemo(() => {
    try {
      return new Chess(fen);
    } catch {
      return new Chess();
    }
  }, [fen]);

  const legalMovesFromSelected = useMemo(() => {
    if (!interactive || !selectedSquare) return new Map<string, boolean>();
    const moves = chess.moves({ square: selectedSquare, verbose: true });
    const map = new Map<string, boolean>();
    for (const m of moves) {
      map.set(m.to, Boolean(m.captured));
    }
    return map;
  }, [chess, interactive, selectedSquare]);

  const kingInCheckSquare = useMemo(() => {
    if (!chess.inCheck()) return null;
    const turn = chess.turn();
    const board = chess.board();
    for (let r = 0; r < 8; r++) {
      for (let f = 0; f < 8; f++) {
        const p = board[r][f];
        if (p && p.type === 'k' && p.color === turn) {
          return `${FILES[f]}${RANKS[r]}`;
        }
      }
    }
    return null;
  }, [chess]);

  const boardRows = useMemo(() => {
    const board = chess.board();
    const rows: Array<{
      square: Square;
      isLight: boolean;
      piece: { type: 'p' | 'n' | 'b' | 'r' | 'q' | 'k'; color: PieceColor } | null;
      fileLabel: string | null;
      rankLabel: string | null;
    }> = [];

    for (let displayRow = 0; displayRow < 8; displayRow++) {
      for (let displayCol = 0; displayCol < 8; displayCol++) {
        const r = flipped ? 7 - displayRow : displayRow;
        const f = flipped ? 7 - displayCol : displayCol;
        const sq = `${FILES[f]}${RANKS[r]}` as Square;
        const isLight = (r + f) % 2 === 0;
        const p = board[r][f];

        rows.push({
          square: sq,
          isLight,
          piece: p ? { type: p.type, color: p.color } : null,
          fileLabel: displayRow === 7 ? FILES[f] : null,
          rankLabel: displayCol === 0 ? RANKS[r] : null,
        });
      }
    }
    return rows;
  }, [chess, flipped]);

  const attemptMove = (from: Square, to: Square) => {
    if (!interactive || !onMakeMove) return false;
    const candidates = chess.moves({ square: from, verbose: true }).filter((m) => m.to === to);
    if (candidates.length === 0) return false;

    const needsPromotion = candidates.some((m) => Boolean(m.promotion));
    if (needsPromotion) {
      const piece = chess.get(from);
      setPendingPromotion({ from, to, color: piece?.color ?? chess.turn() });
      return true;
    }

    const ok = onMakeMove(from, to);
    setSelectedSquare(null);
    return ok;
  };

  const handleSquareClick = (sq: Square) => {
    if (!interactive) return;

    if (selectedSquare && selectedSquare !== sq) {
      if (legalMovesFromSelected.has(sq)) {
        attemptMove(selectedSquare, sq);
        return;
      }
    }

    const piece = chess.get(sq);
    if (piece && piece.color === chess.turn()) {
      setSelectedSquare((prev) => (prev === sq ? null : sq));
    } else {
      setSelectedSquare(null);
    }
  };

  const clsMeta = classification ? CLASSIFICATION_META[classification] : null;

  return (
    <div
      className="relative aspect-square w-full select-none border border-[#3E5C42] dark:border-[#2E3C4A] rounded-[3px] overflow-hidden shadow-sm [overflow-anchor:none]"
      dir="ltr"
      data-testid="chess-board"
    >
      {/* 8x8 Grid */}
      <div className="grid grid-cols-8 grid-rows-8 w-full h-full">
        {boardRows.map(({ square, isLight, piece, fileLabel, rankLabel }) => {
          const isLastFrom = lastMove?.from === square;
          const isLastTo = lastMove?.to === square;
          const isSelected = selectedSquare === square;
          const isTarget = legalMovesFromSelected.has(square);
          const isCaptureTarget = legalMovesFromSelected.get(square) === true;
          const isCheck = kingInCheckSquare === square;

          // Calm emerald & cream-white squares in light mode; muted blue-slate-emerald in dark mode
          const baseColor = isLight
            ? 'bg-[#EDEED1] dark:bg-[#C6CEBD]'
            : 'bg-[#5E8B63] dark:bg-[#496D56]';

          return (
            <button
              key={square}
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              aria-label={`مربع ${square}`}
              onClick={() => handleSquareClick(square)}
              draggable={interactive && Boolean(piece && piece.color === chess.turn())}
              onDragStart={(e) => {
                if (!interactive || !piece || piece.color !== chess.turn()) {
                  e.preventDefault();
                  return;
                }
                setDragFrom(square);
                setSelectedSquare(square);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', square);
              }}
              onDragOver={(e) => {
                if (interactive && dragFrom) {
                  e.preventDefault();
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                const fromSq = (dragFrom || e.dataTransfer.getData('text/plain')) as Square;
                setDragFrom(null);
                if (fromSq && fromSq !== square) {
                  attemptMove(fromSq, square);
                }
              }}
              className={`relative flex items-center justify-center p-[11%] focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-amber-400 touch-manipulation ${baseColor}`}
            >
              {/* Last move highlight */}
              {(isLastFrom || isLastTo) && (
                <span className="absolute inset-0 bg-[#F6F669]/45 dark:bg-[#E8D44D]/35 pointer-events-none" />
              )}

              {/* Selected square highlight */}
              {isSelected && (
                <span className="absolute inset-0 bg-amber-300/55 pointer-events-none" />
              )}

              {/* King in check highlight */}
              {isCheck && (
                <span
                  className="absolute inset-0 pointer-events-none"
                  style={{
                    background:
                      'radial-gradient(circle, rgba(220,38,38,0.85) 0%, rgba(220,38,38,0.35) 55%, rgba(220,38,38,0) 75%)',
                  }}
                />
              )}

              {/* Rank / File coordinate labels positioned cleanly in square corners away from pieces */}
              {rankLabel && (
                <span
                  className={`absolute top-[2px] left-[3px] z-20 text-[9px] sm:text-[10px] font-mono font-bold leading-none select-none pointer-events-none ${
                    isLight ? 'text-[#3F6344] dark:text-[#2A4232]' : 'text-[#F5F6E4] dark:text-[#E7EEDB]'
                  }`}
                >
                  {rankLabel}
                </span>
              )}
              {fileLabel && (
                <span
                  className={`absolute bottom-[2px] right-[3px] z-20 text-[9px] sm:text-[10px] font-mono font-bold leading-none select-none pointer-events-none ${
                    isLight ? 'text-[#3F6344] dark:text-[#2A4232]' : 'text-[#F5F6E4] dark:text-[#E7EEDB]'
                  }`}
                >
                  {fileLabel}
                </span>
              )}

              {/* Legal move dot / capture ring */}
              {isTarget && !isCaptureTarget && (
                <span className="absolute w-[28%] h-[28%] rounded-full bg-black/20 dark:bg-black/30 pointer-events-none z-10" />
              )}
              {isTarget && isCaptureTarget && (
                <span className="absolute inset-[7%] rounded-full border-[4px] border-black/22 dark:border-black/32 pointer-events-none z-10" />
              )}

              {/* Chess Piece */}
              {piece && (
                <div className="relative z-10 w-full h-full">
                  <ChessPiece type={piece.type} color={piece.color} />
                </div>
              )}

              {/* Circular classification badge on destination square */}
              {isLastTo && clsMeta && !hideClassificationBadge && (
                <span
                  className="absolute top-0.5 right-0.5 z-30 w-5 h-5 sm:w-6 sm:h-6 rounded-full flex items-center justify-center text-[10px] sm:text-[11px] font-bold text-white shadow-md border border-white/80 pointer-events-none"
                  style={{ backgroundColor: clsMeta.colorHex }}
                  title={clsMeta.labelAr}
                >
                  {clsMeta.symbol}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* SVG Arrows Overlay */}
      {arrows.length > 0 && (
        <svg
          viewBox="0 0 800 800"
          className="absolute inset-0 w-full h-full pointer-events-none z-20"
          aria-hidden="true"
        >
          <defs>
            {arrows.map((arrow, idx) => (
              <marker
                key={`marker-${idx}-${arrow.kind}`}
                id={`arrowhead-${idx}-${arrow.kind}`}
                markerWidth="4"
                markerHeight="4"
                refX="2.4"
                refY="2"
                orient="auto"
              >
                <polygon points="0 0, 4 2, 0 4" fill={arrow.color} />
              </marker>
            ))}
          </defs>
          {arrows.map((arrow, idx) => {
            const fromPt = squareToCoords(arrow.from, flipped);
            const toPt = squareToCoords(arrow.to, flipped);
            if (!fromPt || !toPt) return null;

            const dx = toPt.x - fromPt.x;
            const dy = toPt.y - fromPt.y;
            const len = Math.hypot(dx, dy);
            if (len < 1) return null;

            // Shorten tip slightly so arrowhead lands cleanly inside destination square
            const ux = dx / len;
            const uy = dy / len;
            const startX = fromPt.x + ux * 16;
            const startY = fromPt.y + uy * 16;
            const endX = toPt.x - ux * 22;
            const endY = toPt.y - uy * 22;

            return (
              <line
                key={`arrow-${idx}-${arrow.from}-${arrow.to}`}
                x1={startX}
                y1={startY}
                x2={endX}
                y2={endY}
                stroke={arrow.color}
                strokeOpacity={arrow.opacity ?? 0.85}
                strokeWidth={arrow.kind === 'best' ? 14 : 11}
                strokeLinecap="round"
                markerEnd={`url(#arrowhead-${idx}-${arrow.kind})`}
              />
            );
          })}
        </svg>
      )}

      {/* Promotion Selection Overlay */}
      {pendingPromotion && (
        <div className="absolute inset-0 z-40 bg-black/45 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-[#1B2530] border border-slate-300 dark:border-slate-700 rounded-[3px] p-3 shadow-lg">
            <p className="text-xs font-semibold text-slate-700 dark:text-slate-200 mb-2 text-center" dir="rtl">
              اختر قطعة الترقية
            </p>
            <div className="flex items-center gap-2">
              {(['q', 'r', 'b', 'n'] as const).map((promo) => (
                <button
                  key={promo}
                  type="button"
                  aria-label={`ترقية إلى ${promo}`}
                  onClick={() => {
                    onMakeMove?.(pendingPromotion.from, pendingPromotion.to, promo);
                    setPendingPromotion(null);
                    setSelectedSquare(null);
                  }}
                  className="w-12 h-12 p-1.5 bg-[#EDEED1] dark:bg-[#243240] hover:bg-emerald-100 dark:hover:bg-emerald-900/50 border border-slate-300 dark:border-slate-600 rounded-[3px] transition-colors"
                >
                  <ChessPiece type={promo} color={pendingPromotion.color} />
                </button>
              ))}
              <button
                type="button"
                onClick={() => {
                  setPendingPromotion(null);
                  setSelectedSquare(null);
                }}
                className="px-2.5 py-2 text-xs text-slate-600 dark:text-slate-300 hover:text-slate-900"
              >
                إلغاء
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
