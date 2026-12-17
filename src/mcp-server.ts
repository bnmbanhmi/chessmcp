import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ChessEngine } from './engine.ts';

export const MCP_APP_RESOURCE_URI = 'ui://chess/board';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

export function loadBoardAppHtml(): string {
  const boardPath = path.resolve(process.cwd(), 'ui', 'board.html');
  return fs.readFileSync(boardPath, 'utf8');
}

export interface McpToolSpecSummary {
  name: string;
  signature: string;
  description: string;
}

export const COMPACT_TOOL_SPECS: McpToolSpecSummary[] = [
  {
    name: 'new_game',
    signature: 'new_game(color, opponent, elo?, fen?)',
    description: 'Reset board & start training game; plays first move if user is Black vs Stockfish.',
  },
  {
    name: 'make_move',
    signature: 'make_move(move, reply_with_stockfish?)',
    description: 'Validate & apply SAN/UCI move, sync live UI, optional engine reply; returns FEN/SAN/eval.',
  },
  {
    name: 'get_state',
    signature: 'get_state()',
    description: 'Get compact FEN, last 6 moves, legal move count, material balance, and eval.',
  },
  {
    name: 'analyze_position',
    signature: 'analyze_position(depth?)',
    description: 'Run Stockfish MultiPV (top 3 lines), centipawn/mate eval, and blunder/mistake flag.',
  },
  {
    name: 'undo_move',
    signature: 'undo_move(steps?)',
    description: 'Revert 1 or 2 half-moves and sync the live board.',
  },
  {
    name: 'visualize_board',
    signature: 'visualize_board(arrows?, highlights?, preview_moves?, label?, clear?)',
    description: 'Draw arrows/highlights or step through a hypothetical SAN variation without mutating game FEN.',
  },
];

export function estimateToolSchemaTokens(): number {
  const serialized = JSON.stringify(COMPACT_TOOL_SPECS);
  // Rough 4 chars/token approximation + JSON Schema property overhead
  return Math.round(serialized.length / 3.6 + 210);
}

