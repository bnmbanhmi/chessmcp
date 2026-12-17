import React, { useState } from 'react';
import { Check, Copy, Search } from 'lucide-react';
import type { FullGameState } from '../types.ts';

interface AnalysisPanelProps {
  state: FullGameState;
  busy: boolean;
  onAnalyze: (depth: number) => void;
}

function formatScore(cp: number | null, mate: number | null): string {
  if (mate !== null) {
    if (mate === 0) return '#';
    return mate > 0 ? `M${mate}` : `-M${Math.abs(mate)}`;
  }
  const pawns = (cp ?? 0) / 100;
  return pawns >= 0 ? `+${pawns.toFixed(2)}` : pawns.toFixed(2);
}

export const AnalysisPanel: React.FC<AnalysisPanelProps> = ({ state, busy, onAnalyze }) => {
  const [depth, setDepth] = useState<number>(14);
  const [copiedField, setCopiedField] = useState<'fen' | 'pgn' | null>(null);

  const copyText = (field: 'fen' | 'pgn', value: string) => {
    navigator.clipboard.writeText(value).catch(() => {});
    setCopiedField(field);
    setTimeout(() => setCopiedField(null), 1600);
  };

  // Build SVG sparkline points from move eval history (clamped -600 to +600 cp)
  const evalPoints = state.moves.map((m, idx) => {
    let val = m.evalCp ?? 0;
    if (m.evalMate !== null) val = m.evalMate > 0 ? 600 : -600;
    const clamped = Math.max(-600, Math.min(600, val));
    const x = state.moves.length <= 1 ? 100 : (idx / (state.moves.length - 1)) * 100;
    const y = 50 - (clamped / 600) * 44;
    return { x, y, san: m.san, val: clamped };
  });

  const polylineStr = evalPoints.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');

  return (
    <div className="space-y-6">
      {/* Engine Depth & Action */}
      <section className="pb-6 border-b border-white/[0.08]">
        <div className="flex items-center justify-between gap-4 mb-3">
          <div>
            <h2 className="text-lg font-semibold text-[#F1F3F5]">Position Analysis</h2>
            <p className="text-xs text-[#9BA3B0] mt-0.5">
              {state.evaluation?.engineName || 'Stockfish UCI'} · Depth{' '}
              <span className="font-mono tabular-nums">{state.evaluation?.depth ?? '—'}</span>
            </p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => onAnalyze(depth)}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#4E8762] hover:bg-[#5A9B71] text-sm font-medium text-white transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
          >
            <Search className="w-3.5 h-3.5" />
            {busy ? 'Analyzing...' : 'Run Depth ' + depth}
          </button>
        </div>

        <div className="flex items-center gap-2 mt-4">
          <span className="text-xs text-[#9BA3B0] whitespace-nowrap">Search depth</span>
          <div className="flex items-center gap-1 p-1 rounded-lg bg-[#12151A] border border-white/[0.06]">
            {[8, 12, 14, 18].map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => setDepth(d)}
                className={`px-3 py-1 rounded-md text-xs font-mono tabular-nums transition-colors cursor-pointer ${
                  depth === d ? 'bg-[#252C37] text-white' : 'text-[#9BA3B0] hover:text-white'
                }`}
              >
                d{d}
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* Top 3 Principal Variations */}
      <section className="pb-6 border-b border-white/[0.08]">
        <h3 className="text-sm font-semibold text-[#F1F3F5] mb-3">Top Principal Variations</h3>
        {state.evaluation && state.evaluation.topLines.length > 0 ? (
          <div className="space-y-2.5">
            {state.evaluation.topLines.slice(0, 3).map((pv) => (
              <div
                key={pv.rank}
                className="flex items-baseline gap-3 py-2 px-3 rounded-lg bg-[#12151A] border border-white/[0.06]"
              >
                <span className="font-mono text-xs text-[#7D8593] tabular-nums w-4 shrink-0">
                  {pv.rank}.
                </span>
                <span
                  className={`font-mono text-xs font-semibold tabular-nums w-14 shrink-0 ${
                    (pv.mate !== null ? pv.mate > 0 : (pv.cp ?? 0) >= 0)
                      ? 'text-[#E8E2D4]'
                      : 'text-[#9BA3B0]'
                  }`}
                >
                  {formatScore(pv.cp, pv.mate)}
                </span>
                <span className="font-mono text-xs text-[#D5DAE1] truncate">
                  {pv.sanLine.join(' ') || pv.uciLine.join(' ')}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-[#7D8593]">Run analysis to compute top 3 principal variations.</p>
        )}
      </section>

      {/* Evaluation Advantage Graph */}
      <section className="pb-6 border-b border-white/[0.08]">
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-semibold text-[#F1F3F5]">Advantage Trajectory</h3>
          <span className="text-xs text-[#7D8593] font-mono tabular-nums">
            {state.moves.length} {state.moves.length === 1 ? 'ply' : 'plies'}
          </span>
        </div>
        <div className="h-28 w-full rounded-lg bg-[#12151A] border border-white/[0.06] p-3">
          {evalPoints.length >= 2 ? (
            <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="w-full h-full">
              <line x1="0" y1="50" x2="100" y2="50" stroke="rgba(255,255,255,0.14)" strokeWidth="0.8" strokeDasharray="2 2" />
              <polyline
                fill="none"
                stroke="#6F9D7E"
                strokeWidth="2"
                strokeLinejoin="round"
                strokeLinecap="round"
                points={polylineStr}
              />
            </svg>
          ) : (
            <div className="w-full h-full flex items-center justify-center text-xs text-[#6E7785]">
              Play at least two half-moves to plot centipawn trajectory
            </div>
          )}
        </div>
      </section>

      {/* FEN & PGN Export */}
      <section className="space-y-3">
        <div>
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-xs font-medium text-[#A3ABB8]">Current FEN</span>
            <button
              type="button"
              onClick={() => copyText('fen', state.fen)}
              className="inline-flex items-center gap-1 text-xs text-[#9BA3B0] hover:text-white transition-colors cursor-pointer"
            >
              {copiedField === 'fen' ? <Check className="w-3 h-3 text-[#6F9D7E]" /> : <Copy className="w-3 h-3" />}
              {copiedField === 'fen' ? 'Copied' : 'Copy'}
            </button>
          </div>
          <div className="p-2.5 rounded-lg bg-[#12151A] border border-white/[0.06] font-mono text-[11px] text-[#C8CFD9] break-all">
            {state.fen}
          </div>
        </div>

        <div>
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-xs font-medium text-[#A3ABB8]">PGN Transcript</span>
            <button
              type="button"
              onClick={() => copyText('pgn', state.pgn || '*')}
              className="inline-flex items-center gap-1 text-xs text-[#9BA3B0] hover:text-white transition-colors cursor-pointer"
            >
              {copiedField === 'pgn' ? <Check className="w-3 h-3 text-[#6F9D7E]" /> : <Copy className="w-3 h-3" />}
              {copiedField === 'pgn' ? 'Copied' : 'Copy'}
            </button>
          </div>
          <div className="p-2.5 rounded-lg bg-[#12151A] border border-white/[0.06] font-mono text-[11px] text-[#C8CFD9] max-h-24 overflow-y-auto">
            {state.pgn || 'No moves recorded yet.'}
          </div>
        </div>
      </section>
    </div>
  );
};
