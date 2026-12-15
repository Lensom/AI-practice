// Per-client spending limits: (1) requests per minute, (2) a daily token budget.
//
// ⚠️ The storage here is process memory. This works only with ONE server instance.
// On Vercel / several replicas each instance has its own counters, and after a restart they
// reset. In production the same interface is implemented on Redis (e.g. Upstash):
// INCR + EXPIRE for the window, INCRBY for tokens.

export const REQUESTS_PER_MINUTE = Number(
  process.env.RATE_LIMIT_PER_MINUTE ?? 10,
);
export const DAILY_TOKEN_BUDGET = Number(
  process.env.DAILY_TOKEN_BUDGET ?? 50_000,
);

type Counter = { value: number; resetAt: number };

// globalThis — so the counters survive hot reload in dev (like the Gemini client)
const g = globalThis as unknown as { rateLimitStore?: Map<string, Counter> };
const store = (g.rateLimitStore ??= new Map());

/** Fixed-window counter: returns the current value after adding `by`. */
function bump(
  key: string,
  by: number,
  windowEndsAt: number,
  now: number,
): Counter {
  let c = store.get(key);
  if (!c || c.resetAt <= now) {
    c = { value: 0, resetAt: windowEndsAt };
    store.set(key, c);
  }
  c.value += by;
  return c;
}

function nextUtcMidnight(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

// Clean up stale keys so the Map doesn't grow forever
function sweep(now: number) {
  if (store.size < 10_000) return;
  for (const [k, c] of store) if (c.resetAt <= now) store.delete(k);
}

export type LimitResult =
  | { ok: true; remaining: number }
  | { ok: false; reason: "rate" | "budget"; retryAfterSec: number };

/**
 * Call BEFORE calling the model. The request itself counts too (even if a 422 follows).
 * `perMinute` — for endpoints with a different load profile (Topic 7: /api/mcp — one chat turn
 * produces several MCP requests: initialize + tools/list + tools/call…).
 */
export function checkLimits(
  clientId: string,
  now = Date.now(),
  perMinute = REQUESTS_PER_MINUTE,
): LimitResult {
  sweep(now);

  const minute = bump(`rpm:${clientId}`, 1, now + 60_000, now);
  if (minute.value > perMinute) {
    return {
      ok: false,
      reason: "rate",
      retryAfterSec: Math.ceil((minute.resetAt - now) / 1000),
    };
  }

  const tokens = bump(`tok:${clientId}`, 0, nextUtcMidnight(now), now);
  if (tokens.value >= DAILY_TOKEN_BUDGET) {
    return {
      ok: false,
      reason: "budget",
      retryAfterSec: Math.ceil((tokens.resetAt - now) / 1000),
    };
  }

  return { ok: true, remaining: perMinute - minute.value };
}

/**
 * Call AFTER a successful response with usageMetadata.totalTokenCount
 * (input + output + thinking — we pay for all of them).
 * The budget is checked before the request and charged after, so one request may slightly
 * exceed the limit — a deliberate trade-off: we don't know the exact cost in advance.
 */
export function recordTokens(
  clientId: string,
  tokens: number,
  now = Date.now(),
) {
  if (tokens > 0) bump(`tok:${clientId}`, tokens, nextUtcMidnight(now), now);
}

/**
 * Who is making the request. Until there's authentication — the IP.
 * ⚠️ x-forwarded-for is easy to forge unless a trusted proxy in front of the server
 * (Vercel, Nginx) overwrites it. Once there's a login, this should be the userId.
 */
export function getClientId(request: Request): string {
  const forwarded = request.headers
    .get("x-forwarded-for")
    ?.split(",")[0]
    ?.trim();
  return forwarded || request.headers.get("x-real-ip") || "local";
}
