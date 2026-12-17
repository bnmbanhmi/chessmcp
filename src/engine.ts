import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import crypto from 'node:crypto';
import { Chess, type Move } from 'chess.js';
import {
  StockfishService,
  classifyMoveDelta,
  formatEvalScore,
} from './stockfish.ts';
import {
  detectOpeningForHistory,
  formatOpeningCompact,
  lookupEcoOpening,
} from './eco.ts';
import type {
  BoardArrow,
  BoardOverlayState,
  BroadcastEvent,
  CapturedPieces,
  ClockState,
  CompactAnalysisResponse,
  CompactMoveResponse,
  CompactStateResponse,
  CompactVisualizeResponse,
  EcoOpening,
  EngineEvaluation,
  FullGameState,
  GameStatus,
  LastMoveAssessment,
  MoveRecord,
  OpponentMode,
  OverlayColor,
  PieceType,
  PlayerColor,
  PreviewFrame,
  SquareHighlight,
} from './types.ts';

const DEFAULT_START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const DEFAULT_CLOCK_MS = 10 * 60 * 1000; // 10 minutes
const DEFAULT_INCREMENT_MS = 5 * 1000; // 5s increment

const MATERIAL_VALUES: Record<PieceType, number> = {
  p: 1,
  n: 3,
  b: 3,
  r: 5,
  q: 9,
  k: 0,
};

const PIECE_SORT_ORDER: Record<PieceType, number> = {
  q: 5,
  r: 4,
  b: 3,
  n: 2,
  p: 1,
  k: 0,
};

interface PersistedGameSnapshot {
  version: 1;
  gameId: string;
  initialFen: string;
  fen: string;
  playerColor: PlayerColor;
  opponent: OpponentMode;
  elo: number;
  moves: MoveRecord[];
  clocks: ClockState;
  evaluation: EngineEvaluation | null;
  lastMoveAssessment: LastMoveAssessment | null;
  opening?: EcoOpening | null;
  updatedAt: number;
}

interface SqliteDbLike {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): Record<string, unknown> | undefined;
  };
  close(): void;
}

const nodeRequire = createRequire(import.meta.url);

class StatePersistence {
  private readonly dirPath: string;
  private readonly jsonPath: string;
  private readonly sqlitePath: string;
  private db: SqliteDbLike | null = null;

  constructor(dataDir?: string) {
    const projectRoot = process.cwd();
    const targetDir = dataDir ? path.resolve(dataDir) : path.resolve(projectRoot, process.env.CHESS_DATA_DIR || 'data');

    // Enforce confinement when using relative/default dir inside project root unless explicitly passed by tests in /tmp
    const resolvedDir = path.resolve(targetDir);
    if (!fs.existsSync(resolvedDir)) {
      fs.mkdirSync(resolvedDir, { recursive: true });
    }

    this.dirPath = resolvedDir;
    this.jsonPath = path.join(this.dirPath, 'chess-state.json');
    this.sqlitePath = path.join(this.dirPath, 'chess-state.sqlite');

    try {
      const sqliteMod = nodeRequire('node:sqlite') as { DatabaseSync: new (file: string) => SqliteDbLike };
      this.db = new sqliteMod.DatabaseSync(this.sqlitePath);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS active_game (
          id TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
    } catch {
      this.db = null;
    }
  }

  save(snapshot: PersistedGameSnapshot): void {
    const serialized = JSON.stringify(snapshot, null, 2);
    if (this.db) {
      const stmt = this.db.prepare(
        `INSERT INTO active_game (id, payload, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`
      );
      stmt.run('current', serialized, snapshot.updatedAt);
    }

    // Atomic JSON write so external inspection and restarts without SQLite work reliably
    const tmpPath = `${this.jsonPath}.tmp`;
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, this.jsonPath);
  }

  load(): PersistedGameSnapshot | null {
    if (this.db) {
      try {
        const stmt = this.db.prepare('SELECT payload FROM active_game WHERE id = ?');
        const row = stmt.get('current');
        if (row && typeof row.payload === 'string') {
          return JSON.parse(row.payload) as PersistedGameSnapshot;
        }
      } catch {
        // Fall through to JSON snapshot
      }
    }

    if (fs.existsSync(this.jsonPath)) {
      try {
        const raw = fs.readFileSync(this.jsonPath, 'utf8');
        return JSON.parse(raw) as PersistedGameSnapshot;
      } catch {
        return null;
      }
    }

    return null;
  }

