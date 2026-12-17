import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Chess, type Move } from 'chess.js';
import type {
  EngineEvaluation,
  LastMoveAssessment,
  MoveClassification,
  PlayerColor,
  PrincipalVariation,
} from './types.ts';

const CANDIDATE_BINARY_PATHS = [
  '/opt/homebrew/bin/stockfish',
  '/usr/local/bin/stockfish',
  '/usr/games/stockfish',
  '/usr/bin/stockfish',
];

interface DiscoveredStockfish {
  command: string;
  args: string[];
  mode: 'stockfish' | 'stockfish-wasm';
  displayPath: string;
}

function discoverStockfishTarget(): DiscoveredStockfish | null {
  const envPath = process.env.STOCKFISH_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) {
    return { command: envPath, args: [], mode: 'stockfish', displayPath: envPath };
  }

  for (const candidate of CANDIDATE_BINARY_PATHS) {
    if (fs.existsSync(candidate)) {
      return { command: candidate, args: [], mode: 'stockfish', displayPath: candidate };
    }
  }

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const full = path.join(dir, process.platform === 'win32' ? 'stockfish.exe' : 'stockfish');
    if (fs.existsSync(full)) {
      return { command: full, args: [], mode: 'stockfish', displayPath: full };
    }
  }

  // Fallback to bundled Stockfish 19 Lite WASM (runs directly on Google Cloud Run without apt-get)
  const wasmCandidates = [
    path.resolve(process.cwd(), 'node_modules', 'stockfish', 'bin', 'stockfish-19-lite-single.js'),
    path.resolve(process.cwd(), 'node_modules', 'stockfish', 'bin', 'stockfish-19-single.js'),
  ];
  for (const wasmScript of wasmCandidates) {
    if (fs.existsSync(wasmScript)) {
      return {
        command: process.execPath,
        args: [wasmScript],
        mode: 'stockfish-wasm',
        displayPath: wasmScript,
      };
    }
  }

  return null;
}

function uciLineToSan(fen: string, uciMoves: string[]): string[] {
  const clone = new Chess(fen);
  const sanMoves: string[] = [];
  for (const uci of uciMoves) {
    if (uci.length < 4) break;
    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    const promotion = uci.length >= 5 ? uci[4] : undefined;
    try {
      const moved = clone.move({ from, to, promotion });
      if (!moved) break;
      sanMoves.push(moved.san);
    } catch {
      break;
    }
  }
  return sanMoves;
}

// -----------------------------------------------------------------------------
// UCI Stockfish Process Bridge (supports both native binary and Stockfish 19 WASM)
// -----------------------------------------------------------------------------
class UciStockfishProcess {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private listeners: Array<(line: string) => void> = [];
  private engineName = 'Stockfish UCI';
  private ready = false;
  private queue: Promise<void> = Promise.resolve();
  readonly target: DiscoveredStockfish;

  constructor(target: DiscoveredStockfish) {
    this.target = target;
  }