export function createChessMcpServer(engine: ChessEngine): McpServer {
  const server = new McpServer(
    {
      name: 'knightsync-chess-mcp',
      version: '1.1.0',
    },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: { subscribe: true },
      },
    }
  );

  // SEP-1865 MCP Apps interactive chessboard resource
  server.registerResource(
    'live-chess-board',
    MCP_APP_RESOURCE_URI,
    {
      title: 'KnightSync Live Chessboard',
      description: 'Interactive chessboard UI synchronized bidirectionally via MCP Apps (SEP-1865).',
      mimeType: MCP_APP_MIME_TYPE,
    },
    async () => ({
      contents: [
        {
          uri: MCP_APP_RESOURCE_URI,
          mimeType: MCP_APP_MIME_TYPE,
          text: loadBoardAppHtml(),
        },
      ],
    })
  );

  const uiMeta = {
    ui: {
      resourceUri: MCP_APP_RESOURCE_URI,
    },
  };

  // 1. new_game
  server.registerTool(
    'new_game',
    {
      title: 'New Chess Game',
      description: 'Start a game, sync live UI, and play opening move if user is Black vs Stockfish.',
      inputSchema: {
        color: z.enum(['white', 'black']).describe('User side'),
        opponent: z.enum(['llm', 'stockfish']).describe('Opponent type'),
        elo: z.number().int().min(800).max(2850).optional().describe('Stockfish Elo (800-2850)'),
        fen: z.string().max(120).optional().describe('Optional custom start FEN'),
      },
      _meta: uiMeta,
    },
    async ({ color, opponent, elo, fen }) => {
      try {
        const { openingEngineMove } = await engine.newGame({ color, opponent, elo, fen }, 'mcp');
        const compact = engine.getCompactState();
        const payload = {
          ...compact,
          opening_engine_move: openingEngineMove
            ? { san: openingEngineMove.san, uci: openingEngineMove.uci }
            : null,
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredContent: payload as unknown as Record<string, unknown>,
          _meta: uiMeta,
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : 'Failed to start game' }],
        };
      }
    }
  );

  // 2. make_move
  server.registerTool(
    'make_move',
    {
      title: 'Make Chess Move',
      description: 'Apply a legal SAN (Nf3) or UCI (g1f3) move, sync live UI, optional engine reply.',
      inputSchema: {
        move: z.string().min(2).max(16).describe('Move in SAN or UCI'),
        reply_with_stockfish: z.boolean().optional().describe('Auto-reply with Stockfish'),
      },
      _meta: uiMeta,
    },
    async ({ move, reply_with_stockfish }) => {
      try {
        const result = await engine.makeMove(move, reply_with_stockfish, 'mcp');
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
          _meta: uiMeta,
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : 'Illegal move' }],
        };
      }
    }
  );

  // 3. get_state
  server.registerTool(
    'get_state',
    {
      title: 'Get Game State',
      description: 'Return compact FEN, last 6 moves, legal move count, and material balance.',
      inputSchema: {},
      _meta: uiMeta,
    },
    async () => {
      const compact = engine.getCompactState();
      return {
        content: [{ type: 'text', text: JSON.stringify(compact) }],
        structuredContent: compact as unknown as Record<string, unknown>,
        _meta: uiMeta,
      };
    }
  );

  // 4. analyze_position
  server.registerTool(
    'analyze_position',
    {
      title: 'Analyze Position',
      description: 'Run Stockfish for eval, top 3 PVs, and last-move inaccuracy/mistake/blunder flag.',
      inputSchema: {
        depth: z.number().int().min(4).max(20).optional().describe('Search depth (4-20, default 14)'),
      },
      _meta: uiMeta,
    },
    async ({ depth }) => {
      try {
        const analysis = await engine.analyzePosition(depth ?? 14, 'mcp');
        return {
          content: [{ type: 'text', text: JSON.stringify(analysis) }],
          structuredContent: analysis as unknown as Record<string, unknown>,
          _meta: uiMeta,
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : 'Analysis failed' }],
        };
      }
    }
  );

  // 5. undo_move
  server.registerTool(
    'undo_move',
    {
      title: 'Undo Move',
      description: 'Revert 1 or 2 half-moves and sync the live board.',
      inputSchema: {
        steps: z.number().int().min(1).max(2).optional().describe('Half-moves to revert (1 or 2)'),
      },
      _meta: uiMeta,
    },
    async ({ steps }) => {
      try {
        const result = await engine.undoMove(steps ?? 1, 'mcp');
        const payload = {
          undone: result.undone,
          ...result.state,
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredContent: payload as unknown as Record<string, unknown>,
          _meta: uiMeta,
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : 'Cannot undo move' }],
        };
      }
    }
  );

  // 6. visualize_board (Gemini-safe OpenAPI schema: no regex pattern, no $ref, no maxItems)
  server.registerTool(
    'visualize_board',
    {
      title: 'Visualize Tactical Overlay',
      description: 'Draw arrows, square highlights, or a hypothetical SAN variation preview without mutating game state.',
      inputSchema: {
        arrows: z
          .array(
            z.object({
              from: z.string().describe('Origin square, e.g. g1'),
              to: z.string().describe('Target square, e.g. f3'),
              color: z.enum(['green', 'yellow', 'red', 'blue']).optional().describe('Arrow color'),
            })
          )
          .optional()
          .describe('Directional arrows'),
        highlights: z
          .array(
            z.object({
              square: z.string().describe('Square to highlight, e.g. d5'),
              color: z.enum(['green', 'yellow', 'red', 'blue']).optional().describe('Highlight color'),
            })
          )
          .optional()
          .describe('Target square highlights'),
        preview_moves: z
          .array(z.string())
          .optional()
          .describe('Hypothetical SAN line to step through'),
        label: z.string().optional().describe('Short overlay caption'),
        clear: z.boolean().optional().describe('Clear all overlays and previews'),
      },
      _meta: uiMeta,
    },
    async ({ arrows, highlights, preview_moves, label, clear }) => {
      try {
        const result = engine.visualizeBoard(
          { arrows, highlights, preview_moves, label, clear },
          'mcp'
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
          _meta: uiMeta,
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : 'Visualization failed' }],
        };
      }
    }
  );

  return server;
}
