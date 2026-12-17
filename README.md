# KnightSync — Stateful Live Interactive Chess MCP Server

A persistent, zero-hallucination Chess MCP server built in TypeScript with `chess.js`, native Stockfish UCI integration (plus automatic built-in tactical engine fallback), SQLite/JSON state persistence, dual-mode interactive UI (MCP Apps `SEP-1865` + Standalone WebSocket Web View), and a compact ~450-token tool surface.

## Project Structure

- `src/engine.ts` — Stateful `ChessEngine` enforcing 100% legal chess rules, material tracking, clocks, and SQLite + atomic JSON persistence.
- `src/stockfish.ts` — Local Stockfish UCI binary controller (`MultiPV 3`, `UCI_LimitStrength`/`UCI_Elo`, blunder/mistake/inaccuracy classification) with built-in alpha-beta/PeSTO fallback.
- `src/mcp-server.ts` — Official MCP SDK server exposing 5 minimalist tools and the `ui://chess/board` (`text/html;profile=mcp-app`) MCP Apps resource.
- `src/stdio.ts` — Stdio MCP transport entrypoint for Claude Desktop / CLI clients.
- `ui/board.html` — Self-contained interactive chessboard supporting both MCP Apps (`SEP-1865`) bidirectional `postMessage` sync and standalone WebSocket sync.
- `server.ts` — Persistent Express + WebSocket (`/ws`) + SSE (`/api/events`) + Streamable HTTP MCP (`/mcp`) + Standalone Web UI server.
- `scripts/setup.sh` — One-command macOS/Linux setup & Stockfish check script.
- `tests/chess-mcp.test.ts` — Unit and integration test suite.

## One-Command Setup

```bash
chmod +x scripts/setup.sh
./scripts/setup.sh
npm run dev
```

## MCP Client Configuration

### Claude Code (Streamable HTTP)

```bash
claude mcp add --transport http knightsync-chess http://localhost:3000/mcp
```

### Claude Desktop (stdio)

```json
{
  "mcpServers": {
    "knightsync-chess": {
      "command": "npx",
      "args": ["tsx", "/ABSOLUTE/PATH/TO/src/stdio.ts"],
      "env": {
        "STOCKFISH_PATH": "/opt/homebrew/bin/stockfish"
      }
    }
  }
}
```

### Streamable HTTP JSON (VS Code / Cursor / MCP Apps Hosts)

```json
{
  "mcpServers": {
    "knightsync-chess": {
      "type": "http",
      "url": "http://localhost:3000/mcp"
    }
  }
}
```
