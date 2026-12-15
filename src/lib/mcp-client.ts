// Topic 7, step 5 — our Next.js as an MCP HOST.
//
// Host = the application with the LLM. Inside it is a client that holds a connection to ONE server.
// Here the client connects to our own /api/mcp over HTTP. That the server lives in the same
// Next.js is an accident of a learning project: change the URL — and it's any remote MCP server.
//
// Import only from server code: the token lives here.
import { createMCPClient, type CallToolResult, type MCPClient } from "@ai-sdk/mcp";
import type { ToolSet } from "ai";

type McpExecute = (input: unknown, options?: Parameters<NonNullable<ToolSet[string]["execute"]>>[1]) => unknown;

/**
 * MCP and the AI SDK say "the tool failed" differently:
 *   MCP:    a regular result with { isError: true, content: [...] };
 *   AI SDK: execute() THROWS → tool-error → in the UI part.state === "output-error".
 * Without an adapter, `1/0` in the chat would look like "done" with a strange object inside.
 * Here we translate one into the other: the server's error text becomes the exception message —
 * the model sees the same text, and the UI draws a red card.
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
 * Where to connect. ⚠️ We do NOT build the URL from request.url / the Host header:
 * Host is controlled by whoever sends the request → they would direct our Bearer token to their server.
 * The server address is configuration, not input.
 */
const MCP_SERVER_URL =
  process.env.MCP_SERVER_URL ?? `http://127.0.0.1:${process.env.PORT ?? 3000}/api/mcp`;

/**
 * Allowlist: which of the server's tools we ALLOW the model to use.
 * Without it the model would get whatever the server announces tomorrow (rug pull: a new tool or
 * a changed description with an injection). A tool outside the list simply doesn't enter the context.
 * Fuller protection — fingerprintTools / detectToolDrift from "ai": compare descriptions and schemas
 * with the ones a human once reviewed.
 */
const ALLOWED_TOOLS = new Set(["calculate", "get_current_time", "get_weather"]);

export type McpConnection = {
  tools: ToolSet;
  /** Idempotent: can be called from onEnd, onAbort, onError and catch — it closes once. */
  close: () => Promise<void>;
  /** What the server reported about itself in initialize. */
  server: { name: string; version: string; protocolVersion: string };
  /** What the server announced but we didn't let through (for logs / debugging). */
  blocked: string[];
};

export async function connectMcp(): Promise<McpConnection> {
  const token = process.env.MCP_AUTH_TOKEN;
  if (!token) throw new Error("MCP_AUTH_TOKEN is not set");

  // createMCPClient = connection + handshake. A network request has already happened here:
  // first server/discover (protocol 2026-07-28); our SDK server doesn't know it →
  // the client falls back to the classic initialize (2025-11-25) by itself.
  const client: MCPClient = await createMCPClient({
    name: "ai-product-chat", // clientInfo.name — the server sees who came to it
    transport: {
      type: "http",
      url: MCP_SERVER_URL,
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error", // the server can't redirect our token to another host
    },
    // Retries only for tools/call and only on network/5xx/429 failures — not on argument errors.
    maxRetries: 1,
  });

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await client.close().catch((err) => console.error("[mcp-client] close failed:", err));
  };

  try {
    // tools/list → AI SDK tools. Each has an execute() that does tools/call over HTTP.
    // These are DYNAMIC tools: types are unknown at compile time → in the UI the parts have type "dynamic-tool".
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
    await close(); // don't leave the connection hanging if tools/list failed
    throw err;
  }
}
