export type PlayerColor = 'white' | 'black';
export type OpponentMode = 'stockfish' | 'llm';
export type PieceType = 'p' | 'n' | 'b' | 'r' | 'q' | 'k';
export type MoveClassification = 'best' | 'good' | 'inaccuracy' | 'mistake' | 'blunder';

export type GameStatus =
  | 'active'
  | 'check'
  | 'checkmate'
  | 'stalemate'
  | 'draw_repetition'
  | 'draw_fifty_move'
  | 'draw_insufficient'
  | 'draw_other';

export interface PrincipalVariation {
  rank: number;
  cp: number | null;
  mate: number | null;
  uciLine: string[];
  sanLine: string[];
}

export interface EngineEvaluation {
  cp: number | null;
  mate: number | null;
  depth: number;
  bestMoveUci: string | null;
  bestMoveSan: string | null;
  topLines: PrincipalVariation[];
  engineName: string;
  engineMode: 'stockfish' | 'stockfish-wasm' | 'builtin';
  evaluatedAt: number;
}

export interface MoveRecord {
  ply: number;
  san: string;
  uci: string;
  from: string;
  to: string;
  color: 'w' | 'b';
  piece: PieceType;
  captured?: PieceType;
  promotion?: PieceType;
  fenBefore: string;
  fenAfter: string;
  evalCp: number | null;
  evalMate: number | null;
  cpLoss: number | null;
  classification: MoveClassification | null;
  timestamp: number;
}

export interface CapturedPieces {
  white: PieceType[]; // pieces captured by white (black pieces removed)
  black: PieceType[]; // pieces captured by black (white pieces removed)
}

export interface ClockState {
  whiteMs: number;
  blackMs: number;
  incrementMs: number;
  lastMoveAt: number | null;
}

export interface LastMoveAssessment {
  san: string;
  mover: PlayerColor;
  cpLoss: number;
  classification: MoveClassification;
  summary: string;
}

export type OverlayColor = 'green' | 'yellow' | 'red' | 'blue';

export interface BoardArrow {
  from: string;
  to: string;
  color: OverlayColor;
}

export interface SquareHighlight {
  square: string;
  color: OverlayColor;
}

export interface PreviewFrame {
  step: number;
  san: string | null;
  from: string | null;
  to: string | null;
  fen: string;
}

export interface BoardOverlayState {
  arrows: BoardArrow[];
  highlights: SquareHighlight[];
  previewMoves: string[];
  previewFrames: PreviewFrame[];
  label: string | null;
  updatedAt: number;
}

export interface EcoOpening {
  eco: string;
  name: string;
}

export interface FullGameState {
  gameId: string;
  fen: string;
  initialFen: string;
  pgn: string;
  turn: PlayerColor;
  status: GameStatus;
  winner: PlayerColor | null;
  inCheck: boolean;
  isGameOver: boolean;
  playerColor: PlayerColor;
  opponent: OpponentMode;
  elo: number;
  moves: MoveRecord[];
  lastMove: { from: string; to: string; san: string; uci: string } | null;
  captured: CapturedPieces;
  materialBalance: number; // positive = White ahead, negative = Black ahead
  legalMoveCount: number;
  legalTargets: Record<string, string[]>;
  clocks: ClockState;
  evaluation: EngineEvaluation | null;
  lastMoveAssessment: LastMoveAssessment | null;
  opening: EcoOpening | null;
  overlay: BoardOverlayState | null;
  updatedAt: number;
}

// Compact MCP payloads (zero context bloat)
export interface CompactMoveResponse {
  san: string;
  uci: string;
  fen: string;
  turn: PlayerColor;
  status: GameStatus | 'already_applied';
  game_status?: GameStatus;
  player_color?: PlayerColor;
  opponent?: OpponentMode;
  elo?: number;
  last_moves?: string[];
  legal_moves_count?: number;
  material_balance?: number;
  eval_cp: number | null;
  eval_mate?: number | null;
  best_move_hint: string | null;
  opening: string | null;
  engine_reply?: {
    san: string;
    uci: string;
  };
}

export interface CompactStateResponse {
  fen: string;
  turn: PlayerColor;
  status: GameStatus;
  player_color: PlayerColor;
  opponent: OpponentMode;
  elo: number;
  last_moves: string[];
  legal_moves_count: number;
  material_balance: number;
  eval_cp: number | null;
  eval_mate?: number | null;
  opening: string | null;
}

export interface CompactVisualizeResponse {
  ok: true;
  arrows_count: number;
  preview_length: number;
}

export interface CompactAnalysisResponse {
  fen: string;
  turn: PlayerColor;
  depth: number;
  engine: string;
  eval_cp: number | null;
  eval_mate: number | null;
  top_variations: Array<{
    rank: number;
    score: string;
    line: string;
  }>;
  last_move_flag: {
    move: string;
    classification: MoveClassification;
    cp_loss: number;
    note: string;
  } | null;
}

export interface BroadcastEvent {
  type: 'state:sync' | 'move:applied' | 'analysis:ready' | 'game:reset' | 'board:visualized';
  source: 'mcp' | 'web' | 'engine';
  timestamp: number;
  state: FullGameState;
}
