import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  Clock,
  Compass,
  RotateCcw,
  Search,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { AnalysisPanel } from './components/AnalysisPanel.tsx';
import { ChessBoard, type BoardTheme } from './components/ChessBoard.tsx';
import { McpConnectView } from './components/McpConnectView.tsx';
import { NewGameModal } from './components/NewGameModal.tsx';
import { playChessSound } from './lib/sound.ts';
import type {
  BroadcastEvent,
  FullGameState,
  MoveClassification,
  OpponentMode,
  PieceType,
  PlayerColor,
} from './types.ts';

type ActiveView = 'play' | 'analysis' | 'mcp';

const PIECE_UNICODE: Record<PieceType, string> = {
  q: '♛',
  r: '♜',
  b: '♝',
  n: '♞',
  p: '♟',
  k: '♚',
};

const CLASSIFICATION_GLYPH: Record<MoveClassification, { symbol: string; label: string; colorClass: string }> = {
  best: { symbol: '', label: 'Best', colorClass: 'text-[#6F9D7E]' },
  good: { symbol: '', label: 'Good', colorClass: 'text-[#A3ABB8]' },
  inaccuracy: { symbol: '?!', label: 'Inaccuracy', colorClass: 'text-[#D4A24E]' },
  mistake: { symbol: '?', label: 'Mistake', colorClass: 'text-[#E08A4B]' },
  blunder: { symbol: '??', label: 'Blunder', colorClass: 'text-[#D6545C]' },
};

function formatClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function formatStatusLabel(state: FullGameState): string {
  switch (state.status) {
    case 'check':
      return `${state.turn === 'white' ? 'White' : 'Black'} in check`;
    case 'checkmate':
      return `Checkmate · ${state.winner === 'white' ? 'White' : 'Black'} wins`;
    case 'stalemate':
      return 'Draw · Stalemate';
    case 'draw_repetition':
      return 'Draw · Threefold repetition';
    case 'draw_fifty_move':
      return 'Draw · 50-move rule';
    case 'draw_insufficient':
      return 'Draw · Insufficient material';
    case 'draw_other':
      return 'Draw';
    default:
      return `${state.turn === 'white' ? 'White' : 'Black'} to move`;
  }
}

