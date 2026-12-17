import React, { useState } from 'react';
import { X } from 'lucide-react';
import type { OpponentMode, PlayerColor } from '../types.ts';

interface NewGameModalProps {
  open: boolean;
  defaultColor: PlayerColor;
  defaultOpponent: OpponentMode;
  defaultElo: number;
  loading: boolean;
  onClose: () => void;
  onStart: (params: { color: PlayerColor; opponent: OpponentMode; elo: number; fen?: string }) => void;
}

const TACTICAL_PRESETS = [
  {
    label: 'Standard Opening',
    fen: '',
    hint: 'Full starting position',
  },
  {
    label: 'Italian Fork Drill',
    fen: 'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/2N2N2/PPPP1PPP/R1BQK2R w KQkq - 4 4',
    hint: 'Sharp central tension (White)',
  },
  {
    label: 'Back-Rank Mate Test',
    fen: '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1',
    hint: 'Find the forced mate in 1',
  },
  {
    label: 'Sicilian Najdorf',
    fen: 'rnbqkb1r/1p2pppp/p2p1n2/8/3NP3/2N5/PPP2PPP/R1BQKB1R w KQkq - 0 6',
    hint: 'Complex asymmetrical middlegame',
  },
];

export const NewGameModal: React.FC<NewGameModalProps> = ({
  open,
  defaultColor,
  defaultOpponent,
  defaultElo,
  loading,
  onClose,
  onStart,
}) => {
  const [color, setColor] = useState<PlayerColor>(defaultColor);
  const [opponent, setOpponent] = useState<OpponentMode>(defaultOpponent);
  const [elo, setElo] = useState<number>(defaultElo);
  const [fen, setFen] = useState<string>('');

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-game-title"
    >
      <div className="w-full max-w-lg rounded-xl bg-[#181C23] border border-white/10 p-6 shadow-2xl">
        <div className="flex items-center justify-between mb-5">
          <h2 id="new-game-title" className="text-xl font-semibold text-[#F1F3F5]">
            Start Training Game
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg text-[#9BA3B0] hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-5">
          {/* Player Color */}
          <div>
            <label className="block text-xs font-medium text-[#A3ABB8] mb-2">Play as</label>
            <div className="grid grid-cols-2 gap-2 p-1 rounded-lg bg-[#12151A] border border-white/[0.06]">
              {(['white', 'black'] as const).map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setColor(c)}
                  className={`py-2 px-4 rounded-md text-sm font-medium capitalize transition-colors cursor-pointer whitespace-nowrap ${
                    color === c
                      ? 'bg-[#252C37] text-white shadow-sm'
                      : 'text-[#9BA3B0] hover:text-white'
                  }`}
                >
                  {c}
                </button>
              ))}
            </div>
          </div>

          {/* Opponent Mode */}
          <div>
            <label className="block text-xs font-medium text-[#A3ABB8] mb-2">Opponent</label>
            <div className="grid grid-cols-2 gap-2 p-1 rounded-lg bg-[#12151A] border border-white/[0.06]">
              <button
                type="button"
                onClick={() => setOpponent('stockfish')}
                className={`py-2 px-4 rounded-md text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  opponent === 'stockfish'
                    ? 'bg-[#252C37] text-white shadow-sm'
                    : 'text-[#9BA3B0] hover:text-white'
                }`}
              >
                Stockfish Engine
              </button>
              <button
                type="button"
                onClick={() => setOpponent('llm')}
                className={`py-2 px-4 rounded-md text-sm font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  opponent === 'llm'
                    ? 'bg-[#252C37] text-white shadow-sm'
                    : 'text-[#9BA3B0] hover:text-white'
                }`}
              >
                MCP Host / LLM
              </button>
            </div>
          </div>

          {/* Elo Strength */}
          {opponent === 'stockfish' && (
            <div>
              <div className="flex items-center justify-between mb-2">
                <label htmlFor="elo-range" className="text-xs font-medium text-[#A3ABB8]">
                  Engine Strength
                </label>
                <span className="font-mono text-sm font-semibold tabular-nums text-[#F1F3F5]">
                  {elo} Elo
                </span>
              </div>
              <input
                id="elo-range"
                type="range"
                min={800}
                max={2800}
                step={50}
                value={elo}
                onChange={(e) => setElo(Number(e.target.value))}
                className="w-full accent-[#558B67] cursor-pointer"
              />
              <div className="flex items-center justify-between gap-2 mt-2">
                {[1000, 1400, 1800, 2200, 2600].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setElo(preset)}
                    className={`flex-1 py-1.5 text-xs font-mono tabular-nums rounded-md border transition-colors cursor-pointer ${
                      elo === preset
                        ? 'bg-[#4E8762]/20 border-[#558B67] text-white'
                        : 'bg-[#12151A] border-white/[0.06] text-[#9BA3B0] hover:text-white'
                    }`}
                  >
                    {preset}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Tactical Position / Custom FEN */}
          <div>
            <label htmlFor="custom-fen" className="block text-xs font-medium text-[#A3ABB8] mb-2">
              Starting Position (Optional FEN)
            </label>
            <div className="grid grid-cols-2 gap-1.5 mb-2.5">
              {TACTICAL_PRESETS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => setFen(p.fen)}
                  className={`text-left px-3 py-2 rounded-lg border text-xs transition-colors cursor-pointer ${
                    fen === p.fen
                      ? 'bg-[#252C37] border-[#558B67] text-white'
                      : 'bg-[#12151A] border-white/[0.06] text-[#A3ABB8] hover:text-white'
                  }`}
                >
                  <div className="font-medium truncate">{p.label}</div>
                  <div className="text-[11px] text-[#7D8593] truncate">{p.hint}</div>
                </button>
              ))}
            </div>
            <input
              id="custom-fen"
              type="text"
              value={fen}
              onChange={(e) => setFen(e.target.value)}
              placeholder="Leave blank for standard start, or paste custom FEN..."
              className="w-full px-3 py-2 rounded-lg bg-[#12151A] border border-white/10 text-xs font-mono text-[#F1F3F5] placeholder:text-[#666F7D] focus:outline-none focus:border-[#558B67]"
            />
          </div>
        </div>

        <div className="mt-6 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg text-sm font-medium text-[#A3ABB8] hover:text-white hover:bg-white/5 transition-colors cursor-pointer whitespace-nowrap"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() =>
              onStart({
                color,
                opponent,
                elo,
                fen: fen.trim() || undefined,
              })
            }
            className="px-5 py-2 rounded-lg text-sm font-medium bg-[#4E8762] hover:bg-[#5A9B71] text-white transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {loading ? 'Starting...' : 'Start Game'}
          </button>
        </div>
      </div>
    </div>
  );
};
