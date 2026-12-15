// Entry point for the stdio transport: `npm run mcp:stdio`.
//
// The host (Claude Code, MCP Inspector, Claude Desktop…) launches this file ITSELF as a child process
// and talks to it in JSON-RPC lines: requests → stdin, responses ← stdout (1 message = 1 line).
// You can run it by hand in a terminal, but it will just wait for JSON on stdin.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer, SERVER_INFO } from "./server";

async function main() {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stderr, NOT stdout: otherwise this line would break the protocol on the client side.
  console.error(`[mcp] ${SERVER_INFO.name} v${SERVER_INFO.version} listening on stdio`);

  // The host closed stdin (exited) or sent a signal — clean up after ourselves.
  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[mcp] fatal:", err);
  process.exit(1);
});
