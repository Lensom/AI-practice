// /api/mcp — Тема 7, крок 4: ТОЙ САМИЙ MCP-сервер, але по Streamable HTTP.
//
// Порівняйте з mcp/stdio.ts: createMcpServer() — та сама фабрика, змінився лише транспорт.
//   stdio: host запускає процес у себе, довіра = «це мій комп'ютер».
//   HTTP:  сервер доступний за URL з будь-якої точки → потрібні авторизація, ліміти, перевірка Origin.
//
// Streamable HTTP = ОДИН endpoint:
//   POST   — клієнт надсилає JSON-RPC (request або notification);
//            відповідь: JSON (як у нас) або SSE-стрім (як у Темі 2) — вирішує сервер;
//   GET    — довгий SSE-канал «сервер → клієнт» для повідомлень без запиту (потрібні сесії);
//   DELETE — завершити сесію.
//
// Ми — STATELESS: без Mcp-Session-Id, кожен POST обробляється з нуля новим server+transport.
// Плюси: масштабується як звичайний API (будь-яка репліка, serverless), нічого не тримаємо в пам'яті.
// Мінуси: немає GET-каналу, тож сервер не може сам «штовхнути» клієнта (list_changed, progress поза запитом).
// Для інструментів на кшталт наших — ідеально.
import { timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createMcpServer } from "../../../../mcp/server";
import { checkLimits, getClientId } from "@/lib/rate-limit";
import { limitExceededResponse } from "@/lib/rate-limit-response";

const MCP_REQUESTS_PER_MINUTE = Number(process.env.MCP_RATE_LIMIT_PER_MINUTE ?? 60);

// MCP SDK потребує Node (node:crypto тощо). Route handlers у Next 16 і так працюють на Node,
// а `export const runtime` несумісний з cacheComponents (увімкнено в next.config.ts) — тому не пишемо.

export async function POST(request: Request) {
  // 1) Origin. Захист від DNS rebinding: шкідливий сайт у браузері користувача може
  //    стукати на http://localhost:3000/api/mcp. Браузер завжди додає Origin до таких запитів,
  //    а нормальні MCP-клієнти (Claude Code, Node) його не шлють узагалі.
  const origin = request.headers.get("origin");
  if (origin && new URL(origin).host !== new URL(request.url).host) {
    return Response.json({ error: "Forbidden origin" }, { status: 403 });
  }

  // 2) Авторизація: Bearer-токен. У продакшні — OAuth 2.1 (MCP-специфікація це описує),
  //    але принцип той самий: БЕЗ токена — 401 ще до того, як ми розберемо JSON-RPC.
  const auth = checkBearer(request);
  if (auth) return auth;

  // 3) Rate limit — окремий лічильник, як у /api/feedback: MCP-виклики ≠ запити до моделі.
  //    Це наш сервер витрачає ресурси (Open-Meteo), а модель і токени — на боці клієнта.
  //    Ліміт вищий, ніж для чату: один хід чату (/api/chat/mcp) = initialize + tools/list + N×tools/call.
  //    ⚠️ Коли клієнт — наш же бекенд, getClientId бачить ОДНУ адресу для всіх користувачів:
  //    MCP-сервер не знає кінцевого користувача, лише того, хто тримає токен.
  const limit = checkLimits(`mcp:${getClientId(request)}`, Date.now(), MCP_REQUESTS_PER_MINUTE);
  if (!limit.ok) return limitExceededResponse(limit);

  // 4) Новий server + transport на КОЖЕН запит (stateless transport повторно використати не можна:
  //    JSON-RPC id різних клієнтів переплуталися б).
  const server = createMcpServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
    // JSON замість SSE: handleRequest повертає Response, коли ВСІ відповіді готові.
    // SSE знадобився б для progress-нотифікацій під час довгого виклику.
    enableJsonResponse: true,
    maxRequestBodySize: 64 * 1024, // наші аргументи крихітні; 4 MiB за замовчуванням — забагато
  });

  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } catch (err) {
    console.error("[mcp/http] failed:", err);
    // Це помилка рівня протоколу/транспорту → JSON-RPC error, а не isError у result.
    return Response.json(
      { jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal server error" } },
      { status: 500 },
    );
  } finally {
    // У JSON-режимі відповідь уже сформована — можна прибрати.
    await server.close();
  }
}

// Stateless-сервер не має сесій → GET-каналу і DELETE немає. 405 каже клієнту «не пробуй».
const methodNotAllowed = () =>
  Response.json(
    { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed (stateless server)" } },
    { status: 405, headers: { Allow: "POST" } },
  );
export const GET = methodNotAllowed;
export const DELETE = methodNotAllowed;

/** null — усе добре; інакше готова відповідь 401/503. */
function checkBearer(request: Request): Response | null {
  const expected = process.env.MCP_AUTH_TOKEN;
  // Fail closed: забули налаштувати токен → сервер закритий, а не відкритий для всіх.
  if (!expected) {
    console.error("[mcp/http] MCP_AUTH_TOKEN is not set — refusing all requests");
    return Response.json({ error: "MCP endpoint is not configured" }, { status: 503 });
  }

  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";

  // timingSafeEqual: звичайне === виходить на першому різному символі,
  // і за часом відповіді токен можна підбирати посимвольно.
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return Response.json(
      { error: "Unauthorized" },
      // WWW-Authenticate підказує клієнту, ЯКИЙ спосіб авторизації очікується.
      { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="mcp"' } },
    );
  }
  return null;
}