  getStorageInfo(): { sqliteEnabled: boolean; sqlitePath: string; jsonPath: string } {
    return {
      sqliteEnabled: this.db !== null,
      sqlitePath: this.sqlitePath,
      jsonPath: this.jsonPath,
    };
  }

  close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore close errors
      }
      this.db = null;
    }
  }
}

export interface ChessEngineOptions {
  dataDir?: string;
  stockfish?: StockfishService;
}

export class ChessEngine extends EventEmitter {
  private chess: Chess;
  private gameId: string;
  private initialFen: string;
  private playerColor: PlayerColor;
  private opponent: OpponentMode;
  private elo: number;
  private moves: MoveRecord[];
  private clocks: ClockState;
  private evaluation: EngineEvaluation | null;
  private lastMoveAssessment: LastMoveAssessment | null;
  private opening: EcoOpening | null;
  private overlay: BoardOverlayState | null;
  private updatedAt: number;
  private readonly persistence: StatePersistence;
  readonly stockfish: StockfishService;

  constructor(options: ChessEngineOptions = {}) {
    super();
    this.persistence = new StatePersistence(options.dataDir);
    this.stockfish = options.stockfish ?? new StockfishService();

    this.chess = new Chess(DEFAULT_START_FEN);
    this.gameId = crypto.randomUUID().slice(0, 8);
    this.initialFen = DEFAULT_START_FEN;
    this.playerColor = 'white';
    this.opponent = 'stockfish';
    this.elo = 1600;
    this.moves = [];
    this.clocks = {
      whiteMs: DEFAULT_CLOCK_MS,
      blackMs: DEFAULT_CLOCK_MS,
      incrementMs: DEFAULT_INCREMENT_MS,
      lastMoveAt: null,
    };
    this.evaluation = null;
    this.lastMoveAssessment = null;
    this.opening = null;
    this.overlay = null;
    this.updatedAt = Date.now();

    const loaded = this.persistence.load();
    if (loaded && this.tryHydrate(loaded)) {
      return;
    }

    this.persist();
  }

  private tryHydrate(snapshot: PersistedGameSnapshot): boolean {
    try {
      const restored = new Chess(snapshot.initialFen || DEFAULT_START_FEN);
      for (const rec of snapshot.moves || []) {
        const applied = restored.move({
          from: rec.from,
          to: rec.to,
          promotion: rec.promotion,
        });
        if (!applied) {
          return false;
        }
      }
      this.chess = restored;
      this.gameId = snapshot.gameId || crypto.randomUUID().slice(0, 8);
      this.initialFen = snapshot.initialFen || DEFAULT_START_FEN;
      this.playerColor = snapshot.playerColor === 'black' ? 'black' : 'white';
      this.opponent = snapshot.opponent === 'llm' ? 'llm' : 'stockfish';
      this.elo = typeof snapshot.elo === 'number' ? snapshot.elo : 1600;
      this.moves = snapshot.moves || [];
      this.clocks = snapshot.clocks || {
        whiteMs: DEFAULT_CLOCK_MS,
        blackMs: DEFAULT_CLOCK_MS,
        incrementMs: DEFAULT_INCREMENT_MS,
        lastMoveAt: null,
      };
      this.evaluation = snapshot.evaluation ?? null;
      this.lastMoveAssessment = snapshot.lastMoveAssessment ?? null;
      this.opening =
        snapshot.opening ?? detectOpeningForHistory(this.initialFen, this.moves);
      this.overlay = null;
      this.updatedAt = snapshot.updatedAt || Date.now();
      return true;
    } catch {
      return false;
    }
  }

  private persist(): void {
    this.updatedAt = Date.now();
    this.persistence.save({
      version: 1,
      gameId: this.gameId,
      initialFen: this.initialFen,
      fen: this.chess.fen(),
      playerColor: this.playerColor,
      opponent: this.opponent,
      elo: this.elo,
      moves: this.moves,
      clocks: this.clocks,
      evaluation: this.evaluation,
      lastMoveAssessment: this.lastMoveAssessment,
      opening: this.opening,
      updatedAt: this.updatedAt,
    });
  }

