// Відповідь 429 — однакова для звичайного і стрімінгового роуту.
import type { LimitResult } from "./rate-limit";

export function limitExceededResponse(
  limit: Extract<LimitResult, { ok: false }>,
): Response {
  const error =
    limit.reason === "rate"
      ? "Too many requests, try again later"
      : "Daily usage limit reached, try again tomorrow";
  return Response.json(
    { error, reason: limit.reason, retryAfterSec: limit.retryAfterSec },
    { status: 429, headers: { "Retry-After": String(limit.retryAfterSec) } },
  );
}
