// Тема 7, крок 5 — наш Next.js як MCP HOST.
//
// Host = застосунок з LLM. Усередині нього — client, який тримає з'єднання з ОДНИМ сервером.
// Тут client підключається до нашого ж /api/mcp по HTTP. Те, що сервер живе в тому самому
// Next.js — випадковість навчального проєкту: заміните URL — і це буде будь-який віддалений MCP-сервер.
//
// Імпортувати лише з server code: тут токен.
import { createMCPClient, type CallToolResult, type MCPClient } from "@ai-sdk/mcp";
import type { ToolSet } from "ai";

type McpExecute = (input: unknown, options?: Parameters<NonNullable<ToolSet[string]["execute"]>>[1]) => unknown;

/**
 * MCP і AI SDK по-різному кажуть «інструмент не вдався»:
 *   MCP:    звичайний result з { isError: true, content: [...] };
 *   AI SDK: execute() КИДАЄ → tool-error → у UI part.state === "output-error".
 * Без адаптера `1/0` у чаті виглядав би як «готово» з дивним об'єктом усередині.
 * Тут перекладаємо одне в інше: текст помилки сервера стає message винятку —
 * модель бачить той самий текст, а UI малює червону картку.
 */
function throwOnIsError(execute: McpExecute | undefined): McpExecute | undefined {
  if (!execute) return undefined;
  return async (input, options) => {
    const result = (await execute(input, options)) as CallToolResult;
    if (result && "isError" in result && result.isError) {
      const text =
        "content" in result && Array.isArray(result.content)
          ? result.content
              .map((c) => (c.type === "text" ? c.text : `[${c.type}]`))
              .join("\n")
          : "";
      throw new Error(text || "MCP tool returned an error");
    }
    return result;
  };
}

/**
 * Куди підключатися. ⚠️ НЕ будуємо URL з request.url / заголовка Host:
 * Host контролює той, хто шле запит → він направив би наш Bearer-токен на свій сервер.
 * Адреса сервера — це конфігурація, а не вхідні дані.
 */
const MCP_SERVER_URL =
  process.env.MCP_SERVER_URL ?? `http://127.0.0.1:${process.env.PORT ?? 3000}/api/mcp`;

/**
 * Allowlist: які інструменти сервера ми ДОЗВОЛЯЄМО моделі.
 * Без нього модель отримала б усе, що сервер оголосить завтра (rug pull: новий tool або
 * змінений опис з інʼєкцією). Інструмент поза списком просто не потрапляє в контекст.
 * Повніший захист — fingerprintTools / detectToolDrift з "ai": порівнювати описи й схеми
 * з тими, що людина колись перевірила.
 */
const ALLOWED_TOOLS = new Set(["calculate", "get_current_time", "get_weather"]);

export type McpConnection = {
  tools: ToolSet;
  /** Ідемпотентний: можна кликати з onEnd, onAbort, onError і catch — закриється один раз. */
  close: () => Promise<void>;
  /** Що сервер повідомив про себе в initialize. */
  server: { name: string; version: string; protocolVersion: string };
  /** Що сервер оголосив, але ми не пропустили (для логів / дебагу). */
  blocked: string[];
};

export async function connectMcp(): Promise<McpConnection> {
  const token = process.env.MCP_AUTH_TOKEN;
  if (!token) throw new Error("MCP_AUTH_TOKEN is not set");

  // createMCPClient = з'єднання + handshake. Тут уже відбувся мережевий запит:
  // спершу server/discover (протокол 2026-07-28), наш SDK-сервер його не знає →
  // клієнт сам відкочується на класичний initialize (2025-11-25).
  const client: MCPClient = await createMCPClient({
    name: "ai-product-chat", // clientInfo.name — сервер бачить, хто до нього прийшов
    transport: {
      type: "http",
      url: MCP_SERVER_URL,
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error", // сервер не може перенаправити наш токен на інший хост
    },
    // Ретраї лише для tools/call і лише на мережеві/5xx/429 збої — не на помилки аргументів.
    maxRetries: 1,
  });

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await client.close().catch((err) => console.error("[mcp-client] close failed:", err));
  };

  try {
    // tools/list → AI SDK tools. Кожен має execute(), який робить tools/call по HTTP.
    // Це DYNAMIC tools: типи невідомі під час компіляції → у UI частини мають type "dynamic-tool".
    const all = await client.tools();
    const tools: ToolSet = {};
    const blocked: string[] = [];
    for (const [name, t] of Object.entries(all)) {
      if (ALLOWED_TOOLS.has(name)) tools[name] = { ...t, execute: throwOnIsError(t.execute) };
      else blocked.push(name);
    }
    if (blocked.length) console.warn("[mcp-client] tools not in allowlist, skipped:", blocked);

    const info = client.initializeResult;
    return {
      tools,
      close,
      blocked,
      server: {
        name: info.serverInfo.name,
        version: info.serverInfo.version,
        protocolVersion: info.protocolVersion,
      },
    };
  } catch (err) {
    await close(); // не лишаємо висіти з'єднання, якщо tools/list впав
    throw err;
  }
}
