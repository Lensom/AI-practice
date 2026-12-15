// /api/cache/explicit — Тема 8, крок 2: явний (explicit) кеш Gemini.
//
//   GET                                   → активні кеші, створені ЦИМ сервером
//   POST { action: "create" }             → caches.create(довідник, TTL) → { name, expiresAt, cachedTokens }
//   POST { action: "ask", name, question }→ запит з providerOptions.google.cachedContent = name
//   POST { action: "delete", name }       → caches.delete (не чекаємо TTL — менше платимо за storage)
//
// Відмінності від implicit:
//   • кеш — окремий об'єкт на сервері Google з іменем cachedContents/…; живе до TTL і коштує
//     грошей за кожну годину зберігання, навіть якщо ним ніхто не користується;
//   • знижка ГАРАНТОВАНА (implicit — «як пощастить»);
//   • system instruction (і tools, якби були) живуть УСЕРЕДИНІ кешу. У запиті їх передати
//     вже не можна — Gemini поверне 400. Тому в "ask" немає instructions, лише prompt.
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
    // Кожен живий кеш = щогодинний рахунок. Без ліміту кнопку можна натиснути 1000 разів.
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
          // TTL задає СЕРВЕР, а не клієнт: від нього залежить вартість зберігання.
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
      // 400 — зазвичай вміст коротший за мінімум або модель без "createCachedContent".
      // 404 з порожнім message — увесь API cachedContents недоступний для цього ключа
      // (навіть caches.list → 404): обмеження тарифу/проєкту, а не нашого коду.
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

  // ── ask / delete: лише кеш, який створили МИ ──────────────────────────────
  // Ім'я приходить від клієнта — це недовірений вхід. Без реєстру можна було б підставити
  // будь-який cachedContents/… нашого ключа (чужий кеш з чужими даними) або видалити його.
  const entry = findCache((body as { name?: unknown }).name);

  if (action === "ask") {
    if (!entry) return Response.json({ error: "Unknown or expired cache" }, { status: 404, headers });
    const parsed = parseQuestion(body);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 422, headers });
    try {
      const run = await runCacheRequest({
        model: google(entry.model), // кеш прив'язаний до моделі: інша модель → 400
        prompt: parsed.question,
        // НЕ передаємо instructions: system instruction уже в кеші.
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
      // 404 від Google = кеш уже зник (TTL) — для нас це той самий результат.
      if (!(err instanceof ApiError && err.status === 404)) return toErrorResponse(err);
    }
    forgetCache(entry.name);
    return Response.json({ deleted: entry.name }, { headers });
  }

  return Response.json({ error: "`action` must be create | ask | delete" }, { status: 422, headers });
}
