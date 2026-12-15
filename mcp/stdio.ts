// Entry point для stdio-транспорту: `npm run mcp:stdio`.
//
// Host (Claude Code, MCP Inspector, Claude Desktop…) САМ запускає цей файл як дочірній процес
// і спілкується з ним рядками JSON-RPC: запити → stdin, відповіді ← stdout (1 повідомлення = 1 рядок).
// Запускати вручну в терміналі можна, але він просто чекатиме JSON на stdin.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer, SERVER_INFO } from "./server";

async function main() {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stderr, НЕ stdout: інакше цей рядок зламав би протокол на боці клієнта.
  console.error(`[mcp] ${SERVER_INFO.name} v${SERVER_INFO.version} listening on stdio`);

  // Host закрив stdin (вийшов) або надіслав сигнал — прибираємо за собою.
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
