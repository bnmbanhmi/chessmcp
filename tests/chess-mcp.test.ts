import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { ChessEngine } from '../src/engine.ts';
import { getEcoDatabaseSize } from '../src/eco.ts';
import {
  MCP_APP_MIME_TYPE,
  MCP_APP_RESOURCE_URI,
  estimateToolSchemaTokens,
} from '../src/mcp-server.ts';
import { createChessAppServer, type RunningChessServer } from '../server.ts';
import type { BroadcastEvent } from '../src/types.ts';

const tempDirs: string[] = [];
const runningServers: RunningChessServer[] = [];

function createTempDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'knightsync-chess-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (runningServers.length > 0) {
    const srv = runningServers.pop()!;
    await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ChessEngine strict validation and rules', () => {
  it('accepts SAN and UCI moves and rejects illegal moves without mutating state', async () => {
    const dataDir = createTempDataDir();
    const engine = new ChessEngine({ dataDir });

    await engine.newGame({ color: 'white', opponent: 'llm' });
    const m1 = await engine.makeMove('e4', false);
    expect(m1.san).toBe('e4');
    expect(m1.uci).toBe('e2e4');
    expect(m1.turn).toBe('black');

    const m2 = await engine.makeMove('c7c5', false);
    expect(m2.san).toBe('c5');
    expect(m2.turn).toBe('white');

    const fenBeforeIllegal = engine.getCompactState().fen;
    await expect(engine.makeMove('Ke5', false)).rejects.toThrow(/Illegal move/i);
    await expect(engine.makeMove('e4e8', false)).rejects.toThrow(/Illegal move/i);
    expect(engine.getCompactState().fen).toBe(fenBeforeIllegal);
    expect(engine.getFullState().moves).toHaveLength(2);

    engine.dispose();
  });

  it('enforces castling, en passant, promotion, and checkmate detection', async () => {
    const dataDir = createTempDataDir();
    const engine = new ChessEngine({ dataDir });

    // Castling
    await engine.newGame({
      color: 'white',
      opponent: 'llm',
      fen: 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1',
    });
    const castle = await engine.makeMove('O-O', false);
    expect(castle.san).toBe('O-O');
    expect(castle.fen).toContain('R4RK1');

    // En passant
    await engine.newGame({
      color: 'white',
      opponent: 'llm',
      fen: 'rnbqkbnr/ppp1pppp/8/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 3',
    });
    const ep = await engine.makeMove('exd6', false);
    expect(ep.san).toBe('exd6');
    expect(engine.getFullState().captured.white).toContain('p');

    // Promotion
    await engine.newGame({
      color: 'white',
      opponent: 'llm',
      fen: '4k3/P7/8/8/8/8/8/4K3 w - - 0 1',
    });
    const promo = await engine.makeMove('a7a8q', false);
    expect(promo.san).toContain('=Q');

    // Checkmate (Fool's Mate)
    await engine.newGame({ color: 'white', opponent: 'llm' });
    await engine.makeMove('f3', false);
    await engine.makeMove('e5', false);
    await engine.makeMove('g4', false);
    const mate = await engine.makeMove('Qh4', false);
    expect(mate.status).toBe('checkmate');
    expect(engine.getFullState().winner).toBe('black');
    await expect(engine.makeMove('a3', false)).rejects.toThrow(/Game is already over/i);

    engine.dispose();
  });

  it('persists full game state across restarts via SQLite and JSON', async () => {
    const dataDir = createTempDataDir();
    const first = new ChessEngine({ dataDir });
    await first.newGame({ color: 'white', opponent: 'llm', elo: 1850 });
    await first.makeMove('d4', false);
    await first.makeMove('Nf6', false);
    await first.makeMove('c4', false);
    const expectedFen = first.getCompactState().fen;
    first.dispose();

    // Restart engine reading from same persistence directory
    const restarted = new ChessEngine({ dataDir });
    const restoredState = restarted.getFullState();
    expect(restoredState.fen).toBe(expectedFen);
    expect(restoredState.moves.map((m) => m.san)).toEqual(['d4', 'Nf6', 'c4']);
    expect(restoredState.elo).toBe(1850);
    expect(fs.existsSync(path.join(dataDir, 'chess-state.json'))).toBe(true);
    restarted.dispose();
  });

  it('plays opening move when user plays Black vs Stockfish, analyzes top 3 PVs, and supports undo', async () => {
    const dataDir = createTempDataDir();
    const engine = new ChessEngine({ dataDir });

    const started = await engine.newGame({ color: 'black', opponent: 'stockfish', elo: 1500 });
    expect(started.openingEngineMove).not.toBeNull();
    expect(started.state.turn).toBe('black');
    expect(started.state.moves).toHaveLength(1);

    const analysis = await engine.analyzePosition(8);
    expect(analysis.top_variations.length).toBeGreaterThanOrEqual(1);
    expect(analysis.top_variations.length).toBeLessThanOrEqual(3);
    expect(analysis.last_move_flag).not.toBeNull();

    const undone = await engine.undoMove(1);
    expect(undone.undone).toHaveLength(1);
    expect(engine.getFullState().moves).toHaveLength(0);

    engine.dispose();
  });

  it('detects live ECO openings, retains last matched opening out of book, and reverts accurately on undo', async () => {
    expect(getEcoDatabaseSize()).toBeGreaterThanOrEqual(3000);

    const dataDir = createTempDataDir();
    const engine = new ChessEngine({ dataDir });

    await engine.newGame({ color: 'white', opponent: 'llm' });
    expect(engine.getCompactState().opening).toBeNull();

    const m1 = await engine.makeMove('e4', false);
    expect(m1.opening).toBe('B00 King\'s Pawn Game');

    const m2 = await engine.makeMove('c5', false);
    expect(m2.opening).toBe('B20 Sicilian Defense');
    expect(engine.getCompactState().opening).toBe('B20 Sicilian Defense');
    expect(engine.getFullState().opening).toEqual({ eco: 'B20', name: 'Sicilian Defense' });

    // Deepen into a rare book line (2. Na3 = Kronberger Variation), then leave book with 2... Nh6
    const deepBook = await engine.makeMove('Na3', false);
    expect(deepBook.opening).toBe('B20 Sicilian Defense: Kronberger Variation');
    const outOfBook = await engine.makeMove('Nh6', false);
    expect(outOfBook.opening).toBe('B20 Sicilian Defense: Kronberger Variation');

    // Undo back step-by-step and verify opening reverts accurately
    await engine.undoMove(2);
    expect(engine.getCompactState().opening).toBe('B20 Sicilian Defense');
    await engine.undoMove(1);
    expect(engine.getCompactState().opening).toBe('B00 King\'s Pawn Game');
    await engine.undoMove(1);
    expect(engine.getCompactState().opening).toBeNull();

    engine.dispose();
  });

  it('visualizes arrows, highlights, and variation previews without mutating game state and auto-clears on board mutations', async () => {
    const dataDir = createTempDataDir();
    const engine = new ChessEngine({ dataDir });

    await engine.newGame({ color: 'white', opponent: 'llm' });
    await engine.makeMove('e4', false);
    await engine.makeMove('c5', false);
    const liveFen = engine.getCompactState().fen;

    const viz = engine.visualizeBoard({
      arrows: [
        { from: 'g1', to: 'f3', color: 'green' },
        { from: 'd2', to: 'd4', color: 'yellow' },
      ],
      highlights: [
        { square: 'd5', color: 'red' },
        { square: 'f3', color: 'blue' },
      ],
      preview_moves: ['Nf3', 'd6', 'd4', 'cxd4', 'Nxd4'],
      label: 'Open Sicilian Plan',
    });

    expect(viz).toEqual({ ok: true, arrows_count: 2, preview_length: 5 });
    // Live state must be completely untouched
    expect(engine.getCompactState().fen).toBe(liveFen);
    expect(engine.getFullState().moves).toHaveLength(2);

    const overlay = engine.getFullState().overlay;
    expect(overlay).not.toBeNull();
    expect(overlay?.label).toBe('Open Sicilian Plan');
    expect(overlay?.arrows).toHaveLength(2);
    expect(overlay?.highlights).toHaveLength(2);
    expect(overlay?.previewMoves).toEqual(['Nf3', 'd6', 'd4', 'cxd4', 'Nxd4']);
    // Frame 0 is live starting position, frames 1..5 are the hypothetical moves
    expect(overlay?.previewFrames).toHaveLength(6);
    expect(overlay?.previewFrames[0].fen).toBe(liveFen);
    expect(overlay?.previewFrames[5].san).toBe('Nxd4');

    // Illegal preview move throws without altering live game state
    expect(() =>
      engine.visualizeBoard({ preview_moves: ['Nf3', 'Ke5'] })
    ).toThrow(/Illegal preview move/i);
    expect(engine.getCompactState().fen).toBe(liveFen);

    // Explicit clear resets overlay
    const cleared = engine.visualizeBoard({ clear: true });
    expect(cleared).toEqual({ ok: true, arrows_count: 0, preview_length: 0 });
    expect(engine.getFullState().overlay).toBeNull();

    // Auto-clear on makeMove
    engine.visualizeBoard({ arrows: [{ from: 'g1', to: 'f3', color: 'green' }] });
    expect(engine.getFullState().overlay).not.toBeNull();
    await engine.makeMove('Nf3', false);
    expect(engine.getFullState().overlay).toBeNull();

    // Auto-clear on undoMove
    engine.visualizeBoard({ highlights: [{ square: 'e5', color: 'yellow' }] });
    expect(engine.getFullState().overlay).not.toBeNull();
    await engine.undoMove(1);
    expect(engine.getFullState().overlay).toBeNull();

    // Auto-clear on newGame
    engine.visualizeBoard({ arrows: [{ from: 'e2', to: 'e4', color: 'blue' }] });
    expect(engine.getFullState().overlay).not.toBeNull();
    await engine.newGame({ color: 'white', opponent: 'llm' });
    expect(engine.getFullState().overlay).toBeNull();

    engine.dispose();
  });

  it('handles repeated SAN or UCI moves idempotently when turn !== player_color', async () => {
    const dataDir = createTempDataDir();
    const engine = new ChessEngine({ dataDir });

    await engine.newGame({ color: 'white', opponent: 'llm' });
    const first = await engine.makeMove('Nf3', false);
    expect(first.san).toBe('Nf3');
    expect(first.uci).toBe('g1f3');
    expect(first.turn).toBe('black');
    const fenAfterNf3 = first.fen;

    // Repeating same move in SAN returns status: "already_applied" with currentState instead of throwing
    const repeatSan = await engine.makeMove('Nf3', false);
    expect(repeatSan.status).toBe('already_applied');
    expect(repeatSan.fen).toBe(fenAfterNf3);
    expect(repeatSan.turn).toBe('black');
    expect(repeatSan.player_color).toBe('white');
    expect(repeatSan.last_moves).toEqual(['Nf3']);
    expect(engine.getFullState().moves).toHaveLength(1);

    // Repeating same move in UCI (including mixed case) also returns status: "already_applied"
    const repeatUci = await engine.makeMove('G1F3', false);
    expect(repeatUci.status).toBe('already_applied');
    expect(repeatUci.fen).toBe(fenAfterNf3);
    expect(engine.getFullState().moves).toHaveLength(1);

    // Different illegal move still throws cleanly
    await expect(engine.makeMove('e4', false)).rejects.toThrow(/Illegal move/i);

    engine.dispose();
  });
});