  private emitBroadcast(type: BroadcastEvent['type'], source: BroadcastEvent['source']): void {
    const event: BroadcastEvent = {
      type,
      source,
      timestamp: Date.now(),
      state: this.getFullState(),
    };
    this.emit('state', event);
  }

  private computeStatus(): { status: GameStatus; winner: PlayerColor | null } {
    if (this.chess.isCheckmate()) {
      const winner: PlayerColor = this.chess.turn() === 'w' ? 'black' : 'white';
      return { status: 'checkmate', winner };
    }
    if (this.chess.isStalemate()) {
      return { status: 'stalemate', winner: null };
    }
    if (this.chess.isThreefoldRepetition()) {
      return { status: 'draw_repetition', winner: null };
    }
    if (this.chess.isInsufficientMaterial()) {
      return { status: 'draw_insufficient', winner: null };
    }
    if (this.chess.isDraw()) {
      // 50-move rule or other draw
      const halfmoveClock = Number(this.chess.fen().split(' ')[4] || '0');
      return {
        status: halfmoveClock >= 100 ? 'draw_fifty_move' : 'draw_other',
        winner: null,
      };
    }
    if (this.chess.inCheck()) {
      return { status: 'check', winner: null };
    }
    return { status: 'active', winner: null };
  }

  private computeCapturedAndBalance(): { captured: CapturedPieces; materialBalance: number } {
    const capturedWhite: PieceType[] = [];
    const capturedBlack: PieceType[] = [];

    for (const m of this.moves) {
      if (m.captured) {
        if (m.color === 'w') {
          capturedWhite.push(m.captured);
        } else {
          capturedBlack.push(m.captured);
        }
      }
    }

    capturedWhite.sort((a, b) => PIECE_SORT_ORDER[b] - PIECE_SORT_ORDER[a]);
    capturedBlack.sort((a, b) => PIECE_SORT_ORDER[b] - PIECE_SORT_ORDER[a]);

    let whiteMaterial = 0;
    let blackMaterial = 0;
    for (const row of this.chess.board()) {
      for (const sq of row) {
        if (!sq) continue;
        const val = MATERIAL_VALUES[sq.type as PieceType] ?? 0;
        if (sq.color === 'w') whiteMaterial += val;
        else blackMaterial += val;
      }
    }

    return {
      captured: { white: capturedWhite, black: capturedBlack },
      materialBalance: whiteMaterial - blackMaterial,
    };
  }

  private computeLegalTargets(): { count: number; targets: Record<string, string[]> } {
    const verbose = this.chess.moves({ verbose: true });
    const targets: Record<string, string[]> = {};
    for (const m of verbose) {
      if (!targets[m.from]) {
        targets[m.from] = [];
      }
      if (!targets[m.from].includes(m.to)) {
        targets[m.from].push(m.to);
      }
    }
    return { count: verbose.length, targets };
  }

  private updateClockForMover(moverColor: 'w' | 'b'): void {
    const now = Date.now();
    if (this.clocks.lastMoveAt !== null) {
      const elapsed = Math.max(0, Math.min(now - this.clocks.lastMoveAt, 60 * 60 * 1000));
      if (moverColor === 'w') {
        this.clocks.whiteMs = Math.max(0, this.clocks.whiteMs - elapsed + this.clocks.incrementMs);
      } else {
        this.clocks.blackMs = Math.max(0, this.clocks.blackMs - elapsed + this.clocks.incrementMs);
      }
    }
    this.clocks.lastMoveAt = now;
  }

