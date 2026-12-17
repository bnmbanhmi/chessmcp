import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response } from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ChessEngine, type ChessEngineOptions } from './src/engine.ts';
import {
  COMPACT_TOOL_SPECS,
  MCP_APP_MIME_TYPE,
  MCP_APP_RESOURCE_URI,
  createChessMcpServer,
  estimateToolSchemaTokens,
  loadBoardAppHtml,
} from './src/mcp-server.ts';
import type { BroadcastEvent } from './src/types.ts';

const NewGameSchema = z.object({
  color: z.enum(['white', 'black']).default('white'),
  opponent: z.enum(['llm', 'stockfish']).default('stockfish'),
  elo: z.number().int().min(800).max(2850).optional(),
  fen: z.string().max(120).optional(),
});

const MoveSchema = z.object({
  move: z.string().min(2).max(16),
  reply_with_stockfish: z.boolean().optional(),
});

const AnalyzeSchema = z.object({
  depth: z.number().int().min(4).max(20).optional(),
});

const UndoSchema = z.object({
  steps: z.number().int().min(1).max(2).optional(),
});

const OverlayColorSchema = z.enum(['green', 'yellow', 'red', 'blue']);
const VisualizeSchema = z.object({
  arrows: z
    .array(
      z.object({
        from: z.string().regex(/^[a-h][1-8]$/i),
        to: z.string().regex(/^[a-h][1-8]$/i),
        color: OverlayColorSchema.optional(),
      })
    )
    .max(16)
    .optional(),
  highlights: z
    .array(
      z.object({
        square: z.string().regex(/^[a-h][1-8]$/i),
        color: OverlayColorSchema.optional(),
      })
    )
    .max(32)
    .optional(),
  preview_moves: z.array(z.string().min(2).max(16)).max(20).optional(),
  label: z.string().max(80).optional(),
  clear: z.boolean().optional(),
});

export interface CreateServerOptions {
  engineOptions?: ChessEngineOptions;
  disableVite?: boolean;
  port?: number;
}

export interface RunningChessServer {
  app: express.Express;
  httpServer: http.Server;
  wss: WebSocketServer;
  engine: ChessEngine;
  close: () => Promise<void>;
}