describe('Streamable HTTP MCP server, SEP-1865 resource, and live WebSocket sync', () => {
  it('serves compact MCP tools, ui://chess/board resource, and broadcasts MCP moves and visual overlays to WebSocket clients', async () => {
    const dataDir = createTempDataDir();
    const running = await createChessAppServer({
      engineOptions: { dataDir },
      disableVite: true,
    });
    runningServers.push(running);

    await new Promise<void>((resolve) => running.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const { port } = running.httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Verify tool schema stays within compact token budget (~400-600 tokens)
    const tokenBudget = estimateToolSchemaTokens();
    expect(tokenBudget).toBeGreaterThanOrEqual(300);
    expect(tokenBudget).toBeLessThanOrEqual(650);

    // Connect a live WebSocket client to listen for real-time broadcasts
    const wsEvents: BroadcastEvent[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', (data) => {
      wsEvents.push(JSON.parse(data.toString()) as BroadcastEvent);
    });

    // Helper to parse Streamable HTTP MCP response (handles both application/json and text/event-stream)
    async function sendMcpJsonRpc(body: Record<string, unknown>, sessionId?: string) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      };
      if (sessionId) headers['mcp-session-id'] = sessionId;

      const resp = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      expect(resp.ok).toBe(true);
      const nextSessionId = resp.headers.get('mcp-session-id') || sessionId;
      const contentType = resp.headers.get('content-type') || '';
      const text = await resp.text();

      let parsed: Record<string, unknown> = {};
      if (contentType.includes('text/event-stream')) {
        const dataLines = text
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
          .filter(Boolean);
        if (dataLines.length > 0) {
          parsed = JSON.parse(dataLines[dataLines.length - 1]);
        }
      } else if (text.trim()) {
        parsed = JSON.parse(text);
      }

      return { sessionId: nextSessionId, data: parsed };
    }

    // 1. Initialize Streamable HTTP MCP session
    const init = await sendMcpJsonRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'vitest-client', version: '1.0.0' },
      },
    });
    expect(init.sessionId).toBeTruthy();

    // 2. Verify tools/list advertises all 6 tools with Gemini-safe JSON Schema (no pattern/$ref/maxItems)
    const listResp = await sendMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 19,
        method: 'tools/list',
        params: {},
      },
      init.sessionId
    );
    const listedTools = ((listResp.data.result as { tools?: Array<{ name: string; inputSchema?: Record<string, unknown> }> })?.tools || []);
    expect(listedTools.map((t) => t.name)).toEqual([
      'new_game',
      'make_move',
      'get_state',
      'analyze_position',
      'undo_move',
      'visualize_board',
    ]);
    const vizSchemaText = JSON.stringify(listedTools.find((t) => t.name === 'visualize_board')?.inputSchema || {});
    expect(vizSchemaText).not.toContain('"pattern"');
    expect(vizSchemaText).not.toContain('"$ref"');
    expect(vizSchemaText).not.toContain('"maxItems"');

    // 3. Read SEP-1865 MCP Apps resource ui://chess/board
    const resRead = await sendMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'resources/read',
        params: { uri: MCP_APP_RESOURCE_URI },
      },
      init.sessionId
    );
    const contents = ((resRead.data.result as { contents?: Array<{ mimeType: string; text: string }> })?.contents || []);
    expect(contents).toHaveLength(1);
    expect(contents[0].mimeType).toBe(MCP_APP_MIME_TYPE);
    expect(contents[0].text).toContain('ui/notifications/tool-result');
    expect(contents[0].text).toContain('Exit Preview');
    expect(contents[0].text).toContain('btnClockToggle');

    // 3. Start LLM-mode game & apply moves via MCP tools/call
    await sendMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'new_game',
          arguments: { color: 'white', opponent: 'llm' },
        },
      },
      init.sessionId
    );

    await sendMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'make_move',
          arguments: { move: 'e4', reply_with_stockfish: false },
        },
      },
      init.sessionId
    );

    const moveCall = await sendMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'make_move',
          arguments: { move: 'c5', reply_with_stockfish: false },
        },
      },
      init.sessionId
    );

    const toolResult = moveCall.data.result as {
      structuredContent?: { san?: string; uci?: string; turn?: string; opening?: string | null; fen?: string };
    };
    expect(toolResult.structuredContent?.san).toBe('c5');
    expect(toolResult.structuredContent?.uci).toBe('c7c5');
    expect(toolResult.structuredContent?.turn).toBe('white');
    expect(toolResult.structuredContent?.opening).toBe('B20 Sicilian Defense');
    const fenAfterSicilian = toolResult.structuredContent?.fen;

    // 4. Call visualize_board via MCP tools/call and verify minimal payload + WS broadcast + zero state mutation
    const vizCall = await sendMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'visualize_board',
          arguments: {
            arrows: [{ from: 'g1', to: 'f3', color: 'green' }],
            highlights: [{ square: 'd5', color: 'red' }],
            preview_moves: ['Nf3', 'd6', 'd4'],
            label: 'Tal Attack Plan',
          },
        },
      },
      init.sessionId
    );

    const vizResult = vizCall.data.result as {
      structuredContent?: Record<string, unknown>;
    };
    expect(vizResult.structuredContent).toEqual({
      ok: true,
      arrows_count: 1,
      preview_length: 3,
    });

    // 5. Verify WebSocket client received both move:applied and board:visualized broadcasts
    await new Promise((r) => setTimeout(r, 80));
    const appliedEvent = wsEvents.find(
      (ev) => ev.type === 'move:applied' && ev.source === 'mcp' && ev.state.lastMove?.san === 'c5'
    );
    expect(appliedEvent).toBeDefined();

    const vizEvent = wsEvents.find(
      (ev) => ev.type === 'board:visualized' && ev.source === 'mcp' && ev.state.overlay?.label === 'Tal Attack Plan'
    );
    expect(vizEvent).toBeDefined();
    expect(vizEvent?.state.fen).toBe(fenAfterSicilian);
    expect(vizEvent?.state.overlay?.previewFrames).toHaveLength(4);

    // 6. Verify Cloud Run cold-start stateless MCP recovery (no mcp-session-id header) & compact opening string
    const statelessStateCall = await sendMcpJsonRpc({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'get_state',
        arguments: {},
      },
    });
    const statelessResult = statelessStateCall.data.result as {
      structuredContent?: { last_moves?: string[]; opening?: string | null; fen?: string };
    };
    expect(statelessResult.structuredContent?.last_moves).toContain('c5');
    expect(statelessResult.structuredContent?.opening).toBe('B20 Sicilian Defense');
    expect(statelessResult.structuredContent?.fen).toBe(fenAfterSicilian);

    // 7. Verify make_move auto-clears the active visualization overlay
    await sendMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'make_move',
          arguments: { move: 'Nf3', reply_with_stockfish: false },
        },
      },
      init.sessionId
    );
    await new Promise((r) => setTimeout(r, 60));
    const postMoveEvent = wsEvents.find(
      (ev) => ev.type === 'move:applied' && ev.state.lastMove?.san === 'Nf3'
    );
    expect(postMoveEvent?.state.overlay).toBeNull();

    // 8. Verify /health endpoint & active Stockfish engine mode
    const healthResp = await fetch(`${baseUrl}/health`);
    expect(healthResp.ok).toBe(true);
    const health = (await healthResp.json()) as { status: string; engine: { mode: string } };
    expect(health.status).toBe('ok');
    expect(['stockfish', 'stockfish-wasm']).toContain(health.engine.mode);

    ws.close();
  }, 15000);
});