export default function App() {
  const [gameState, setGameState] = useState<FullGameState | null>(null);
  const [activeView, setActiveView] = useState<ActiveView>('play');
  const [orientation, setOrientation] = useState<PlayerColor>('white');
  const [boardTheme, setBoardTheme] = useState<BoardTheme>('tournament');
  const [showHintArrow, setShowHintArrow] = useState<boolean>(false);
  const [muted, setMuted] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [sanInput, setSanInput] = useState<string>('');
  const [wsConnected, setWsConnected] = useState<boolean>(false);
  const [newGameOpen, setNewGameOpen] = useState<boolean>(false);
  const [previewStep, setPreviewStep] = useState<number>(0);
  const [clockEnabled, setClockEnabled] = useState<boolean>(false);
  const [clockPresetMins, setClockPresetMins] = useState<3 | 5 | 10>(10);
  const [displayClocks, setDisplayClocks] = useState<{ white: number; black: number }>({
    white: 600000,
    black: 600000,
  });

  const prevMoveCountRef = useRef<number>(0);
  const prevGameIdRef = useRef<string | null>(null);
  const prevOverlayTsRef = useRef<number | null>(null);
  const mutedRef = useRef<boolean>(muted);
  mutedRef.current = muted;

  const applyIncomingState = useCallback((next: FullGameState) => {
    setGameState(next);

    // Sync variation preview stepper whenever a new tactical overlay arrives or clears
    const nextOverlayTs = next.overlay?.updatedAt ?? null;
    if (nextOverlayTs !== prevOverlayTsRef.current) {
      prevOverlayTsRef.current = nextOverlayTs;
      if (!next.overlay) {
        setPreviewStep(0);
      } else {
        const hasArrowsOrHighlights =
          next.overlay.arrows.length > 0 || next.overlay.highlights.length > 0;
        const hasFrames = next.overlay.previewFrames.length > 1;
        // Start at live step 0 when arrows/highlights are present so they remain immediately visible
        setPreviewStep(hasFrames && !hasArrowsOrHighlights ? 1 : 0);
      }
    }

    if (prevGameIdRef.current !== next.gameId) {
      prevGameIdRef.current = next.gameId;
      prevMoveCountRef.current = next.moves.length;
      setOrientation(next.playerColor);
      setShowHintArrow(false);
      return;
    }

    if (next.moves.length > prevMoveCountRef.current) {
      const latest = next.moves[next.moves.length - 1];
      if (next.isGameOver) {
        playChessSound('gameover', mutedRef.current);
      } else if (next.inCheck) {
        playChessSound('check', mutedRef.current);
      } else if (latest?.captured) {
        playChessSound('capture', mutedRef.current);
      } else {
        playChessSound('move', mutedRef.current);
      }
    }
    prevMoveCountRef.current = next.moves.length;
  }, []);

  // Initial state load + persistent WebSocket real-time synchronization
  useEffect(() => {
    let active = true;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;

    fetch('/api/state')
      .then((r) => r.json())
      .then((data) => {
        if (active && data.fullState) {
          applyIncomingState(data.fullState);
        }
      })
      .catch(() => {});

    const connectWs = () => {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      ws.onopen = () => {
        if (active) setWsConnected(true);
      };
      ws.onmessage = (ev) => {
        try {
          const payload = JSON.parse(ev.data) as BroadcastEvent;
          if (active && payload?.state) {
            applyIncomingState(payload.state);
          }
        } catch {
          // ignore malformed messages
        }
      };
      ws.onclose = () => {
        if (!active) return;
        setWsConnected(false);
        reconnectTimer = window.setTimeout(connectWs, 1800);
      };
    };

    connectWs();
    return () => {
      active = false;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [applyIncomingState]);

  // Smooth local clock display synced to server timestamps
  useEffect(() => {
    if (!gameState) return;
    const syncClocks = () => {
      const { whiteMs, blackMs, lastMoveAt } = gameState.clocks;
      if (gameState.isGameOver || !lastMoveAt || gameState.moves.length === 0) {
        setDisplayClocks({ white: whiteMs, black: blackMs });
        return;
      }
      const elapsed = Math.max(0, Date.now() - lastMoveAt);
      setDisplayClocks({
        white: gameState.turn === 'white' ? Math.max(0, whiteMs - elapsed) : whiteMs,
        black: gameState.turn === 'black' ? Math.max(0, blackMs - elapsed) : blackMs,
      });
    };
    syncClocks();
    const id = window.setInterval(syncClocks, 500);
    return () => window.clearInterval(id);
  }, [gameState]);

  const handleClearOverlay = useCallback(async () => {
    setPreviewStep(0);
    try {
      const res = await fetch('/api/visualize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clear: true }),
      });
      const data = await res.json();
      if (res.ok && data.fullState) {
        applyIncomingState(data.fullState);
      }
    } catch {
      // ignore clear error
    }
  }, [applyIncomingState]);

  const handlePreviewVariation = useCallback(
    async (sanLine: string[], label: string, firstUci?: string) => {
      if (sanLine.length === 0) return;
      try {
        const res = await fetch('/api/visualize', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            arrows:
              firstUci && firstUci.length >= 4
                ? [{ from: firstUci.slice(0, 2), to: firstUci.slice(2, 4), color: 'blue' }]
                : undefined,
            preview_moves: sanLine.slice(0, 8),
            label,
          }),
        });
        const data = await res.json();
        if (res.ok && data.fullState) {
          applyIncomingState(data.fullState);
        }
      } catch {
        // ignore preview failure
      }
    },
    [applyIncomingState]
  );

  // Keyboard navigation for variation stepper when preview is active
  useEffect(() => {
    const frames = gameState?.overlay?.previewFrames || [];
    if (frames.length <= 1) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setPreviewStep((prev) => Math.max(0, prev - 1));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setPreviewStep((prev) => Math.min(frames.length - 1, prev + 1));
      } else if (e.key === 'Escape') {
        e.preventDefault();
        handleClearOverlay();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [gameState?.overlay?.previewFrames, handleClearOverlay]);

  const handleMove = useCallback(
    async (moveStr: string) => {
      if (!moveStr.trim() || busy) return;
      setBusy(true);
      setErrorMsg(null);
      try {
        const res = await fetch('/api/move', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ move: moveStr.trim() }),
        });
        const data = await res.json();
        if (!res.ok) {
          setErrorMsg(data.error || 'Illegal move');
          playChessSound('illegal', mutedRef.current);
        } else if (data.fullState) {
          applyIncomingState(data.fullState);
          setSanInput('');
          setShowHintArrow(false);
        }
      } catch {
        setErrorMsg('Connection error while submitting move.');
      } finally {
        setBusy(false);
      }
    },
    [busy, applyIncomingState]
  );

  const handleUndo = useCallback(async () => {
    if (busy || !gameState || gameState.moves.length === 0) return;
    setBusy(true);
    setErrorMsg(null);
    const steps = gameState.opponent === 'stockfish' && gameState.moves.length >= 2 ? 2 : 1;
    try {
      const res = await fetch('/api/undo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ steps }),
      });
      const data = await res.json();
      if (!res.ok) {
        setErrorMsg(data.error || 'Unable to undo');
      } else if (data.fullState) {
        applyIncomingState(data.fullState);
      }
    } finally {
      setBusy(false);
    }
  }, [busy, gameState, applyIncomingState]);

  const handleAnalyze = useCallback(
    async (depth = 14) => {
      if (busy) return;
      setBusy(true);
      setErrorMsg(null);
      try {
        const res = await fetch('/api/analyze', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ depth }),
        });
        const data = await res.json();
        if (!res.ok) {
          setErrorMsg(data.error || 'Analysis failed');
        } else if (data.fullState) {
          applyIncomingState(data.fullState);
          setShowHintArrow(true);
        }
      } finally {
        setBusy(false);
      }
    },
    [busy, applyIncomingState]
  );

  const handleNewGame = useCallback(
    async (params: { color: PlayerColor; opponent: OpponentMode; elo: number; fen?: string }) => {
      setBusy(true);
      setErrorMsg(null);
      try {
        const res = await fetch('/api/new-game', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params),
        });
        const data = await res.json();
        if (!res.ok) {
          setErrorMsg(data.error || 'Failed to start game');
        } else if (data.fullState) {
          applyIncomingState(data.fullState);
          setNewGameOpen(false);
          setActiveView('play');
        }
      } finally {
        setBusy(false);
      }
    },
    [applyIncomingState]
  );

  // Paired move rows for clean chess notation sheet
  const movePairs = useMemo(() => {
    if (!gameState) return [];
    const pairs: Array<{
      moveNum: number;
      white?: FullGameState['moves'][number];
      black?: FullGameState['moves'][number];
    }> = [];
    for (let i = 0; i < gameState.moves.length; i += 2) {
      pairs.push({
        moveNum: Math.floor(i / 2) + 1,
        white: gameState.moves[i],
        black: gameState.moves[i + 1],
      });
    }
    return pairs;
  }, [gameState]);

  const overlay = gameState?.overlay ?? null;
  const previewFrames = overlay?.previewFrames ?? [];
  const hasPreview = previewFrames.length > 1;
  const clampedStep = hasPreview ? Math.max(0, Math.min(previewStep, previewFrames.length - 1)) : 0;
  const activePreviewFrame = hasPreview ? previewFrames[clampedStep] : null;
  const isSteppingHypothetical = Boolean(activePreviewFrame && clampedStep > 0);
  const hasAnyOverlay = Boolean(
    overlay &&
      (overlay.arrows.length > 0 ||
        overlay.highlights.length > 0 ||
        overlay.previewFrames.length > 1 ||
        overlay.label)
  );

  const handleClockPreset = useCallback(
    async (minutes: 3 | 5 | 10) => {
      setClockPresetMins(minutes);
      try {
        const res = await fetch('/api/clock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ minutes }),
        });
        const data = await res.json();
        if (res.ok && data.fullState) {
          applyIncomingState(data.fullState);
        }
      } catch {
        // ignore clock preset network error
      }
    },
    [applyIncomingState]
  );

  const topColor: PlayerColor = orientation === 'white' ? 'black' : 'white';
  const bottomColor: PlayerColor = orientation;

  const renderPlayerStrip = (side: PlayerColor) => {
    if (!gameState) return null;
    const isUserSide = gameState.playerColor === side;
    const isTurn = gameState.turn === side && !gameState.isGameOver;
    const capturedPieces = side === 'white' ? gameState.captured.white : gameState.captured.black;
    const advantage =
      side === 'white'
        ? gameState.materialBalance > 0
          ? `+${gameState.materialBalance}`
          : ''
        : gameState.materialBalance < 0
          ? `+${Math.abs(gameState.materialBalance)}`
          : '';
    const clockMs = side === 'white' ? displayClocks.white : displayClocks.black;

    const playerTitle = isUserSide
      ? `You (${side === 'white' ? 'White' : 'Black'})`
      : gameState.opponent === 'stockfish'
        ? `Stockfish · ${gameState.elo}`
        : 'MCP / LLM';

    return (
      <div className="h-7 flex items-center justify-between gap-3 pl-[14px] pr-0.5">
        <div className="flex items-center gap-2 min-w-0">
          <div
            className={`w-3 h-3 rounded-[2px] shrink-0 border ${
              side === 'white'
                ? 'bg-[#EAE3D4] border-white/30'
                : 'bg-[#252A34] border-white/25'
            }`}
            aria-hidden="true"
          />
          <span className="text-xs font-semibold text-[#F1F3F5] truncate">{playerTitle}</span>
          {isTurn && (
            <span className="text-[11px] font-medium text-[#6F9D7E] whitespace-nowrap">Turn</span>
          )}
          {capturedPieces.length > 0 && (
            <span className="tracking-tight text-xs text-[#9BA3B0] leading-none truncate">
              {capturedPieces.map((p, idx) => (
                <span key={`${p}-${idx}`}>{PIECE_UNICODE[p]}</span>
              ))}
            </span>
          )}
          {advantage && (
            <span className="font-mono text-[11px] font-semibold tabular-nums text-[#C8CFD9]">
              {advantage}
            </span>
          )}
        </div>

        {clockEnabled && (
          <div
            className={`px-2 py-0.5 rounded font-mono text-xs font-semibold tabular-nums shrink-0 border ${
              isTurn
                ? 'bg-[#232A35] border-white/20 text-white'
                : 'bg-[#161A21] border-white/[0.06] text-[#8D96A5]'
            }`}
          >
            {formatClock(clockMs)}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className={`min-h-[100dvh] bg-[#12151A] text-[#F1F3F5] flex flex-col items-center px-2 sm:px-3 py-2 ${
        activeView === 'play' ? 'lg:h-[100dvh] lg:overflow-hidden' : ''
      }`}
    >
      <div
        className={`w-full flex flex-col gap-2 ${
          activeView === 'mcp' ? 'max-w-[1160px]' : 'max-w-[1140px] lg:w-fit lg:h-full'
        }`}
      >
        {/* Slim 42px Single-Row Top Bar matching main container width */}
        <header className="h-[42px] shrink-0 px-3 rounded-lg bg-[#181C23] border border-white/[0.08] flex items-center justify-between gap-4 sm:gap-6">
          {/* Zone 1: Brand Wordmark */}
          <button
            type="button"
            onClick={() => setActiveView('play')}
            className="font-display text-base font-semibold tracking-tight text-[#F1F3F5] whitespace-nowrap shrink-0 cursor-pointer"
          >
            KnightSync
          </button>

          {/* Zone 2: Single-line Nav Links */}
          <nav className="flex items-center gap-4 sm:gap-5 text-xs sm:text-sm font-medium">
            {(
              [
                ['play', 'Board'],
                ['analysis', 'Analysis'],
                ['mcp', 'MCP Setup'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setActiveView(id)}
                className={`py-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer border-b-2 ${
                  activeView === id
                    ? 'text-white border-[#558B67]'
                    : 'text-[#9BA3B0] border-transparent hover:text-white'
                }`}
              >
                {label}
              </button>
            ))}
          </nav>

          {/* Zone 3: Toggleable Clock (default OFF) + New Game */}
          <div className="flex items-center gap-2 shrink-0">
            {clockEnabled && (
              <div
                className="hidden sm:inline-flex items-center gap-0.5 p-0.5 rounded-md bg-[#12151A] border border-white/[0.08]"
                role="group"
                aria-label="Clock presets"
              >
                {([3, 5, 10] as const).map((mins) => (
                  <button
                    key={mins}
                    type="button"
                    onClick={() => handleClockPreset(mins)}
                    className={`px-1.5 py-0.5 rounded font-mono text-[11px] transition-colors cursor-pointer whitespace-nowrap ${
                      clockPresetMins === mins
                        ? 'bg-[#262D38] text-white'
                        : 'text-[#8D96A5] hover:text-white'
                    }`}
                  >
                    {mins}m
                  </button>
                ))}
              </div>
            )}

            <button
              type="button"
              onClick={() => setClockEnabled((prev) => !prev)}
              aria-pressed={clockEnabled}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                clockEnabled
                  ? 'bg-[#4E8762]/20 border-[#558B67] text-white'
                  : 'bg-[#1F2530] border-white/[0.08] text-[#C8CFD9] hover:bg-[#28303E]'
              }`}
              title="Toggle chess clock timers"
            >
              <Clock className="w-3.5 h-3.5" />
              <span className="hidden xs:inline">{clockEnabled ? 'Clock On' : 'Clock'}</span>
            </button>

            <button
              type="button"
              onClick={() => setNewGameOpen(true)}
              className="px-3 py-1 rounded-md text-xs font-medium bg-[#4E8762] hover:bg-[#5A9B71] text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              New Game
            </button>
          </div>
        </header>

        {/* Mobile Clock Presets Row (only shown on narrow screens when Clock is toggled ON) */}
        {clockEnabled && (
          <div className="sm:hidden flex items-center justify-end gap-1.5 text-xs">
            <span className="text-[#8D96A5]">Timer</span>
            <div className="inline-flex items-center gap-0.5 p-0.5 rounded-md bg-[#181C23] border border-white/[0.08]">
              {([3, 5, 10] as const).map((mins) => (
                <button
                  key={mins}
                  type="button"
                  onClick={() => handleClockPreset(mins)}
                  className={`px-2 py-0.5 rounded font-mono text-[11px] transition-colors cursor-pointer ${
                    clockPresetMins === mins ? 'bg-[#262D38] text-white' : 'text-[#8D96A5]'
                  }`}
                >
                  {mins}m
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Main Workspace */}
        <main className={`flex-1 min-h-0 ${activeView === 'mcp' ? 'py-2' : ''}`}>
          {!gameState ? (
            <div className="py-24 text-center text-sm text-[#9BA3B0]">
              Synchronizing stateful chess engine...
            </div>
          ) : activeView === 'mcp' ? (
            <McpConnectView state={gameState} onStateRefreshed={applyIncomingState} />
          ) : (
            <div className="flex flex-col lg:flex-row items-stretch justify-center gap-3 lg:h-full">
              {/* Dominant Chessboard Column: min(82dvh, 82vw) on desktop, full width on mobile */}
              <div className="flex flex-col justify-center w-full lg:w-[min(82dvh,82vw,calc(100dvh-132px),calc(100vw-370px))] shrink-0">
                {renderPlayerStrip(topColor)}

                <div className="relative my-1">
                  <ChessBoard
                    state={gameState}
                    orientation={orientation}
                    theme={boardTheme}
                    disabled={busy}
                    showHintArrow={showHintArrow}
                    displayFen={activePreviewFrame?.fen}
                    displayLastMove={
                      activePreviewFrame && activePreviewFrame.from && activePreviewFrame.to
                        ? { from: activePreviewFrame.from, to: activePreviewFrame.to }
                        : null
                    }
                    arrows={clampedStep === 0 ? overlay?.arrows ?? [] : []}
                    highlights={clampedStep === 0 ? overlay?.highlights ?? [] : []}
                    previewActive={isSteppingHypothetical}
                    onMove={handleMove}
                  />

                  {/* Floating Variation Stepper / Tactical Overlay Bar */}
                  {hasAnyOverlay && (
                    <div
                      className="mt-2 lg:mt-0 lg:absolute lg:left-[22px] lg:right-2 lg:bottom-2 z-30 p-2 rounded-lg bg-[#12151A]/95 backdrop-blur-sm border border-[#D4A24E]/45 flex flex-wrap items-center justify-between gap-2 shadow-xl"
                      role="region"
                      aria-label="Tactical overlay controls"
                    >
                      <div className="min-w-0 flex items-center gap-2 text-xs">
                        <span className="font-medium text-[#E8E2D4] truncate">
                          {overlay?.label || (hasPreview ? 'Variation Preview' : 'Tactical Overlay')}
                        </span>
                        {hasPreview && (
                          <>
                            <span className="text-[#6E7785]" aria-hidden="true">
                              ·
                            </span>
                            <span className="font-mono tabular-nums text-[#D4A24E] whitespace-nowrap">
                              {clampedStep === 0
                                ? `Live (0/${previewFrames.length - 1})`
                                : `Step ${clampedStep}/${previewFrames.length - 1} (${activePreviewFrame?.san})`}
                            </span>
                          </>
                        )}
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {hasPreview && (
                          <>
                            <button
                              type="button"
                              disabled={clampedStep <= 0}
                              onClick={() => setPreviewStep((s) => Math.max(0, s - 1))}
                              className="inline-flex items-center gap-0.5 px-2 py-1.5 min-h-[34px] rounded-md bg-[#1C212A] hover:bg-[#28303E] border border-white/10 text-xs font-medium text-[#F1F3F5] disabled:opacity-35 transition-colors cursor-pointer whitespace-nowrap"
                              aria-label="Previous preview step"
                            >
                              <ChevronLeft className="w-3.5 h-3.5" />
                              Prev
                            </button>
                            <button
                              type="button"
                              disabled={clampedStep >= previewFrames.length - 1}
                              onClick={() =>
                                setPreviewStep((s) => Math.min(previewFrames.length - 1, s + 1))
                              }
                              className="inline-flex items-center gap-0.5 px-2 py-1.5 min-h-[34px] rounded-md bg-[#1C212A] hover:bg-[#28303E] border border-white/10 text-xs font-medium text-[#F1F3F5] disabled:opacity-35 transition-colors cursor-pointer whitespace-nowrap"
                              aria-label="Next preview step"
                            >
                              Next
                              <ChevronRight className="w-3.5 h-3.5" />
                            </button>
                          </>
                        )}

                        <button
                          type="button"
                          onClick={handleClearOverlay}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 min-h-[34px] rounded-md bg-[#252C37] hover:bg-[#313A48] border border-white/10 text-xs font-medium text-[#F1F3F5] transition-colors cursor-pointer whitespace-nowrap"
                        >
                          <X className="w-3.5 h-3.5" />
                          {hasPreview ? 'Exit Preview' : 'Clear'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {renderPlayerStrip(bottomColor)}
              </div>

              {/* Compact Right-Hand Panel (matches board height on desktop, stacks below on narrow screens) */}
              <aside className="w-full lg:w-[320px] xl:w-[340px] shrink-0 rounded-lg bg-[#181C23] border border-white/[0.08] p-3.5 flex flex-col gap-3 lg:min-h-0 lg:overflow-hidden">
                {activeView === 'analysis' ? (
                  <div className="overflow-y-auto pr-0.5">
                    <AnalysisPanel state={gameState} busy={busy} onAnalyze={handleAnalyze} />
                  </div>
                ) : (
                  <>
                    {/* Status Header, Live ECO Opening & Exact Eval */}
                    <section className="pb-2.5 border-b border-white/[0.08] shrink-0">
                      <div className="flex items-baseline justify-between gap-2">
                        <h1 className="text-base font-semibold text-[#F1F3F5] truncate">
                          {formatStatusLabel(gameState)}
                        </h1>
                        <span className="font-mono text-sm font-semibold tabular-nums text-[#E8E2D4] shrink-0">
                          {gameState.evaluation?.mate !== null && gameState.evaluation?.mate !== undefined
                            ? `${gameState.evaluation.mate > 0 ? 'M' : '-M'}${Math.abs(gameState.evaluation.mate)}`
                            : `${(gameState.evaluation?.cp ?? 0) >= 0 ? '+' : ''}${((gameState.evaluation?.cp ?? 0) / 100).toFixed(2)}`}
                        </span>
                      </div>

                      {gameState.opening && (
                        <div className="mt-1 flex items-baseline gap-1.5 text-xs min-w-0">
                          <span className="font-mono font-semibold tabular-nums text-[#E8E2D4] shrink-0">
                            {gameState.opening.eco}
                          </span>
                          <span className="text-[#6E7785]" aria-hidden="true">
                            ·
                          </span>
                          <span className="text-[#C8CFD9] truncate">{gameState.opening.name}</span>
                        </div>
                      )}

                      <div className="mt-1 text-[11px] text-[#8D96A5] flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span>
                          {gameState.opponent === 'stockfish'
                            ? `Stockfish ${gameState.elo}`
                            : 'MCP / LLM'}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>
                          Best{' '}
                          <span className="font-mono text-[#E2E6EC]">
                            {gameState.evaluation?.bestMoveSan || '—'}
                          </span>
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="tabular-nums">{gameState.legalMoveCount} legal</span>
                      </div>

                      {gameState.lastMoveAssessment && (
                        <p
                          className={`mt-1.5 text-xs font-medium ${
                            CLASSIFICATION_GLYPH[gameState.lastMoveAssessment.classification].colorClass
                          }`}
                        >
                          {gameState.lastMoveAssessment.summary}
                        </p>
                      )}

                      {gameState.isGameOver && (
                        <div className="mt-2 flex items-center justify-between gap-2 pt-2 border-t border-white/[0.06]">
                          <span className="text-xs text-[#C8CFD9]">Game finished</span>
                          <button
                            type="button"
                            onClick={() => setNewGameOpen(true)}
                            className="px-3 py-1 rounded-md text-xs font-medium bg-[#4E8762] hover:bg-[#5A9B71] text-white transition-colors cursor-pointer whitespace-nowrap"
                          >
                            Play Again
                          </button>
                        </div>
                      )}

                      {errorMsg && (
                        <div
                          role="alert"
                          className="mt-2 p-2 rounded-md bg-[#D6545C]/12 border border-[#D6545C]/30 text-xs text-[#F5B2B7]"
                        >
                          {errorMsg}
                        </div>
                      )}
                    </section>

                    {/* Scrollable Move History Sheet (fills available vertical space cleanly) */}
                    <section className="flex-1 min-h-[140px] flex flex-col overflow-hidden">
                      <div className="flex items-center justify-between mb-1.5 shrink-0">
                        <h2 className="text-xs font-semibold text-[#C8CFD9]">Move History</h2>
                        <span className="text-[11px] font-mono tabular-nums text-[#8D96A5]">
                          {gameState.moves.length} {gameState.moves.length === 1 ? 'ply' : 'plies'}
                        </span>
                      </div>

                      <div className="flex-1 overflow-y-auto rounded-md bg-[#12151A] border border-white/[0.06] divide-y divide-white/[0.04]">
                        {movePairs.length === 0 ? (
                          <div className="py-8 px-3 text-center text-xs text-[#6E7785]">
                            Make a move on the board or invoke make_move via MCP.
                          </div>
                        ) : (
                          movePairs.map((pair) => (
                            <div
                              key={pair.moveNum}
                              className="grid grid-cols-12 items-center px-2.5 py-1 font-mono text-xs tabular-nums"
                            >
                              <span className="col-span-2 text-[#6E7785]">{pair.moveNum}.</span>
                              <span className="col-span-5 text-[#F1F3F5]">
                                {pair.white?.san}
                                {pair.white?.classification &&
                                  CLASSIFICATION_GLYPH[pair.white.classification].symbol && (
                                    <span
                                      className={`ml-1 ${
                                        CLASSIFICATION_GLYPH[pair.white.classification].colorClass
                                      }`}
                                    >
                                      {CLASSIFICATION_GLYPH[pair.white.classification].symbol}
                                    </span>
                                  )}
                              </span>
                              <span className="col-span-5 text-[#D5DAE1]">
                                {pair.black?.san || ''}
                                {pair.black?.classification &&
                                  CLASSIFICATION_GLYPH[pair.black.classification].symbol && (
                                    <span
                                      className={`ml-1 ${
                                        CLASSIFICATION_GLYPH[pair.black.classification].colorClass
                                      }`}
                                    >
                                      {CLASSIFICATION_GLYPH[pair.black.classification].symbol}
                                    </span>
                                  )}
                              </span>
                            </div>
                          ))
                        )}
                      </div>
                    </section>

                    {/* Compact Clickable Top Engine Lines */}
                    {gameState.evaluation && gameState.evaluation.topLines.length > 0 && (
                      <section className="shrink-0 pt-2 border-t border-white/[0.08]">
                        <div className="flex items-center justify-between mb-1">
                          <h2 className="text-xs font-semibold text-[#C8CFD9]">Engine Lines</h2>
                          <button
                            type="button"
                            onClick={() => setActiveView('analysis')}
                            className="text-[11px] text-[#9BA3B0] hover:text-white transition-colors cursor-pointer"
                          >
                            Full analysis
                          </button>
                        </div>
                        <div className="space-y-0.5">
                          {gameState.evaluation.topLines.slice(0, 3).map((pv) => (
                            <button
                              key={pv.rank}
                              type="button"
                              onClick={() =>
                                handlePreviewVariation(
                                  pv.sanLine,
                                  `Engine Line #${pv.rank}`,
                                  pv.uciLine[0]
                                )
                              }
                              className="w-full text-left flex items-baseline gap-2 px-1.5 py-1 rounded hover:bg-white/[0.04] transition-colors text-[11px] font-mono cursor-pointer"
                              title="Click to step through this variation on the board"
                            >
                              <span className="w-11 shrink-0 tabular-nums text-[#E8E2D4]">
                                {pv.mate !== null
                                  ? `${pv.mate > 0 ? 'M' : '-M'}${Math.abs(pv.mate)}`
                                  : `${(pv.cp ?? 0) >= 0 ? '+' : ''}${((pv.cp ?? 0) / 100).toFixed(2)}`}
                              </span>
                              <span className="text-[#9BA3B0] truncate">
                                {pv.sanLine.slice(0, 5).join(' ')}
                              </span>
                            </button>
                          ))}
                        </div>
                      </section>
                    )}

                    {/* Action Buttons + SAN/UCI Quick Input + Board Theme Footer */}
                    <section className="shrink-0 pt-2 border-t border-white/[0.08] space-y-2">
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          handleMove(sanInput);
                        }}
                        className="flex items-center gap-1.5"
                      >
                        <input
                          type="text"
                          value={sanInput}
                          onChange={(e) => setSanInput(e.target.value)}
                          placeholder="SAN or UCI (e.g. Nf3, e2e4)"
                          disabled={busy || gameState.isGameOver}
                          className="flex-1 min-w-0 px-2.5 py-1.5 rounded-md bg-[#12151A] border border-white/10 font-mono text-xs text-white placeholder:text-[#666F7D] focus:outline-none focus:border-[#558B67] disabled:opacity-50"
                        />
                        <button
                          type="submit"
                          disabled={busy || !sanInput.trim() || gameState.isGameOver}
                          className="px-3 py-1.5 rounded-md bg-[#252C37] hover:bg-[#313A48] border border-white/10 text-xs font-medium text-white disabled:opacity-40 transition-colors cursor-pointer whitespace-nowrap"
                        >
                          Play
                        </button>
                      </form>

                      <div className="grid grid-cols-5 gap-1.5">
                        <button
                          type="button"
                          disabled={busy || gameState.moves.length === 0}
                          onClick={handleUndo}
                          className="flex flex-col items-center justify-center gap-0.5 py-1.5 px-1 rounded-md bg-[#12151A] hover:bg-[#222833] border border-white/[0.08] text-[11px] font-medium text-[#D5DAE1] disabled:opacity-40 transition-colors cursor-pointer whitespace-nowrap"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          Undo
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleAnalyze(14)}
                          className="flex flex-col items-center justify-center gap-0.5 py-1.5 px-1 rounded-md bg-[#12151A] hover:bg-[#222833] border border-white/[0.08] text-[11px] font-medium text-[#D5DAE1] disabled:opacity-40 transition-colors cursor-pointer whitespace-nowrap"
                        >
                          <Search className="w-3.5 h-3.5" />
                          Analyze
                        </button>
                        <button
                          type="button"
                          onClick={() => setShowHintArrow((prev) => !prev)}
                          className={`flex flex-col items-center justify-center gap-0.5 py-1.5 px-1 rounded-md border text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap ${
                            showHintArrow
                              ? 'bg-[#4E8762]/20 border-[#558B67] text-white'
                              : 'bg-[#12151A] hover:bg-[#222833] border-white/[0.08] text-[#D5DAE1]'
                          }`}
                        >
                          <Compass className="w-3.5 h-3.5" />
                          Hint
                        </button>
                        <button
                          type="button"
                          onClick={() => setOrientation((prev) => (prev === 'white' ? 'black' : 'white'))}
                          className="flex flex-col items-center justify-center gap-0.5 py-1.5 px-1 rounded-md bg-[#12151A] hover:bg-[#222833] border border-white/[0.08] text-[11px] font-medium text-[#D5DAE1] transition-colors cursor-pointer whitespace-nowrap"
                        >
                          <ArrowLeftRight className="w-3.5 h-3.5" />
                          Flip
                        </button>
                        <button
                          type="button"
                          onClick={() => setMuted((prev) => !prev)}
                          className="flex flex-col items-center justify-center gap-0.5 py-1.5 px-1 rounded-md bg-[#12151A] hover:bg-[#222833] border border-white/[0.08] text-[11px] font-medium text-[#D5DAE1] transition-colors cursor-pointer whitespace-nowrap"
                        >
                          {muted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
                          {muted ? 'Muted' : 'Sound'}
                        </button>
                      </div>

                      <div className="flex items-center justify-between gap-2 text-[11px] text-[#8D96A5] pt-0.5">
                        <div className="flex items-center gap-1">
                          {(
                            [
                              ['tournament', 'Green'],
                              ['walnut', 'Walnut'],
                              ['slate', 'Slate'],
                            ] as const
                          ).map(([id, label]) => (
                            <button
                              key={id}
                              type="button"
                              onClick={() => setBoardTheme(id)}
                              className={`px-1.5 py-0.5 rounded transition-colors cursor-pointer whitespace-nowrap ${
                                boardTheme === id
                                  ? 'bg-[#262D38] text-white'
                                  : 'text-[#8D96A5] hover:text-white'
                              }`}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                        <span className="truncate">{wsConnected ? 'WS synced' : 'Reconnecting'}</span>
                      </div>
                    </section>
                  </>
                )}
              </aside>
            </div>
          )}
        </main>
      </div>

      <NewGameModal
        open={newGameOpen}
        defaultColor={gameState?.playerColor ?? 'white'}
        defaultOpponent={gameState?.opponent ?? 'stockfish'}
        defaultElo={gameState?.elo ?? 1600}
        loading={busy}
        onClose={() => setNewGameOpen(false)}
        onStart={handleNewGame}
      />
    </div>
  );
}
