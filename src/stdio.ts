import 'dotenv/config';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ChessEngine } from './engine.ts';
import { createChessMcpServer } from './mcp-server.ts';

async function main() {
  const engine = new ChessEngine();
  const mcpServer = createChessMcpServer(engine);
  const transport = new StdioServerTransport();

  const cleanup = () => {
    engine.dispose();
    process.exit(0);
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);

  await mcpServer.connect(transport);
  console.error('[KnightSync Chess MCP] stdio transport connected.');
}

main().catch((err) => {
  console.error('[KnightSync Chess MCP] fatal stdio error:', err);
  process.exit(1);
});