export async function createChessAppServer(options: CreateServerOptions = {}): Promise<RunningChessServer> {
  const engine = new ChessEngine(options.engineOptions);
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '64kb' }));

  // Permissive CORS for remote MCP clients (Gemini Web Custom Connections, Claude, MCP Inspector)
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID, Authorization, X-Source'
    );
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, MCP-Protocol-Version');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Cloud Run readiness / liveness probe
  app.get('/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      engine: engine.stockfish.getEngineInfo(),
      gameId: engine.getFullState().gameId,
      uptimeSec: Math.round(process.uptime()),
    });
  });

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
  const sseClients = new Set<Response>();
  const mcpSessions = new Map<
    string,
    { transport: StreamableHTTPServerTransport; server: McpServer }
  >();

  // Broadcast every authoritative engine state update to WebSocket + SSE clients
  const onEngineState = (event: BroadcastEvent) => {
    const payload = JSON.stringify(event);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
    for (const res of sseClients) {
      res.write(`event: ${event.type}\ndata: ${payload}\n\n`);
    }
  };
  engine.on('state', onEngineState);

  // WebSocket connection handling
  wss.on('connection', (ws) => {
    const initEvent: BroadcastEvent = {
      type: 'state:sync',
      source: 'engine',
      timestamp: Date.now(),
      state: engine.getFullState(),
    };
    ws.send(JSON.stringify(initEvent));

    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as { action?: string; payload?: unknown };
        if (!msg || typeof msg.action !== 'string') return;

        if (msg.action === 'ping') {
          ws.send(JSON.stringify({ type: 'pong', timestamp: Date.now() }));
          return;
        }
        if (msg.action === 'make_move') {
          const parsed = MoveSchema.parse(msg.payload);
          await engine.makeMove(parsed.move, parsed.reply_with_stockfish, 'web');
        } else if (msg.action === 'undo_move') {
          const parsed = UndoSchema.parse(msg.payload ?? {});
          await engine.undoMove(parsed.steps ?? 1, 'web');
        } else if (msg.action === 'analyze_position') {
          const parsed = AnalyzeSchema.parse(msg.payload ?? {});
          await engine.analyzePosition(parsed.depth ?? 14, 'web');
        } else if (msg.action === 'new_game') {
          const parsed = NewGameSchema.parse(msg.payload ?? {});
          await engine.newGame(parsed, 'web');
        } else if (msg.action === 'visualize_board') {
          const parsed = VisualizeSchema.parse(msg.payload ?? {});
          engine.visualizeBoard(parsed, 'web');
        }
      } catch (err) {
        ws.send(
          JSON.stringify({
            type: 'error',
            error: err instanceof Error ? err.message : 'Invalid WebSocket command',
          })
        );
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Streamable HTTP MCP Transport (/mcp) — Hybrid Stateful + Cloud Run Stateless Recovery
  // ---------------------------------------------------------------------------
  app.post('/mcp', async (req: Request, res: Response) => {
    try {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;

      if (sessionId && mcpSessions.has(sessionId)) {
        const session = mcpSessions.get(sessionId)!;
        await session.transport.handleRequest(req, res, req.body);
        return;
      }

      if (!sessionId && isInitializeRequest(req.body)) {
        const mcpServer = createChessMcpServer(engine);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (sid) => {
            mcpSessions.set(sid, { transport, server: mcpServer });
          },
        });

        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid) {
            mcpSessions.delete(sid);
          }
        };

        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, req.body);
        return;
      }

      // Cloud Run cold-start / stateless fallback: if a remote host (e.g. Gemini Web)
      // sends a tool call without a live in-memory session ID, serve it transparently.
      const statelessServer = createChessMcpServer(engine);
      const statelessTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      res.on('close', () => {
        statelessTransport.close().catch(() => {});
        statelessServer.close().catch(() => {});
      });
      await statelessServer.connect(statelessTransport);
      await statelessTransport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : 'Internal MCP error',
          },
          id: null,
        });
      }
    }
  });

  app.get('/mcp', async (req: Request, res: Response) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (!sessionId || !mcpSessions.has(sessionId)) {
      res.status(400).json({ error: 'Invalid or missing mcp-session-id header' });
      return;
    }
    const session = mcpSessions.get(sessionId)!;
    await session.transport.handleRequest(req, res);
  });

  app.delete('/mcp', async (req: Request, res: Response) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (!sessionId || !mcpSessions.has(sessionId)) {
      res.status(400).json({ error: 'Invalid or missing mcp-session-id header' });
      return;
    }
    const session = mcpSessions.get(sessionId)!;
    await session.transport.handleRequest(req, res);
    mcpSessions.delete(sessionId);
  });

  // ---------------------------------------------------------------------------
  // Standalone MCP App HTML Resource Route (/board)
  // ---------------------------------------------------------------------------
  app.get('/board', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(loadBoardAppHtml());
  });

  // ---------------------------------------------------------------------------
  // Server-Sent Events Stream (/api/events)
  // ---------------------------------------------------------------------------
  app.get('/api/events', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const initEvent: BroadcastEvent = {
      type: 'state:sync',
      source: 'engine',
      timestamp: Date.now(),
      state: engine.getFullState(),
    };
    res.write(`event: state:sync\ndata: ${JSON.stringify(initEvent)}\n\n`);
    sseClients.add(res);

    const heartbeat = setInterval(() => {
      res.write(': heartbeat\n\n');
    }, 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    });
  });

  // ---------------------------------------------------------------------------
  // REST API Routes for Standalone Web View & Diagnostics
  // ---------------------------------------------------------------------------
  app.get('/api/state', (_req: Request, res: Response) => {
    res.json({
      fullState: engine.getFullState(),
      compactState: engine.getCompactState(),
      engineInfo: engine.stockfish.getEngineInfo(),
      storageInfo: engine.getStorageInfo(),
      activeConnections: {
        websockets: wss.clients.size,
        sse: sseClients.size,
        mcpSessions: mcpSessions.size,
      },
    });
  });

  app.post('/api/new-game', async (req: Request, res: Response) => {
    const parsed = NewGameSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid new_game parameters' });
      return;
    }
    try {
      const source = req.headers['x-source'] === 'mcp' ? 'mcp' : 'web';
      const result = await engine.newGame(parsed.data, source);
      res.json({
        compactState: engine.getCompactState(),
        fullState: result.state,
        openingEngineMove: result.openingEngineMove,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to start game' });
    }
  });

  app.post('/api/move', async (req: Request, res: Response) => {
    const parsed = MoveSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid move payload' });
      return;
    }
    try {
      const source = req.headers['x-source'] === 'mcp' ? 'mcp' : 'web';
      const moveRes = await engine.makeMove(parsed.data.move, parsed.data.reply_with_stockfish, source);
      res.json({
        result: moveRes,
        fullState: engine.getFullState(),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Illegal move' });
    }
  });

  app.post('/api/analyze', async (req: Request, res: Response) => {
    const parsed = AnalyzeSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid analysis depth' });
      return;
    }
    try {
      const source = req.headers['x-source'] === 'mcp' ? 'mcp' : 'web';
      const analysis = await engine.analyzePosition(parsed.data.depth ?? 14, source);
      res.json({
        analysis,
        fullState: engine.getFullState(),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Analysis failed' });
    }
  });

  app.post('/api/undo', async (req: Request, res: Response) => {
    const parsed = UndoSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid undo steps' });
      return;
    }
    try {
      const source = req.headers['x-source'] === 'mcp' ? 'mcp' : 'web';
      const undoRes = await engine.undoMove(parsed.data.steps ?? 1, source);
      res.json({
        result: undoRes,
        fullState: engine.getFullState(),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Cannot undo move' });
    }
  });

  app.post('/api/visualize', (req: Request, res: Response) => {
    const parsed = VisualizeSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid visualization payload' });
      return;
    }
    try {
      const source = req.headers['x-source'] === 'mcp' ? 'mcp' : 'web';
      const result = engine.visualizeBoard(parsed.data, source);
      res.json({
        result,
        fullState: engine.getFullState(),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Visualization failed' });
    }
  });

  app.post('/api/clock', (req: Request, res: Response) => {
    const minutes = Number((req.body as { minutes?: unknown })?.minutes);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 60) {
      res.status(400).json({ error: 'Clock minutes must be between 1 and 60' });
      return;
    }
    const fullState = engine.setClockPreset(minutes, 'web');
    res.json({ fullState });
  });

  app.get('/api/mcp-info', (req: Request, res: Response) => {
    const protocol = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'http';
    const host = (req.headers['x-forwarded-host'] as string) || req.get('host') || 'localhost:3000';
    const baseUrl = `${protocol}://${host}`;
    const projectPath = process.cwd();

    res.json({
      resourceUri: MCP_APP_RESOURCE_URI,
      mimeType: MCP_APP_MIME_TYPE,
      estimatedSchemaTokens: estimateToolSchemaTokens(),
      tools: COMPACT_TOOL_SPECS,
      engineInfo: engine.stockfish.getEngineInfo(),
      storageInfo: engine.getStorageInfo(),
      endpoints: {
        streamableHttp: `${baseUrl}/mcp`,
        standaloneBoard: `${baseUrl}/board`,
        webSocket: `${protocol === 'https' ? 'wss' : 'ws'}://${host}/ws`,
        sse: `${baseUrl}/api/events`,
        health: `${baseUrl}/health`,
      },
      snippets: {
        geminiWebUrl: `${baseUrl}/mcp`,
        cloudRunDeploy: `./scripts/deploy-cloudrun.sh YOUR_GCP_PROJECT_ID asia-southeast1`,
        claudeDesktopStdio: JSON.stringify(
          {
            mcpServers: {
              'knightsync-chess': {
                command: 'npx',
                args: ['tsx', path.join(projectPath, 'src', 'stdio.ts')],
                env: {
                  STOCKFISH_PATH: engine.stockfish.getEngineInfo().binaryPath || '/opt/homebrew/bin/stockfish',
                },
              },
            },
          },
          null,
          2
        ),
        claudeCodeHttp: `claude mcp add --transport http knightsync-chess ${baseUrl}/mcp`,
        streamableHttpJson: JSON.stringify(
          {
            mcpServers: {
              'knightsync-chess': {
                type: 'http',
                url: `${baseUrl}/mcp`,
              },
            },
          },
          null,
          2
        ),
      },
    });
  });

  // ---------------------------------------------------------------------------
  // Frontend Serving (Vite dev middleware or built dist/)
  // ---------------------------------------------------------------------------
  if (!options.disableVite) {
    const isProd = process.env.NODE_ENV === 'production';
    if (!isProd) {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else {
      const distPath = path.resolve(process.cwd(), 'dist');
      app.use(express.static(distPath));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  const close = async () => {
    engine.off('state', onEngineState);
    for (const res of sseClients) {
      res.end();
    }
    sseClients.clear();
    for (const client of wss.clients) {
      client.close();
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    engine.dispose();
  };

  return { app, httpServer, wss, engine, close };
}

// Start server when executed directly (tsx server.ts or node server.ts)
const currentFile = fileURLToPath(import.meta.url);
const entryFile = process.argv[1] ? path.resolve(process.argv[1]) : '';

if (currentFile === entryFile) {
  const PORT = Number(process.env.PORT) || 3000;
  createChessAppServer({ port: PORT })
    .then(({ httpServer, engine, close }) => {
      httpServer.listen(PORT, '0.0.0.0', () => {
        const info = engine.stockfish.getEngineInfo();
        console.log(`[KnightSync Chess MCP] Server listening on http://localhost:${PORT}`);
        console.log(`[KnightSync Chess MCP] Streamable HTTP MCP: http://localhost:${PORT}/mcp`);
        console.log(`[KnightSync Chess MCP] Standalone Board:    http://localhost:${PORT}/board`);
        console.log(`[KnightSync Chess MCP] Engine mode: ${info.mode}${info.binaryPath ? ` (${info.binaryPath})` : ' (built-in fallback)'}`);
      });

      const handleSignal = () => {
        close().finally(() => process.exit(0));
      };
      process.on('SIGINT', handleSignal);
      process.on('SIGTERM', handleSignal);
    })
    .catch((err) => {
      console.error('[KnightSync Chess MCP] Failed to start server:', err);
      process.exit(1);
    });
}