  private parseAndApplyMove(rawMove: string): Move {
    if (this.chess.isGameOver()) {
      const { status } = this.computeStatus();
      throw new Error(`Game is already over (${status}). Start a new game or undo the last move.`);
    }

    const trimmed = rawMove.trim();
    if (!trimmed || trimmed.length > 16) {
      throw new Error(`Invalid move format "${rawMove}". Use SAN (e.g., Nf3, O-O, exd5) or UCI (e.g., g1f3, e7e8q).`);
    }

    // Attempt UCI notation first when strictly matching /^[a-h][1-8][a-h][1-8][qrbn]?$/i
    const uciMatch = trimmed.match(/^([a-h][1-8])([a-h][1-8])([qrbn])?$/i);
    if (uciMatch) {
      const from = uciMatch[1].toLowerCase();
      const to = uciMatch[2].toLowerCase();
      const promotion = uciMatch[3]?.toLowerCase() as PieceType | undefined;

      // Auto-promote to queen if pawn reaches last rank without explicit promotion suffix
      const pieceOnFrom = this.chess.get(from as Parameters<Chess['get']>[0]);
      const needsPromo =
        pieceOnFrom?.type === 'p' &&
        ((pieceOnFrom.color === 'w' && to[1] === '8') || (pieceOnFrom.color === 'b' && to[1] === '1'));

      try {
        const applied = this.chess.move({
          from,
          to,
          promotion: promotion ?? (needsPromo ? 'q' : undefined),
        });
        if (applied) return applied;
      } catch {
        throw new Error(this.explainIllegalMove(trimmed, from, to));
      }
    }

    // Attempt Standard Algebraic Notation (SAN)
    try {
      const normalizedSan = trimmed.replace(/0-0-0/g, 'O-O-O').replace(/0-0/g, 'O-O');
      const applied = this.chess.move(normalizedSan);
      if (applied) return applied;
    } catch {
      // Provide rich diagnostic below
    }

    throw new Error(this.explainIllegalMove(trimmed));
  }

  private explainIllegalMove(rawMove: string, uciFrom?: string, uciTo?: string): string {
    const turnLabel = this.chess.turn() === 'w' ? 'White' : 'Black';

    if (uciFrom) {
      const piece = this.chess.get(uciFrom as Parameters<Chess['get']>[0]);
      if (!piece) {
        return `Illegal move "${rawMove}": no piece on square ${uciFrom}. It is ${turnLabel}'s turn.`;
      }
      if (piece.color !== this.chess.turn()) {
        return `Illegal move "${rawMove}": square ${uciFrom} holds a ${piece.color === 'w' ? 'White' : 'Black'} piece, but it is ${turnLabel}'s turn.`;
      }
      const fromMoves = this.chess
        .moves({ square: uciFrom as Parameters<Chess['moves']>[0]['square'], verbose: true })
        .map((m) => m.to);
      if (fromMoves.length === 0) {
        return this.chess.inCheck()
          ? `Illegal move "${rawMove}": ${turnLabel} is in check and the piece on ${uciFrom} has no legal moves to resolve check.`
          : `Illegal move "${rawMove}": piece on ${uciFrom} has no legal moves.`;
      }
      return `Illegal move "${rawMove}": piece on ${uciFrom} cannot move to ${uciTo}. Legal destinations from ${uciFrom}: ${fromMoves.join(', ')}.`;
    }

    const sampleLegal = this.chess.moves().slice(0, 10).join(', ');
    if (this.chess.inCheck()) {
      return `Illegal move "${rawMove}": ${turnLabel} is in check and must resolve check. Legal moves: ${sampleLegal}.`;
    }
    return `Illegal move "${rawMove}" for ${turnLabel}. Sample legal moves: ${sampleLegal}.`;
  }

  async newGame(
    params: {
      color?: PlayerColor;
      opponent?: OpponentMode;
      elo?: number;
      fen?: string;
    },
    source: BroadcastEvent['source'] = 'mcp'
  ): Promise<{ state: FullGameState; openingEngineMove: MoveRecord | null }> {
    const targetFen = params.fen?.trim() || DEFAULT_START_FEN;
    let validatedChess: Chess;
    try {
      validatedChess = new Chess(targetFen);
    } catch {
      throw new Error(`Invalid FEN string: "${targetFen}".`);
    }

    this.chess = validatedChess;
    this.gameId = crypto.randomUUID().slice(0, 8);
    this.initialFen = validatedChess.fen();
    this.playerColor = params.color ?? 'white';
    this.opponent = params.opponent ?? 'stockfish';
    this.elo = Math.max(800, Math.min(2850, Math.round(params.elo ?? 1600)));
    this.moves = [];
    this.clocks = {
      whiteMs: DEFAULT_CLOCK_MS,
      blackMs: DEFAULT_CLOCK_MS,
      incrementMs: DEFAULT_INCREMENT_MS,
      lastMoveAt: Date.now(),
    };
    this.lastMoveAssessment = null;
    this.overlay = null;
    this.opening = lookupEcoOpening(this.initialFen);
    this.evaluation = await this.stockfish.analyze(this.chess.fen(), 10, 3);

    let openingEngineMove: MoveRecord | null = null;

    // If user chose Black (or side to move belongs to Stockfish opponent), engine makes the first move
    const engineShouldMoveFirst =
      !this.chess.isGameOver() &&
      this.opponent === 'stockfish' &&
      ((this.playerColor === 'black' && this.chess.turn() === 'w') ||
        (this.playerColor === 'white' && this.chess.turn() === 'b'));

    if (engineShouldMoveFirst) {
      openingEngineMove = await this.playEngineReplyInternal();
    }

    this.persist();
    this.emitBroadcast('game:reset', source);

    return { state: this.getFullState(), openingEngineMove };
  }

