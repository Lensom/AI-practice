// /api/cache/explicit — Topic 8, step 2: Gemini's explicit cache.
//
//   GET                                   → active caches created by THIS server
//   POST { action: "create" }             → caches.create(handbook, TTL) → { name, expiresAt, cachedTokens }
//   POST { action: "ask", name, question }→ request with providerOptions.google.cachedContent = name
//   POST { action: "delete", name }       → caches.delete (don't wait for TTL — pay less for storage)
//
// Differences from implicit:
//   • the cache is a separate object on Google's side named cachedContents/…; it lives until TTL and
//     costs money for every hour of storage, even if nobody uses it;
//   • the discount is GUARANTEED (implicit is "if you're lucky");
//   • the system instruction (and tools, if any) live INSIDE the cache. They can no longer be
//     passed in the request — Gemini returns 400. That's why "ask" has no instructions, only prompt.
import { ApiError } from "@google/genai";
import { classifyAiError, google } from "@/lib/ai-sdk";
import { getGemini, toErrorResponse } from "@/lib/gemini";
import {
  activeCaches,
  CACHE_MODEL,
  EXPLICIT_TTL_SECONDS,
  findCache,
  forgetCache,
  HANDBOOK_SYSTEM,
  MAX_ACTIVE_CACHES,
  parseQuestion,
  registerCache,
  runCacheRequest,
} from "@/lib/prompt-cache";
import { checkLimits, getClientId, recordTokens } from "@/lib/rate-limit";
import { limitExceededResponse } from "@/lib/rate-limit-response";

export async function GET() {
  return Response.json({ model: CACHE_MODEL, ttlSeconds: EXPLICIT_TTL_SECONDS, caches: activeCaches() });
}

export async function POST(request: Request) {
  const clientId = getClientId(request);
  const limit = checkLimits(clientId);
  if (!limit.ok) return limitExceededResponse(limit);
  const headers = { "RateLimit-Remaining": String(limit.remaining) };

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const action = (body as { action?: unknown } | null)?.action;

  // ── create ────────────────────────────────────────────────────────────────
  if (action === "create") {
    // Every live cache = an hourly bill. Without a limit the button could be pressed 1000 times.
    if (activeCaches().length >= MAX_ACTIVE_CACHES)
      return Response.json(
        { error: `Already ${MAX_ACTIVE_CACHES} active caches — delete one or wait for TTL` },
        { status: 429, headers },
      );
    try {
      const cache = await getGemini().caches.create({
        model: CACHE_MODEL,
        config: {
          displayName: "listok-handbook",
          systemInstruction: HANDBOOK_SYSTEM,
          // TTL is set by the SERVER, not the client: storage cost depends on it.
          ttl: `${EXPLICIT_TTL_SECONDS}s`,
        },
      });
      if (!cache.name) throw new Error("caches.create returned no name");
      const expiresAt = cache.expireTime ? Date.parse(cache.expireTime) : Date.now() + EXPLICIT_TTL_SECONDS * 1000;
      registerCache({ name: cache.name, model: CACHE_MODEL, expiresAt });
      return Response.json(
        { name: cache.name, model: CACHE_MODEL, expiresAt, cachedTokens: cache.usageMetadata?.totalTokenCount ?? null },
        { headers },
      );
    } catch (err) {
      // 400 — usually the content is shorter than the minimum or the model lacks "createCachedContent".
      // 404 with an empty message — the whole cachedContents API is unavailable for this key
      // (even caches.list → 404): a tier/project restriction, not our code.
      if (err instanceof ApiError && (err.status === 400 || err.status === 404)) {
        console.error(`[cache] create failed ${err.status}:`, err.message);
        const error =
          err.status === 404
            ? "Explicit caching is not available for this API key/project (cachedContents API returns 404)"
            : `Cannot create cache for ${CACHE_MODEL}: content too short or model unsupported (set CACHE_MODEL)`;
        return Response.json({ error }, { status: 400, headers });
      }
      return toErrorResponse(err);
    }
  }

  // ── ask / delete: only a cache WE created ─────────────────────────────────
  // The name comes from the client — untrusted input. Without the registry one could pass
  // any cachedContents/… of our key (someone else's cache with their data) or delete it.
  const entry = findCache((body as { name?: unknown }).name);

  if (action === "ask") {
    if (!entry) return Response.json({ error: "Unknown or expired cache" }, { status: 404, headers });
    const parsed = parseQuestion(body);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 422, headers });
    try {
      const run = await runCacheRequest({
        model: google(entry.model), // the cache is bound to the model: another model → 400
        prompt: parsed.question,
        // Do NOT pass instructions: the system instruction is already in the cache.
        providerOptions: { google: { cachedContent: entry.name } },
        abortSignal: request.signal,
      });
      recordTokens(clientId, run.inputTokens + run.outputTokens);
      return Response.json({ name: entry.name, model: entry.model, ...run }, { headers });
    } catch (err) {
      if (request.signal.aborted) return Response.json({ error: "Client closed request" }, { status: 499 });
      const { status, error } = classifyAiError(err);
      return Response.json({ error }, { status, headers });
    }
  }

  if (action === "delete") {
    if (!entry) return Response.json({ error: "Unknown or expired cache" }, { status: 404, headers });
    try {
      await getGemini().caches.delete({ name: entry.name });
    } catch (err) {
      // 404 from Google = the cache is already gone (TTL) — same outcome for us.
      if (!(err instanceof ApiError && err.status === 404)) return toErrorResponse(err);
    }
    forgetCache(entry.name);
    return Response.json({ deleted: entry.name }, { headers });
  }

  return Response.json({ error: "`action` must be create | ask | delete" }, { status: 422, headers });
}
