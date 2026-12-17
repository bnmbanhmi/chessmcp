#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${PORT:-3000}"

echo "=== KnightSync Stateful Chess MCP Server Setup ==="
echo "Project directory: ${PROJECT_DIR}"

# 1. Verify Node.js
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js (>= 20) is required. Install from https://nodejs.org/"
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "${NODE_MAJOR}" -lt 20 ]; then
  echo "Error: Node.js 20+ required (found $(node -v))."
  exit 1
fi
echo "[OK] Node.js $(node -v)"

# 2. Check or install Stockfish binary (macOS / Linux)
find_stockfish() {
  for candidate in "${STOCKFISH_PATH:-}" "$(command -v stockfish 2>/dev/null || true)" \
    "/opt/homebrew/bin/stockfish" "/usr/local/bin/stockfish" "/usr/games/stockfish" "/usr/bin/stockfish"; do
    if [ -n "${candidate}" ] && [ -x "${candidate}" ]; then
      echo "${candidate}"
      return 0
    fi
  done
  return 1
}

SF_BIN="$(find_stockfish || true)"
if [ -z "${SF_BIN}" ]; then
  echo "[INFO] Stockfish binary not found. Attempting automatic installation..."
  OS_NAME="$(uname -s)"
  if [ "${OS_NAME}" = "Darwin" ] && command -v brew >/dev/null 2>&1; then
    brew install stockfish
  elif [ "${OS_NAME}" = "Linux" ]; then
    if command -v apt-get >/dev/null 2>&1; then
      sudo apt-get update && sudo apt-get install -y stockfish
    elif command -v dnf >/dev/null 2>&1; then
      sudo dnf install -y stockfish
    elif command -v pacman >/dev/null 2>&1; then
      sudo pacman -S --noconfirm stockfish
    else
      echo "[WARN] Could not auto-install Stockfish. Install manually or run with built-in tactical engine fallback."
    fi
  else
    echo "[WARN] Unsupported OS auto-install. Install Stockfish manually or rely on built-in engine fallback."
  fi
  SF_BIN="$(find_stockfish || true)"
fi

if [ -n "${SF_BIN}" ]; then
  echo "[OK] Stockfish binary detected at: ${SF_BIN}"
else
  echo "[WARN] Running without native Stockfish binary (built-in TypeScript tactical engine fallback will be used)."
fi

# 3. Install dependencies, build frontend, and verify unit tests
cd "${PROJECT_DIR}"
npm install
npm run build
npm test

echo ""
echo "=== Setup Complete ==="
echo "Start persistent HTTP + WebSocket + MCP server:"
echo "  npm run dev"
echo ""
echo "Standalone Live Web Board:  http://localhost:${PORT}"
echo "MCP App HTML View:          http://localhost:${PORT}/board"
echo "Streamable HTTP MCP URL:    http://localhost:${PORT}/mcp"
echo ""
echo "--- Claude Code (Streamable HTTP) ---"
echo "claude mcp add --transport http knightsync-chess http://localhost:${PORT}/mcp"
echo ""
echo "--- Claude Desktop (stdio config snippet) ---"
cat <<EOF
{
  "mcpServers": {
    "knightsync-chess": {
      "command": "npx",
      "args": ["tsx", "${PROJECT_DIR}/src/stdio.ts"],
      "env": {
        "STOCKFISH_PATH": "${SF_BIN:-/opt/homebrew/bin/stockfish}"
      }
    }
  }
}
EOF
echo ""
echo "--- Streamable HTTP MCP Client Config ---"
cat <<EOF
{
  "mcpServers": {
    "knightsync-chess": {
      "type": "http",
      "url": "http://localhost:${PORT}/mcp"
    }
  }
}
EOF