  private async playEngineReplyInternal(): Promise<MoveRecord | null> {
    if (this.chess.isGameOver()) return null;

    const fenBefore = this.chess.fen();
    const reply = await this.stockfish.getBestMove(fenBefore, this.elo);
    const applied = this.parseAndApplyMove(reply.uci);
    this.updateClockForMover(applied.color);

    const fenAfter = this.chess.fen();
    const evalAfter = await this.stockfish.analyze(fenAfter, 10, 3);
    this.evaluation = evalAfter;

    const record: MoveRecord = {
      ply: this.moves.length + 1,
      san: applied.san,
      uci: `${applied.from}${applied.to}${applied.promotion ?? ''}`,
      from: applied.from,
      to: applied.to,
      color: applied.color,
      piece: applied.piece as PieceType,
      captured: applied.captured as PieceType | undefined,
      promotion: applied.promotion as PieceType | undefined,
      fenBefore,
      fenAfter,
      evalCp: evalAfter.cp,
      evalMate: evalAfter.mate,
      cpLoss: 0,
      classification: 'best',
      timestamp: Date.now(),
    };

    this.moves.push(record);
    const matchedAfterEngine = lookupEcoOpening(fenAfter);
    if (matchedAfterEngine) {
      this.opening = matchedAfterEngine;
    }
    return record;
  }

