// /api/mcp — Topic 7, step 4: THE SAME MCP server, but over Streamable HTTP.
//
// Compare with mcp/stdio.ts: createMcpServer() is the same factory, only the transport changed.
//   stdio: the host runs the process locally, trust = "this is my computer".
//   HTTP:  the server is reachable by URL from anywhere → needs auth, limits, an Origin check.
//
// Streamable HTTP = ONE endpoint:
//   POST   — the client sends JSON-RPC (a request or a notification);
//            response: JSON (as here) or an SSE stream (as in Topic 2) — the server decides;
//   GET    — a long-lived "server → client" SSE channel for unsolicited messages (needs sessions);
//   DELETE — end a session.
//
// We are STATELESS: no Mcp-Session-Id, every POST is handled from scratch by a new server+transport.
// Pros: scales like a regular API (any replica, serverless), nothing is kept in memory.
// Cons: no GET channel, so the server can't "push" the client by itself (list_changed, progress outside a request).
// For tools like ours — ideal.
import { timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpServer } from "../../../../mcp/server";
import { checkLimits, getClientId } from "@/lib/rate-limit";
import { limitExceededResponse } from "@/lib/rate-limit-response";

const MCP_REQUESTS_PER_MINUTE = Number(process.env.MCP_RATE_LIMIT_PER_MINUTE ?? 60);

// The MCP SDK needs Node (node:crypto etc.). Route handlers in Next 16 run on Node anyway,
// and `export const runtime` is incompatible with cacheComponents (enabled in next.config.ts) — so we don't set it.

export async function POST(request: Request) {
  // 1) Origin. Protection against DNS rebinding: a malicious site in the user's browser could
  //    hit http://localhost:3000/api/mcp. Browsers always add Origin to such requests,
  //    while normal MCP clients (Claude Code, Node) don't send it at all.
  const origin = request.headers.get("origin");
  if (origin && new URL(origin).host !== new URL(request.url).host) {
    return Response.json({ error: "Forbidden origin" }, { status: 403 });
  }

  // 2) Authorization: a Bearer token. In production — OAuth 2.1 (the MCP spec describes it),
  //    but the principle is the same: NO token — 401 before we even parse JSON-RPC.
  const auth = checkBearer(request);
  if (auth) return auth;

  // 3) Rate limit — a separate counter, as in /api/feedback: MCP calls ≠ model requests.
  //    Here our server spends resources (Open-Meteo), while the model and tokens are on the client side.
  //    The limit is higher than for chat: one chat turn (/api/chat/mcp) = initialize + tools/list + N×tools/call.
  //    ⚠️ When the client is our own backend, getClientId sees ONE address for all users:
  //    the MCP server doesn't know the end user, only whoever holds the token.
  const limit = checkLimits(`mcp:${getClientId(request)}`, Date.now(), MCP_REQUESTS_PER_MINUTE);
  if (!limit.ok) return limitExceededResponse(limit);

  // 4) A new server + transport for EVERY request (a stateless transport can't be reused:
  //    JSON-RPC ids of different clients would get mixed up).
  const server = createMcpServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
    // JSON instead of SSE: handleRequest returns a Response when ALL responses are ready.
    // SSE would be needed for progress notifications during a long call.
    enableJsonResponse: true,
    maxRequestBodySize: 64 * 1024, // our arguments are tiny; the default 4 MiB is too much
  });

  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } catch (err) {
    console.error("[mcp/http] failed:", err);
    // This is a protocol/transport-level error → a JSON-RPC error, not isError in the result.
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal server error" } },
      { status: 500 },
    );
  } finally {
    // In JSON mode the response is already built — we can clean up.
    await server.close();
  }
}

// A stateless server has no sessions → no GET channel and no DELETE. 405 tells the client "don't try".
const methodNotAllowed = () =>
  Response.json(
    { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed (stateless server)" } },
    { status: 405, headers: { Allow: "POST" } },
  );
export const GET = methodNotAllowed;
export const DELETE = methodNotAllowed;

/** null — all good; otherwise a ready 401/503 response. */
function checkBearer(request: Request): Response | null {
  const expected = process.env.MCP_AUTH_TOKEN;
  // Fail closed: forgot to configure the token → the server is closed, not open to everyone.
  if (!expected) {
    console.error("[mcp/http] MCP_AUTH_TOKEN is not set — refusing all requests");
    return Response.json({ error: "MCP endpoint is not configured" }, { status: 503 });
  }

  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";

  // timingSafeEqual: a plain === returns at the first differing character,
  // and the token could be guessed character by character from response timing.
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return Response.json(
      { error: "Unauthorized" },
      // WWW-Authenticate tells the client WHICH authorization scheme is expected.
      { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="mcp"' } },
    );
  }
  return null;
}
