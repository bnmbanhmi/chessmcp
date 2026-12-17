import React, { useMemo, useState } from 'react';
import type {
  BoardArrow,
  FullGameState,
  OverlayColor,
  PlayerColor,
  SquareHighlight,
} from '../types.ts';
import { ChessPieceSvg, type PieceCode } from './ChessPieces.tsx';

export type BoardTheme = 'tournament' | 'walnut' | 'slate';

const BOARD_THEMES: Record<
  BoardTheme,
  {
    light: string;
    dark: string;
    lastLight: string;
    lastDark: string;
    selected: string;
    coordLight: string;
    coordDark: string;
  }
> = {
  tournament: {
    light: '#EAE3D4',
    dark: '#6F8E72',
    lastLight: '#DCD989',
    lastDark: '#9EB35A',
    selected: '#D4A24E',
    coordLight: '#557058',
    coordDark: '#EAE3D4',
  },
  walnut: {
    light: '#EADCC9',
    dark: '#A37A58',
    lastLight: '#E3D387',
    lastDark: '#B89D4C',
    selected: '#C89B3C',
    coordLight: '#7A563B',
    coordDark: '#F5EDE0',
  },
  slate: {
    light: '#DCE2E8',
    dark: '#657589',
    lastLight: '#C7D39C',
    lastDark: '#8AA078',
    selected: '#C79B4B',
    coordLight: '#495668',
    coordDark: '#E5EBF0',
  },
};

const OVERLAY_ARROW_STROKE: Record<OverlayColor, string> = {
  green: 'rgba(46, 158, 91, 0.88)',
  yellow: 'rgba(229, 174, 48, 0.9)',
  red: 'rgba(220, 68, 76, 0.9)',
  blue: 'rgba(59, 130, 246, 0.9)',
};

const OVERLAY_HIGHLIGHT_FILL: Record<OverlayColor, { bg: string; ring: string }> = {
  green: { bg: 'rgba(46, 158, 91, 0.34)', ring: 'rgba(46, 158, 91, 0.78)' },
  yellow: { bg: 'rgba(229, 174, 48, 0.36)', ring: 'rgba(229, 174, 48, 0.82)' },
  red: { bg: 'rgba(220, 68, 76, 0.36)', ring: 'rgba(220, 68, 76, 0.84)' },
  blue: { bg: 'rgba(59, 130, 246, 0.34)', ring: 'rgba(59, 130, 246, 0.82)' },
};

const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
const RANKS = ['8', '7', '6', '5', '4', '3', '2', '1'];

function parseFenBoard(fen: string): Record<string, PieceCode> {
  const pieces: Record<string, PieceCode> = {};
  const placement = fen.split(' ')[0] || '';
  const rows = placement.split('/');
  for (let r = 0; r < 8 && r < rows.length; r++) {
    let f = 0;
    for (const ch of rows[r]) {
      if (ch >= '1' && ch <= '8') {
        f += Number(ch);
      } else {
        const color = ch === ch.toUpperCase() ? 'w' : 'b';
        const kind = ch.toUpperCase();
        const sq = `${FILES[f]}${RANKS[r]}`;
        pieces[sq] = `${color}${kind}` as PieceCode;
        f++;
      }
    }
  }
  return pieces;
}

function squareToPercentCenter(sq: string, orientation: PlayerColor): { x: number; y: number } | null {
  if (sq.length < 2) return null;
  const fIdx = FILES.indexOf(sq[0]);
  const rIdx = RANKS.indexOf(sq[1]);
  if (fIdx === -1 || rIdx === -1) return null;
  const col = orientation === 'white' ? fIdx : 7 - fIdx;
  const row = orientation === 'white' ? rIdx : 7 - rIdx;
  return {
    x: col * 12.5 + 6.25,
    y: row * 12.5 + 6.25,
  };
}