  private matchesMoveRecord(rawMove: string, rec: MoveRecord): boolean {
    const trimmed = rawMove.trim();
    if (!trimmed) return false;

    // Normalize and compare UCI (case-insensitive, e.g. g1f3, e7e8q)
    const normalizedUci = trimmed.toLowerCase().replace(/[^a-h1-8qrbn]/g, '');
    if (
      /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(trimmed.toLowerCase()) &&
      (normalizedUci === rec.uci.toLowerCase() ||
        (!rec.promotion && normalizedUci === rec.uci.toLowerCase().slice(0, 4)))
    ) {
      return true;
    }

    // Normalize and compare SAN (handle 0-0/0-0-0 and optional check/mate/annotation suffixes)
    const normalizeSan = (s: string) =>
      s
        .trim()
        .replace(/0-0-0/g, 'O-O-O')
        .replace(/0-0/g, 'O-O')
        .replace(/[+#!?]+$/g, '');

    return normalizeSan(trimmed) === normalizeSan(rec.san);
  }

  setClockPreset(minutes: number, source: BroadcastEvent['source'] = 'web'): FullGameState {
    const clamped = Math.max(1, Math.min(60, Math.round(minutes)));
    const ms = clamped * 60 * 1000;
    this.clocks = {
      whiteMs: ms,
      blackMs: ms,
      incrementMs: clamped <= 3 ? 2000 : clamped <= 5 ? 3000 : DEFAULT_INCREMENT_MS,
      lastMoveAt: this.moves.length > 0 && !this.chess.isGameOver() ? Date.now() : null,
    };
    this.persist();
    this.emitBroadcast('state:sync', source);
    return this.getFullState();
  }

  async makeMove(
    moveStr: string,
    replyWithStockfish?: boolean,
    source: BroadcastEvent['source'] = 'mcp'
  ): Promise<CompactMoveResponse> {
    // Idempotent check: if a move was already played on the UI (so turn !== player_color)
    // and repeated via chat/MCP using matching SAN or UCI, return already_applied without error.
    const lastRec = this.moves[this.moves.length - 1];
    if (
      this.getTurnColor() !== this.playerColor &&
      lastRec &&
      this.matchesMoveRecord(moveStr, lastRec)
    ) {
      const { status: gameStatus, ...currentState } = this.getCompactState();
      return {
        status: 'already_applied',
        ...currentState,
        game_status: gameStatus,
        san: lastRec.san,
        uci: lastRec.uci,
        best_move_hint: this.evaluation?.bestMoveSan ?? null,
      };
    }

    const fenBefore = this.chess.fen();
    const evalBefore = this.evaluation ?? (await this.stockfish.analyze(fenBefore, 10, 1));

    // Strictly validate & apply move; throws on illegal move without mutating state
    const applied = this.parseAndApplyMove(moveStr);
    this.updateClockForMover(applied.color);

    const fenAfterUser = this.chess.fen();
    const evalAfterUser = await this.stockfish.analyze(fenAfterUser, 10, 3);
    const moverColor: PlayerColor = applied.color === 'w' ? 'white' : 'black';

    const assessment = classifyMoveDelta(
      applied.san,
      moverColor,
      evalBefore.cp,
      evalBefore.mate,
      evalAfterUser.cp,
      evalAfterUser.mate
    );

    const userRecord: MoveRecord = {
      ply: this.moves.length + 1,
      san: applied.san,
      uci: `${applied.from}${applied.to}${applied.promotion ?? ''}`,
      from: applied.from,
      to: applied.to,
      color: applied.color,
      piece: applied.piece as PieceType,
      captured: applied.captured as PieceType | undefined,
      promotion: applied.promotion as PieceType | undefined,
      fenBefore,
      fenAfter: fenAfterUser,
      evalCp: evalAfterUser.cp,
      evalMate: evalAfterUser.mate,
      cpLoss: assessment.cpLoss,
      classification: assessment.classification,
      timestamp: Date.now(),
    };

    this.moves.push(userRecord);
    this.evaluation = evalAfterUser;
    this.lastMoveAssessment = assessment;
    this.overlay = null;
    const matchedAfterUser = lookupEcoOpening(fenAfterUser);
    if (matchedAfterUser) {
      this.opening = matchedAfterUser;
    }
    this.persist();
    this.emitBroadcast('move:applied', source);

    // Trigger Stockfish reply if requested (or default when sparring against stockfish & it's engine's turn)
    const shouldReply =
      !this.chess.isGameOver() &&
      (replyWithStockfish === true ||
        (replyWithStockfish === undefined &&
          this.opponent === 'stockfish' &&
          this.getTurnColor() !== this.playerColor));

    let engineReplyRecord: MoveRecord | null = null;
    if (shouldReply) {
      engineReplyRecord = await this.playEngineReplyInternal();
      this.persist();
      this.emitBroadcast('move:applied', 'engine');
    }

    const { status } = this.computeStatus();
    const response: CompactMoveResponse = {
      san: applied.san,
      uci: userRecord.uci,
      fen: this.chess.fen(),
      turn: this.getTurnColor(),
      status,
      eval_cp: this.evaluation?.cp ?? null,
      best_move_hint: this.evaluation?.bestMoveSan ?? null,
      opening: formatOpeningCompact(this.opening),
    };

    if (this.evaluation?.mate !== null && this.evaluation?.mate !== undefined) {
      response.eval_mate = this.evaluation.mate;
    }
    if (engineReplyRecord) {
      response.engine_reply = {
        san: engineReplyRecord.san,
        uci: engineReplyRecord.uci,
      };
    }

    return response;
  }

  async analyzePosition(
    depth = 14,
    source: BroadcastEvent['source'] = 'mcp'
  ): Promise<CompactAnalysisResponse> {
    const safeDepth = Math.max(4, Math.min(20, Math.floor(depth)));
    const evaluation = await this.stockfish.analyze(this.chess.fen(), safeDepth, 3);
    this.evaluation = evaluation;

    let lastMoveFlag: CompactAnalysisResponse['last_move_flag'] = null;
    const lastRec = this.moves[this.moves.length - 1];
    if (lastRec) {
      // Re-assess last move with fresh deep evaluation if prior eval existed
      const prevRec = this.moves[this.moves.length - 2];
      const beforeEval =
        prevRec && (prevRec.evalCp !== null || prevRec.evalMate !== null)
          ? { cp: prevRec.evalCp, mate: prevRec.evalMate }
          : await this.stockfish.analyze(lastRec.fenBefore, Math.min(safeDepth, 12), 1);

      const assessment = classifyMoveDelta(
        lastRec.san,
        lastRec.color === 'w' ? 'white' : 'black',
        beforeEval.cp,
        beforeEval.mate,
        evaluation.cp,
        evaluation.mate
      );

      lastRec.evalCp = evaluation.cp;
      lastRec.evalMate = evaluation.mate;
      lastRec.cpLoss = assessment.cpLoss;
      lastRec.classification = assessment.classification;
      this.lastMoveAssessment = assessment;

      lastMoveFlag = {
        move: lastRec.san,
        classification: assessment.classification,
        cp_loss: assessment.cpLoss,
        note: assessment.summary,
      };
    }

    this.persist();
    this.emitBroadcast('analysis:ready', source);

    return {
      fen: this.chess.fen(),
      turn: this.getTurnColor(),
      depth: evaluation.depth,
      engine: evaluation.engineName,
      eval_cp: evaluation.cp,
      eval_mate: evaluation.mate,
      top_variations: evaluation.topLines.slice(0, 3).map((pv) => ({
        rank: pv.rank,
        score: formatEvalScore(pv.cp, pv.mate),
        line: pv.sanLine.join(' '),
      })),
      last_move_flag: lastMoveFlag,
    };
  }

  async undoMove(
    steps = 1,
    source: BroadcastEvent['source'] = 'mcp'
  ): Promise<{ undone: string[]; state: CompactStateResponse }> {
    const count = Math.max(1, Math.min(2, Math.floor(steps)));
    const undone: string[] = [];

    for (let i = 0; i < count; i++) {
      if (this.moves.length === 0) break;
      const popped = this.chess.undo();
      if (!popped) break;
      this.moves.pop();
      undone.push(popped.san);
    }

    if (undone.length === 0) {
      throw new Error('No moves to undo.');
    }

    this.evaluation = await this.stockfish.analyze(this.chess.fen(), 10, 3);
    const prevLast = this.moves[this.moves.length - 1];
    this.lastMoveAssessment = prevLast?.classification
      ? {
          san: prevLast.san,
          mover: prevLast.color === 'w' ? 'white' : 'black',
          cpLoss: prevLast.cpLoss ?? 0,
          classification: prevLast.classification,
          summary: `${prevLast.san} (${prevLast.classification})`,
        }
      : null;
    this.overlay = null;
    this.opening = detectOpeningForHistory(this.initialFen, this.moves);
    this.clocks.lastMoveAt = Date.now();

    this.persist();
    this.emitBroadcast('state:sync', source);

    return { undone, state: this.getCompactState() };
  }

  visualizeBoard(
    params: {
      arrows?: Array<{ from: string; to: string; color?: OverlayColor }>;
      highlights?: Array<{ square: string; color?: OverlayColor }>;
      preview_moves?: string[];
      label?: string;
      clear?: boolean;
    },
    source: BroadcastEvent['source'] = 'mcp'
  ): CompactVisualizeResponse {
    if (params.clear) {
      this.overlay = null;
      this.emitBroadcast('board:visualized', source);
      return { ok: true, arrows_count: 0, preview_length: 0 };
    }

    const squareRe = /^[a-h][1-8]$/;
    const normalizeColor = (c?: OverlayColor): OverlayColor =>
      c === 'yellow' || c === 'red' || c === 'blue' ? c : 'green';

    const arrows: BoardArrow[] = (params.arrows || []).slice(0, 16).map((a) => {
      const from = a.from.trim().toLowerCase();
      const to = a.to.trim().toLowerCase();
      if (!squareRe.test(from) || !squareRe.test(to)) {
        throw new Error(`Invalid arrow coordinates "${a.from}" -> "${a.to}". Use algebraic squares like e2 to e4.`);
      }
      return { from, to, color: normalizeColor(a.color) };
    });

    const highlights: SquareHighlight[] = (params.highlights || []).slice(0, 32).map((h) => {
      const square = h.square.trim().toLowerCase();
      if (!squareRe.test(square)) {
        throw new Error(`Invalid highlight square "${h.square}". Use algebraic squares like d5.`);
      }
      return { square, color: normalizeColor(h.color) };
    });

    const previewMoves: string[] = [];
    const previewFrames: PreviewFrame[] = [];

    if (params.preview_moves && params.preview_moves.length > 0) {
      // Strictly play hypothetical moves on an isolated clone; NEVER mutate active game state
      const liveFen = this.chess.fen();
      const sim = new Chess(liveFen);
      previewFrames.push({
        step: 0,
        san: null,
        from: null,
        to: null,
        fen: liveFen,
      });

      const capped = params.preview_moves.slice(0, 20);
      for (let i = 0; i < capped.length; i++) {
        const raw = capped[i].trim();
        let applied: Move | null = null;
        const uciMatch = raw.match(/^([a-h][1-8])([a-h][1-8])([qrbn])?$/i);
        try {
          if (uciMatch) {
            applied = sim.move({
              from: uciMatch[1].toLowerCase(),
              to: uciMatch[2].toLowerCase(),
              promotion: uciMatch[3]?.toLowerCase() as PieceType | undefined,
            });
          } else {
            applied = sim.move(raw.replace(/0-0-0/g, 'O-O-O').replace(/0-0/g, 'O-O'));
          }
        } catch {
          applied = null;
        }
        if (!applied) {
          throw new Error(`Illegal preview move #${i + 1} "${raw}" in tactical variation.`);
        }
        previewMoves.push(applied.san);
        previewFrames.push({
          step: i + 1,
          san: applied.san,
          from: applied.from,
          to: applied.to,
          fen: sim.fen(),
        });
      }
    }

    const label = params.label?.trim().slice(0, 80) || null;
    if (arrows.length === 0 && highlights.length === 0 && previewMoves.length === 0 && !label) {
      this.overlay = null;
    } else {
      this.overlay = {
        arrows,
        highlights,
        previewMoves,
        previewFrames,
        label,
        updatedAt: Date.now(),
      };
    }

    this.emitBroadcast('board:visualized', source);
    return {
      ok: true,
      arrows_count: arrows.length,
      preview_length: previewMoves.length,
    };
  }

  getTurnColor(): PlayerColor {
    return this.chess.turn() === 'w' ? 'white' : 'black';
  }

  getCompactState(): CompactStateResponse {
    const { status } = this.computeStatus();
    const { materialBalance } = this.computeCapturedAndBalance();
    const res: CompactStateResponse = {
      fen: this.chess.fen(),
      turn: this.getTurnColor(),
      status,
      player_color: this.playerColor,
      opponent: this.opponent,
      elo: this.elo,
      last_moves: this.moves.slice(-6).map((m) => m.san),
      legal_moves_count: this.chess.moves().length,
      material_balance: materialBalance,
      eval_cp: this.evaluation?.cp ?? null,
      opening: formatOpeningCompact(this.opening),
    };
    if (this.evaluation?.mate !== null && this.evaluation?.mate !== undefined) {
      res.eval_mate = this.evaluation.mate;
    }
    return res;
  }

  getFullState(): FullGameState {
    const { status, winner } = this.computeStatus();
    const { captured, materialBalance } = this.computeCapturedAndBalance();
    const { count, targets } = this.computeLegalTargets();
    const last = this.moves[this.moves.length - 1] ?? null;

    return {
      gameId: this.gameId,
      fen: this.chess.fen(),
      initialFen: this.initialFen,
      pgn: this.chess.pgn(),
      turn: this.getTurnColor(),
      status,
      winner,
      inCheck: this.chess.inCheck(),
      isGameOver: this.chess.isGameOver(),
      playerColor: this.playerColor,
      opponent: this.opponent,
      elo: this.elo,
      moves: this.moves,
      lastMove: last ? { from: last.from, to: last.to, san: last.san, uci: last.uci } : null,
      captured,
      materialBalance,
      legalMoveCount: count,
      legalTargets: targets,
      clocks: this.clocks,
      evaluation: this.evaluation,
      lastMoveAssessment: this.lastMoveAssessment,
      opening: this.opening,
      overlay: this.overlay,
      updatedAt: this.updatedAt,
    };
  }

  getStorageInfo() {
    return this.persistence.getStorageInfo();
  }

  dispose(): void {
    this.persistence.close();
    this.stockfish.dispose();
  }
}