  private async ensureStarted(): Promise<void> {
    if (this.proc && !this.proc.killed && this.ready) {
      return;
    }

    this.proc = spawn(this.target.command, this.target.args, {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      let idx: number;
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line.startsWith('id name ')) {
          this.engineName = line.slice(8).trim();
        }
        for (const fn of [...this.listeners]) {
          fn(line);
        }
      }
    });

    this.proc.on('exit', () => {
      this.ready = false;
      this.proc = null;
    });

    await this.sendAndWait('uci', (line) => line === 'uciok', 8000);
    await this.sendAndWait('isready', (line) => line === 'readyok', 8000);
    this.ready = true;
  }

  private send(command: string): void {
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error('Stockfish process is not writable');
    }
    this.proc.stdin.write(`${command}\n`);
  }

  private sendAndWait(
    command: string,
    predicate: (line: string) => boolean,
    timeoutMs: number,
    onLine?: (line: string) => void
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Stockfish timed out waiting for response to: ${command}`));
      }, timeoutMs);

      const handler = (line: string) => {
        onLine?.(line);
        if (predicate(line)) {
          cleanup();
          resolve(line);
        }
      };

      const cleanup = () => {
        clearTimeout(timer);
        this.listeners = this.listeners.filter((fn) => fn !== handler);
      };

      this.listeners.push(handler);
      this.send(command);
    });
  }

  async runExclusive<T>(task: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    const prev = this.queue;
    this.queue = prev.then(() => next);
    await prev;
    try {
      await this.ensureStarted();
      return await task();
    } finally {
      release();
    }
  }

  async analyze(fen: string, depth: number, multiPv: number): Promise<EngineEvaluation> {
    return this.runExclusive(async () => {
      const chess = new Chess(fen);
      const safeFen = chess.fen();

      if (chess.isGameOver()) {
        return {
          cp: chess.isCheckmate() ? null : 0,
          mate: chess.isCheckmate() ? 0 : null,
          depth: 0,
          bestMoveUci: null,
          bestMoveSan: null,
          topLines: [],
          engineName: this.engineName,
          engineMode: this.target.mode,
          evaluatedAt: Date.now(),
        };
      }

      const sideSign = chess.turn() === 'w' ? 1 : -1;
      const maxDepth = this.target.mode === 'stockfish-wasm' ? 15 : 22;
      const safeDepth = Math.max(1, Math.min(maxDepth, Math.floor(depth)));
      const safeMultiPv = Math.max(1, Math.min(5, Math.floor(multiPv)));

      this.send('setoption name UCI_LimitStrength value false');
      this.send(`setoption name MultiPV value ${safeMultiPv}`);
      await this.sendAndWait('isready', (l) => l === 'readyok', 5000);

      this.send(`position fen ${safeFen}`);
      const pvMap = new Map<number, PrincipalVariation>();
      let reachedDepth = safeDepth;

      const bestLine = await this.sendAndWait(
        `go depth ${safeDepth}`,
        (line) => line.startsWith('bestmove '),
        25000,
        (line) => {
          if (!line.startsWith('info ') || !line.includes(' pv ')) return;
          const depthMatch = line.match(/\bdepth (\d+)/);
          const mpvMatch = line.match(/\bmultipv (\d+)/);
          const scoreMatch = line.match(/\bscore (cp|mate) (-?\d+)/);
          const pvIdx = line.indexOf(' pv ');
          if (!scoreMatch || pvIdx === -1) return;

          if (depthMatch) reachedDepth = Number(depthMatch[1]);
          const rank = mpvMatch ? Number(mpvMatch[1]) : 1;
          const scoreType = scoreMatch[1];
          const rawVal = Number(scoreMatch[2]) * sideSign;
          const uciMoves = line
            .slice(pvIdx + 4)
            .trim()
            .split(/\s+/)
            .slice(0, 8);

          pvMap.set(rank, {
            rank,
            cp: scoreType === 'cp' ? rawVal : null,
            mate: scoreType === 'mate' ? rawVal : null,
            uciLine: uciMoves,
            sanLine: uciLineToSan(safeFen, uciMoves),
          });
        }
      );

      const bestMoveToken = bestLine.split(/\s+/)[1];
      const bestMoveUci = bestMoveToken && bestMoveToken !== '(none)' ? bestMoveToken : null;
      const topLines = Array.from(pvMap.values()).sort((a, b) => a.rank - b.rank);
      const primary = topLines[0];

      return {
        cp: primary?.cp ?? 0,
        mate: primary?.mate ?? null,
        depth: reachedDepth,
        bestMoveUci: bestMoveUci ?? primary?.uciLine[0] ?? null,
        bestMoveSan: primary?.sanLine[0] ?? (bestMoveUci ? uciLineToSan(safeFen, [bestMoveUci])[0] ?? null : null),
        topLines,
        engineName: this.engineName,
        engineMode: this.target.mode,
        evaluatedAt: Date.now(),
      };
    });
  }

  async chooseMove(fen: string, elo: number): Promise<{ uci: string; evalCp: number | null; evalMate: number | null }> {
    return this.runExclusive(async () => {
      const chess = new Chess(fen);
      const safeFen = chess.fen();
      const sideSign = chess.turn() === 'w' ? 1 : -1;
      const clampedElo = Math.max(800, Math.min(2850, Math.round(elo)));
      const stockfishElo = Math.max(1320, Math.min(2850, clampedElo));

      this.send('setoption name MultiPV value 1');
      if (clampedElo < 2800) {
        this.send('setoption name UCI_LimitStrength value true');
        this.send(`setoption name UCI_Elo value ${stockfishElo}`);
      } else {
        this.send('setoption name UCI_LimitStrength value false');
      }
      await this.sendAndWait('isready', (l) => l === 'readyok', 4000);

      this.send(`position fen ${safeFen}`);
      let lastCp: number | null = null;
      let lastMate: number | null = null;

      const movetime = clampedElo < 1200 ? 120 : clampedElo < 1800 ? 280 : 480;
      const bestLine = await this.sendAndWait(
        `go movetime ${movetime}`,
        (line) => line.startsWith('bestmove '),
        15000,
        (line) => {
          const scoreMatch = line.match(/\bscore (cp|mate) (-?\d+)/);
          if (scoreMatch) {
            const val = Number(scoreMatch[2]) * sideSign;
            if (scoreMatch[1] === 'cp') {
              lastCp = val;
              lastMate = null;
            } else {
              lastMate = val;
              lastCp = null;
            }
          }
        }
      );

      const uci = bestLine.split(/\s+/)[1];
      if (!uci || uci === '(none)') {
        throw new Error('Stockfish returned no legal move');
      }

      return { uci, evalCp: lastCp, evalMate: lastMate };
    });
  }

  dispose(): void {
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.stdin.write('quit\n');
      } catch {
        // ignore write failure during shutdown
      }
      this.proc.kill();
    }
    this.proc = null;
    this.ready = false;
  }
}

// -----------------------------------------------------------------------------
// Built-In Pure-TypeScript Tactical Chess Engine (PeSTO PST + Alpha-Beta + QSearch)
// Used automatically when native Stockfish binary is not installed in the environment.
// -----------------------------------------------------------------------------
const PIECE_VALUES: Record<string, number> = {
  p: 100,
  n: 320,
  b: 330,
  r: 500,
  q: 900,
  k: 20000,
};

// Piece-square tables from White's perspective (rank 8 -> rank 1, files a -> h)
const PST: Record<string, number[]> = {
  p: [
    0, 0, 0, 0, 0, 0, 0, 0,
    50, 50, 50, 50, 50, 50, 50, 50,
    12, 12, 22, 32, 32, 22, 12, 12,
    6, 6, 12, 27, 27, 12, 6, 6,
    0, 0, 4, 24, 24, 4, 0, 0,
    5, -4, -8, 2, 2, -8, -4, 5,
    5, 10, 10, -20, -20, 10, 10, 5,
    0, 0, 0, 0, 0, 0, 0, 0,
  ],
  n: [
    -50, -40, -30, -30, -30, -30, -40, -50,
    -40, -20, 0, 4, 4, 0, -20, -40,
    -30, 4, 14, 18, 18, 14, 4, -30,
    -30, 6, 18, 24, 24, 18, 6, -30,
    -30, 4, 18, 24, 24, 18, 4, -30,
    -30, 6, 14, 18, 18, 14, 6, -30,
    -40, -20, 0, 5, 5, 0, -20, -40,
    -50, -40, -30, -30, -30, -30, -40, -50,
  ],
  b: [
    -20, -10, -10, -10, -10, -10, -10, -20,
    -10, 2, 0, 0, 0, 0, 2, -10,
    -10, 4, 10, 12, 12, 10, 4, -10,
    -10, 6, 10, 14, 14, 10, 6, -10,
    -10, 2, 12, 14, 14, 12, 2, -10,
    -10, 10, 10, 12, 12, 10, 10, -10,
    -10, 8, 0, 0, 0, 0, 8, -10,
    -20, -10, -10, -10, -10, -10, -10, -20,
  ],
  r: [
    0, 0, 0, 4, 4, 0, 0, 0,
    6, 12, 12, 12, 12, 12, 12, 6,
    -4, 0, 0, 0, 0, 0, 0, -4,
    -4, 0, 0, 0, 0, 0, 0, -4,
    -4, 0, 0, 0, 0, 0, 0, -4,
    -4, 0, 0, 0, 0, 0, 0, -4,
    -4, 0, 0, 0, 0, 0, 0, -4,
    0, 0, 4, 8, 8, 4, 0, 0,
  ],
  q: [
    -20, -10, -10, -5, -5, -10, -10, -20,
    -10, 0, 0, 0, 0, 0, 0, -10,
    -10, 0, 6, 6, 6, 6, 0, -10,
    -5, 0, 6, 8, 8, 6, 0, -5,
    0, 0, 6, 8, 8, 6, 0, -5,
    -10, 5, 6, 6, 6, 6, 0, -10,
    -10, 0, 5, 0, 0, 0, 0, -10,
    -20, -10, -10, -5, -5, -10, -10, -20,
  ],
  k: [
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -30, -40, -40, -50, -50, -40, -40, -30,
    -20, -30, -30, -40, -40, -30, -30, -20,
    -10, -20, -20, -20, -20, -20, -20, -10,
    20, 20, 0, 0, 0, 0, 20, 20,
    20, 32, 12, 0, 0, 12, 32, 20,
  ],
};

const MATE_SCORE = 30000;

function evaluateStaticWhitePerspective(chess: Chess): number {
  const board = chess.board();
  let score = 0;
  let whiteBishops = 0;
  let blackBishops = 0;

  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const sq = board[r][c];
      if (!sq) continue;
      const base = PIECE_VALUES[sq.type] ?? 0;
      const table = PST[sq.type];
      if (sq.color === 'w') {
        if (sq.type === 'b') whiteBishops++;
        score += base + (table ? table[r * 8 + c] : 0);
      } else {
        if (sq.type === 'b') blackBishops++;
        const mirroredIdx = (7 - r) * 8 + c;
        score -= base + (table ? table[mirroredIdx] : 0);
      }
    }
  }

  if (whiteBishops >= 2) score += 28;
  if (blackBishops >= 2) score -= 28;

  return score;
}

function orderMoves(moves: Move[]): Move[] {
  return moves.sort((a, b) => {
    const scoreMove = (m: Move) => {
      let s = 0;
      if (m.captured) {
        s += 10 * (PIECE_VALUES[m.captured] ?? 0) - (PIECE_VALUES[m.piece] ?? 0);
      }
      if (m.promotion) {
        s += PIECE_VALUES[m.promotion] ?? 800;
      }
      if (m.san.includes('+')) s += 45;
      return s;
    };
    return scoreMove(b) - scoreMove(a);
  });
}

function moveToUci(move: Move): string {
  return `${move.from}${move.to}${move.promotion ?? ''}`;
}

class BuiltinTacticalEngine {
  private nodes = 0;
  private maxNodes = 1200;

  private quiesce(chess: Chess, alpha: number, beta: number, qDepth: number): number {
    this.nodes++;
    const turnSign = chess.turn() === 'w' ? 1 : -1;
    const standPat = evaluateStaticWhitePerspective(chess) * turnSign;

    if (standPat >= beta) return beta;
    if (standPat > alpha) alpha = standPat;
    if (qDepth <= 0 || this.nodes > this.maxNodes) return alpha;

    const tacticalMoves = orderMoves(
      chess.moves({ verbose: true }).filter((m) => Boolean(m.captured || m.promotion))
    );

    for (const move of tacticalMoves) {
      if (this.nodes > this.maxNodes) break;
      chess.move(move);
      const score = -this.quiesce(chess, -beta, -alpha, qDepth - 1);
      chess.undo();

      if (score >= beta) return beta;
      if (score > alpha) alpha = score;
    }

    return alpha;
  }

  private negamax(
    chess: Chess,
    depth: number,
    alpha: number,
    beta: number,
    ply: number
  ): { score: number; pv: string[] } {
    this.nodes++;

    if (chess.isCheckmate()) {
      return { score: -(MATE_SCORE - ply), pv: [] };
    }
    if (chess.isDraw() || chess.isStalemate()) {
      return { score: 0, pv: [] };
    }
    if (depth <= 0 || this.nodes > this.maxNodes) {
      return { score: this.quiesce(chess, alpha, beta, 1), pv: [] };
    }

    const moves = orderMoves(chess.moves({ verbose: true }));
    let bestScore = -Infinity;
    let bestPv: string[] = [];

    for (const move of moves) {
      if (this.nodes > this.maxNodes && bestScore > -Infinity) break;
      chess.move(move);
      const child = this.negamax(chess, depth - 1, -beta, -alpha, ply + 1);
      const score = -child.score;
      chess.undo();

      if (score > bestScore) {
        bestScore = score;
        bestPv = [moveToUci(move), ...child.pv];
      }
      if (score > alpha) {
        alpha = score;
      }
      if (alpha >= beta) {
        break;
      }
    }

    return { score: bestScore, pv: bestPv };
  }

  analyze(fen: string, requestedDepth: number, multiPv = 3): EngineEvaluation {
    const chess = new Chess(fen);
    const safeFen = chess.fen();
    const turnSign = chess.turn() === 'w' ? 1 : -1;
    // Fast bounded search for JS fallback (<60ms quick eval, <220ms deep analysis)
    const searchDepth = requestedDepth >= 14 ? 2 : 1;
    this.maxNodes = requestedDepth >= 14 ? 3200 : 900;

    if (chess.isGameOver()) {
      let mate: number | null = null;
      if (chess.isCheckmate()) {
        mate = chess.turn() === 'w' ? -0 : 0;
      }
      return {
        cp: chess.isCheckmate() ? null : 0,
        mate,
        depth: 0,
        bestMoveUci: null,
        bestMoveSan: null,
        topLines: [],
        engineName: 'KnightSync Built-in Tactical Engine (Stockfish fallback)',
        engineMode: 'builtin',
        evaluatedAt: Date.now(),
      };
    }

    const rootMoves = orderMoves(chess.moves({ verbose: true }));
    const scored: Array<{
      uci: string;
      whiteScore: number;
      pv: string[];
    }> = [];

    this.nodes = 0;
    for (const move of rootMoves) {
      chess.move(move);
      const result = this.negamax(chess, searchDepth - 1, -MATE_SCORE - 100, MATE_SCORE + 100, 1);
      const moverScore = -result.score;
      chess.undo();

      scored.push({
        uci: moveToUci(move),
        whiteScore: moverScore * turnSign,
        pv: [moveToUci(move), ...result.pv],
      });
    }

    // Sort from side-to-move perspective (best for side to move first)
    scored.sort((a, b) => (b.whiteScore - a.whiteScore) * turnSign);

    const topLines: PrincipalVariation[] = scored.slice(0, multiPv).map((entry, idx) => {
      const absScore = Math.abs(entry.whiteScore);
      let cp: number | null = Math.round(entry.whiteScore);
      let mate: number | null = null;

      if (absScore > MATE_SCORE - 200) {
        const pliesToMate = Math.max(1, MATE_SCORE - absScore);
        const movesToMate = Math.ceil(pliesToMate / 2);
        mate = entry.whiteScore > 0 ? movesToMate : -movesToMate;
        cp = null;
      }

      return {
        rank: idx + 1,
        cp,
        mate,
        uciLine: entry.pv.slice(0, 6),
        sanLine: uciLineToSan(safeFen, entry.pv.slice(0, 6)),
      };
    });

    const best = topLines[0];
    return {
      cp: best?.cp ?? 0,
      mate: best?.mate ?? null,
      depth: searchDepth + 2, // effective depth with quiescence
      bestMoveUci: best?.uciLine[0] ?? null,
      bestMoveSan: best?.sanLine[0] ?? null,
      topLines,
      engineName: 'KnightSync Built-in Engine (install Stockfish for full NNUE)',
      engineMode: 'builtin',
      evaluatedAt: Date.now(),
    };
  }

  chooseMove(fen: string, elo: number): { uci: string; evalCp: number | null; evalMate: number | null } {
    const analysis = this.analyze(fen, elo >= 1800 ? 12 : 8, 5);
    if (analysis.topLines.length === 0) {
      throw new Error('No legal moves available');
    }

    // Scale candidate selection noise by Elo rating for realistic sparring
    const clampedElo = Math.max(800, Math.min(2800, elo));
    let chosen = analysis.topLines[0];

    if (clampedElo < 1200 && analysis.topLines.length >= 3) {
      const roll = Math.random();
      chosen = roll < 0.45 ? analysis.topLines[0] : roll < 0.8 ? analysis.topLines[1] : analysis.topLines[2];
    } else if (clampedElo < 1650 && analysis.topLines.length >= 2) {
      const roll = Math.random();
      chosen = roll < 0.72 ? analysis.topLines[0] : analysis.topLines[1];
    }

    return {
      uci: chosen.uciLine[0],
      evalCp: chosen.cp,
      evalMate: chosen.mate,
    };
  }
}

// -----------------------------------------------------------------------------
// Unified StockfishService (native Stockfish binary -> Stockfish 19 Lite WASM -> built-in fallback)
// -----------------------------------------------------------------------------
export class StockfishService {
  private uci: UciStockfishProcess | null = null;
  private builtin = new BuiltinTacticalEngine();
  private target: DiscoveredStockfish | null;

  constructor(explicitBinaryPath?: string | null) {
    if (explicitBinaryPath === null) {
      this.target = null;
    } else if (typeof explicitBinaryPath === 'string' && explicitBinaryPath.trim()) {
      this.target = {
        command: explicitBinaryPath.trim(),
        args: [],
        mode: 'stockfish',
        displayPath: explicitBinaryPath.trim(),
      };
    } else {
      this.target = discoverStockfishTarget();
    }

    if (this.target) {
      this.uci = new UciStockfishProcess(this.target);
    }
  }

  getEngineInfo(): { mode: 'stockfish' | 'stockfish-wasm' | 'builtin'; binaryPath: string | null } {
    return {
      mode: this.target ? this.target.mode : 'builtin',
      binaryPath: this.target?.displayPath ?? null,
    };
  }

  async analyze(fen: string, depth = 10, multiPv = 3): Promise<EngineEvaluation> {
    if (this.uci) {
      try {
        return await this.uci.analyze(fen, depth, multiPv);
      } catch {
        // Fallback if process exits unexpectedly
      }
    }
    return this.builtin.analyze(fen, depth, multiPv);
  }

  async getBestMove(
    fen: string,
    elo = 1600
  ): Promise<{ uci: string; evalCp: number | null; evalMate: number | null }> {
    if (this.uci) {
      try {
        return await this.uci.chooseMove(fen, elo);
      } catch {
        // Fallback if process exits unexpectedly
      }
    }
    return this.builtin.chooseMove(fen, elo);
  }

  dispose(): void {
    this.uci?.dispose();
  }
}

export function scoreToEffectiveCp(cp: number | null, mate: number | null): number {
  if (mate !== null) {
    return mate > 0 ? 10000 - Math.abs(mate) * 50 : -10000 + Math.abs(mate) * 50;
  }
  return cp ?? 0;
}

export function formatEvalScore(cp: number | null, mate: number | null): string {
  if (mate !== null) {
    if (mate === 0) return '#';
    return mate > 0 ? `M${mate}` : `-M${Math.abs(mate)}`;
  }
  const val = (cp ?? 0) / 100;
  return val >= 0 ? `+${val.toFixed(2)}` : val.toFixed(2);
}

export function classifyMoveDelta(
  san: string,
  mover: PlayerColor,
  beforeCp: number | null,
  beforeMate: number | null,
  afterCp: number | null,
  afterMate: number | null
): LastMoveAssessment {
  const beforeEff = scoreToEffectiveCp(beforeCp, beforeMate);
  const afterEff = scoreToEffectiveCp(afterCp, afterMate);
  const sign = mover === 'white' ? 1 : -1;
  const cpLoss = Math.max(0, Math.round((beforeEff - afterEff) * sign));

  let classification: MoveClassification;
  let summary: string;

  if (cpLoss >= 250) {
    classification = 'blunder';
    summary = `${san} is a blunder (-${(cpLoss / 100).toFixed(2)} pawns).`;
  } else if (cpLoss >= 120) {
    classification = 'mistake';
    summary = `${san} is a mistake (-${(cpLoss / 100).toFixed(2)} pawns).`;
  } else if (cpLoss >= 50) {
    classification = 'inaccuracy';
    summary = `${san} is an inaccuracy (-${(cpLoss / 100).toFixed(2)} pawns).`;
  } else if (cpLoss <= 12) {
    classification = 'best';
    summary = `${san} maintains top engine accuracy.`;
  } else {
    classification = 'good';
    summary = `${san} is solid (-${(cpLoss / 100).toFixed(2)} pawns).`;
  }

  return {
    san,
    mover,
    cpLoss,
    classification,
    summary,
  };
}