function shortenArrowLine(
  from: { x: number; y: number },
  to: { x: number; y: number },
  trimStart = 1.6,
  trimEnd = 3.2
): { x1: number; y1: number; x2: number; y2: number } {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);
  if (len < 0.01) return { x1: from.x, y1: from.y, x2: to.x, y2: to.y };
  const ux = dx / len;
  const uy = dy / len;
  return {
    x1: from.x + ux * trimStart,
    y1: from.y + uy * trimStart,
    x2: to.x - ux * trimEnd,
    y2: to.y - uy * trimEnd,
  };
}

interface ChessBoardProps {
  state: FullGameState;
  orientation: PlayerColor;
  theme: BoardTheme;
  disabled?: boolean;
  showHintArrow?: boolean;
  displayFen?: string;
  displayLastMove?: { from: string; to: string } | null;
  arrows?: BoardArrow[];
  highlights?: SquareHighlight[];
  previewActive?: boolean;
  onMove: (uci: string) => void;
}

export const ChessBoard: React.FC<ChessBoardProps> = ({
  state,
  orientation,
  theme,
  disabled = false,
  showHintArrow = false,
  displayFen,
  displayLastMove,
  arrows = [],
  highlights = [],
  previewActive = false,
  onMove,
}) => {
  const [selectedSquare, setSelectedSquare] = useState<string | null>(null);
  const [dragFrom, setDragFrom] = useState<string | null>(null);
  const [pendingPromotion, setPendingPromotion] = useState<{
    from: string;
    to: string;
    color: 'w' | 'b';
  } | null>(null);

  const effectiveFen = displayFen || state.fen;
  const effectiveLastMove = previewActive ? displayLastMove ?? null : state.lastMove;
  const interactionDisabled = disabled || previewActive || state.isGameOver;

  const pieces = useMemo(() => parseFenBoard(effectiveFen), [effectiveFen]);
  const palette = BOARD_THEMES[theme];
  const displayRanks = orientation === 'white' ? RANKS : [...RANKS].reverse();
  const displayFiles = orientation === 'white' ? FILES : [...FILES].reverse();

  const highlightMap = useMemo(() => {
    const map = new Map<string, OverlayColor>();
    for (const h of highlights) {
      map.set(h.square.toLowerCase(), h.color);
    }
    return map;
  }, [highlights]);

  const activeSourceSquare = interactionDisabled ? null : dragFrom || selectedSquare;
  const legalDestinations = useMemo(() => {
    if (!activeSourceSquare) return new Set<string>();
    return new Set(state.legalTargets[activeSourceSquare] || []);
  }, [activeSourceSquare, state.legalTargets]);

  const checkedKingCode: PieceCode | null =
    !previewActive && state.inCheck
      ? state.turn === 'white'
        ? 'wK'
        : 'bK'
      : null;

  const commitAttempt = (from: string, to: string) => {
    if (interactionDisabled) return;
    const moving = pieces[from];
    if (!moving) return;

    const legalTargets = state.legalTargets[from] || [];
    if (!legalTargets.includes(to)) {
      setSelectedSquare(null);
      setDragFrom(null);
      return;
    }

    const isPromotion =
      moving[1] === 'P' &&
      ((moving[0] === 'w' && to[1] === '8') || (moving[0] === 'b' && to[1] === '1'));

    setSelectedSquare(null);
    setDragFrom(null);

    if (isPromotion) {
      setPendingPromotion({ from, to, color: moving[0] as 'w' | 'b' });
      return;
    }

    onMove(`${from}${to}`);
  };

  const handleSquareClick = (sq: string) => {
    if (interactionDisabled) return;
    const piece = pieces[sq];
    const turnPrefix = state.turn === 'white' ? 'w' : 'b';

    if (!selectedSquare) {
      if (piece && piece[0] === turnPrefix) {
        setSelectedSquare(sq);
      }
      return;
    }

    if (selectedSquare === sq) {
      setSelectedSquare(null);
      return;
    }

    if (legalDestinations.has(sq)) {
      commitAttempt(selectedSquare, sq);
      return;
    }

    if (piece && piece[0] === turnPrefix) {
      setSelectedSquare(sq);
      return;
    }

    setSelectedSquare(null);
  };

  // Compute evaluation bar white percentage (5% to 95%)
  const evalBar = useMemo(() => {
    const ev = state.evaluation;
    if (!ev) return { whitePct: 50, label: '0.0', favorsWhite: true };
    if (ev.mate !== null) {
      const whiteWinning = ev.mate > 0;
      return {
        whitePct: whiteWinning ? 96 : 4,
        label: ev.mate === 0 ? '#' : `${whiteWinning ? 'M' : '-M'}${Math.abs(ev.mate)}`,
        favorsWhite: whiteWinning,
      };
    }
    const cp = ev.cp ?? 0;
    const sig = 2 / (1 + Math.exp(-0.004 * cp)) - 1;
    const whitePct = Math.max(5, Math.min(95, 50 + sig * 50));
    const pawns = (cp / 100).toFixed(1);
    return {
      whitePct,
      label: cp >= 0 ? `+${pawns}` : pawns,
      favorsWhite: cp >= 0,
    };
  }, [state.evaluation]);

  // Combine engine best-move hint arrow, tactical arrows, or active preview step arrow
  const renderedArrows = useMemo(() => {
    const list: Array<{ key: string; from: { x: number; y: number }; to: { x: number; y: number }; color: OverlayColor }> = [];

    if (previewActive && displayLastMove) {
      const from = squareToPercentCenter(displayLastMove.from.toLowerCase(), orientation);
      const to = squareToPercentCenter(displayLastMove.to.toLowerCase(), orientation);
      if (from && to) {
        list.push({ key: `preview-step-${displayLastMove.from}-${displayLastMove.to}`, from, to, color: 'blue' });
      }
      return list;
    }

    if (!previewActive && showHintArrow && state.evaluation?.bestMoveUci && !state.isGameOver) {
      const uci = state.evaluation.bestMoveUci;
      const from = squareToPercentCenter(uci.slice(0, 2), orientation);
      const to = squareToPercentCenter(uci.slice(2, 4), orientation);
      if (from && to) {
        list.push({ key: 'hint-best', from, to, color: 'green' });
      }
    }

    arrows.forEach((arrow, idx) => {
      const from = squareToPercentCenter(arrow.from.toLowerCase(), orientation);
      const to = squareToPercentCenter(arrow.to.toLowerCase(), orientation);
      if (from && to) {
        list.push({
          key: `viz-${idx}-${arrow.from}-${arrow.to}-${arrow.color}`,
          from,
          to,
          color: arrow.color,
        });
      }
    });

    return list;
  }, [arrows, displayLastMove, orientation, previewActive, showHintArrow, state.evaluation?.bestMoveUci, state.isGameOver]);

  const whiteBarHeight = orientation === 'white' ? evalBar.whitePct : 100 - evalBar.whitePct;
  const compactEvalLabel = evalBar.label.replace(/^[+-]/, '');

  return (
    <div
      className={`relative flex items-stretch w-full rounded-lg overflow-hidden border shadow-xl shadow-black/45 select-none bg-[#1B2029] ${
        previewActive ? 'border-[#D4A24E]/70' : 'border-white/14'
      }`}
    >
      {/* Sleek 14px Chess.com-style Eval Bar flush against the left edge of the board */}
      <div
        className="relative w-[14px] shrink-0 bg-[#252A34] border-r border-black/35 overflow-hidden select-none"
        aria-label={`Engine evaluation ${evalBar.label}`}
        title={`Evaluation: ${evalBar.label}`}
      >
        <div
          className="absolute inset-x-0 bottom-0 bg-[#EAE3D4] transition-[height] duration-300 ease-out"
          style={{ height: `${whiteBarHeight}%` }}
        />
        <span
          className={`absolute inset-x-0 text-center font-mono text-[7.5px] font-bold tracking-tighter tabular-nums leading-none ${
            evalBar.favorsWhite
              ? orientation === 'white'
                ? 'bottom-1 text-[#12151A]'
                : 'top-1 text-[#12151A]'
              : orientation === 'white'
                ? 'top-1 text-[#F1F3F5]'
                : 'bottom-1 text-[#F1F3F5]'
          }`}
        >
          {compactEvalLabel}
        </span>
      </div>

      {/* 8x8 Interactive Chessboard */}
      <div className="relative flex-1 aspect-square">
        <div className="grid grid-cols-8 grid-rows-8 w-full h-full" role="grid" aria-label="Chessboard">
          {displayRanks.map((rank, rIdx) =>
            displayFiles.map((file, fIdx) => {
              const sq = `${file}${rank}`;
              const isLight = (FILES.indexOf(file) + Number(rank)) % 2 === 1;
              const piece = pieces[sq];
              const isLast = effectiveLastMove && (effectiveLastMove.from === sq || effectiveLastMove.to === sq);
              const isSelected = !interactionDisabled && (selectedSquare === sq || dragFrom === sq);
              const isTarget = legalDestinations.has(sq);
              const isCheckedKing = Boolean(checkedKingCode && piece === checkedKingCode);
              const highlightColor = highlightMap.get(sq);
              const isMovablePiece = Boolean(
                piece &&
                  !interactionDisabled &&
                  piece[0] === (state.turn === 'white' ? 'w' : 'b')
              );

              let bg = isLight ? palette.light : palette.dark;
              if (isLast) bg = isLight ? palette.lastLight : palette.lastDark;
              if (isSelected) bg = palette.selected;

              return (
                <button
                  key={sq}
                  type="button"
                  onClick={() => handleSquareClick(sq)}
                  onDragOver={(e) => {
                    if (dragFrom && legalDestinations.has(sq)) {
                      e.preventDefault();
                    }
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (dragFrom) {
                      commitAttempt(dragFrom, sq);
                    }
                  }}
                  style={{ backgroundColor: bg }}
                  className={`relative flex items-center justify-center p-0 border-0 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#F1F3F5] ${
                    interactionDisabled ? 'cursor-default' : 'cursor-pointer'
                  }`}
                  aria-label={`Square ${sq}${piece ? ` ${piece}` : ''}`}
                >
                  {/* Tactical Square Highlight Overlay */}
                  {highlightColor && (
                    <span
                      className="absolute inset-0 pointer-events-none z-[1]"
                      style={{
                        backgroundColor: OVERLAY_HIGHLIGHT_FILL[highlightColor].bg,
                        boxShadow: `inset 0 0 0 3px ${OVERLAY_HIGHLIGHT_FILL[highlightColor].ring}`,
                      }}
                    />
                  )}

                  {isCheckedKing && (
                    <span
                      className="absolute inset-0 pointer-events-none z-[2]"
                      style={{
                        background:
                          'radial-gradient(circle, rgba(214,84,92,0.85) 0%, rgba(214,84,92,0.28) 55%, rgba(214,84,92,0) 80%)',
                      }}
                    />
                  )}

                  {/* Rank coordinate */}
                  {fIdx === 0 && (
                    <span
                      className="absolute top-0.5 left-1 text-[10px] font-semibold font-mono leading-none pointer-events-none opacity-85 z-[3]"
                      style={{ color: isLight ? palette.coordLight : palette.coordDark }}
                    >
                      {rank}
                    </span>
                  )}

                  {/* File coordinate */}
                  {rIdx === 7 && (
                    <span
                      className="absolute bottom-0.5 right-1 text-[10px] font-semibold font-mono leading-none pointer-events-none opacity-85 z-[3]"
                      style={{ color: isLight ? palette.coordLight : palette.coordDark }}
                    >
                      {file}
                    </span>
                  )}

                  {/* Piece */}
                  {piece && (
                    <div
                      draggable={isMovablePiece}
                      onDragStart={(e) => {
                        if (!isMovablePiece) {
                          e.preventDefault();
                          return;
                        }
                        setDragFrom(sq);
                        setSelectedSquare(sq);
                        e.dataTransfer.effectAllowed = 'move';
                      }}
                      onDragEnd={() => setDragFrom(null)}
                      className={`relative z-10 w-[85%] h-[85%] transition-transform duration-150 ${
                        isMovablePiece ? 'cursor-grab active:cursor-grabbing hover:scale-[1.04]' : ''
                      }`}
                    >
                      <ChessPieceSvg code={piece} />
                    </div>
                  )}

                  {/* Legal move dot or capture ring */}
                  {isTarget && (
                    <span
                      className={
                        piece
                          ? 'absolute z-20 w-[86%] h-[86%] rounded-full border-[5px] border-[#12151A]/30 pointer-events-none'
                          : 'absolute z-20 w-[28%] h-[28%] rounded-full bg-[#12151A]/28 pointer-events-none'
                      }
                    />
                  )}
                </button>
              );
            })
          )}
        </div>

        {/* Crisp Directional Tactical Arrows SVG Layer (layered cleanly over pieces) */}
        {renderedArrows.length > 0 && (
          <svg
            viewBox="0 0 100 100"
            className="absolute inset-0 w-full h-full pointer-events-none z-20"
            aria-hidden="true"
          >
            <defs>
              {(['green', 'yellow', 'red', 'blue'] as const).map((color) => (
                <marker
                  key={color}
                  id={`arrow-head-${color}`}
                  markerWidth="4.2"
                  markerHeight="4.2"
                  refX="2.5"
                  refY="2.1"
                  orient="auto"
                >
                  <polygon points="0 0.2, 4.2 2.1, 0 4" fill={OVERLAY_ARROW_STROKE[color]} />
                </marker>
              ))}
            </defs>
            {renderedArrows.map((item) => {
              const seg = shortenArrowLine(item.from, item.to);
              return (
                <line
                  key={item.key}
                  x1={seg.x1}
                  y1={seg.y1}
                  x2={seg.x2}
                  y2={seg.y2}
                  stroke={OVERLAY_ARROW_STROKE[item.color]}
                  strokeWidth="2.35"
                  strokeLinecap="round"
                  markerEnd={`url(#arrow-head-${item.color})`}
                />
              );
            })}
          </svg>
        )}

        {/* Pawn Promotion Picker Overlay */}
        {pendingPromotion && (
          <div className="absolute inset-0 z-30 bg-black/65 flex items-center justify-center p-4">
            <div className="bg-[#181C23] border border-white/15 rounded-xl p-4 shadow-2xl">
              <p className="text-xs text-[#A3ABB8] mb-3 text-center">Choose promotion piece</p>
              <div className="flex items-center gap-2">
                {(['q', 'r', 'b', 'n'] as const).map((promo) => (
                  <button
                    key={promo}
                    type="button"
                    onClick={() => {
                      const { from, to } = pendingPromotion;
                      setPendingPromotion(null);
                      onMove(`${from}${to}${promo}`);
                    }}
                    className="w-14 h-14 rounded-lg bg-[#232934] hover:bg-[#313948] border border-white/10 p-1.5 transition-colors cursor-pointer"
                    aria-label={`Promote to ${promo.toUpperCase()}`}
                  >
                    <ChessPieceSvg code={`${pendingPromotion.color}${promo.toUpperCase()}` as PieceCode} />
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => setPendingPromotion(null)}
                className="mt-3 w-full py-1.5 text-xs text-[#A3ABB8] hover:text-white transition-colors cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
