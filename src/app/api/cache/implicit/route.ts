// POST /api/cache/implicit — Тема 8, крок 1: неявний (implicit) кеш Gemini.
// Тіло: { "question": "...", "mode": "stable" | "broken" }.
//
//   stable — system prompt статичний → другий і наступні запити читають префікс із кешу;
//   broken — на початку system поточний час → префікс щоразу інший → cacheRead ≈ 0.
//
// Коду для кешу тут НЕМАЄ — і це головне: implicit-кеш вмикається сам, якщо промпт
// правильно впорядкований (статичне спочатку, змінне в кінці) і достатньо довгий.
//
//   curl -X POST localhost:3000/api/cache/implicit -H "content-type: application/json" \
//     -d '{"question":"Скільки коштує T-042 і чи є він у наявності?","mode":"stable"}'
import { classifyAiError, google } from "@/lib/ai-sdk";
import { brokenHandbookSystem, CACHE_MODEL, HANDBOOK_SYSTEM, parseQuestion, runCacheRequest } from "@/lib/prompt-cache";
import { checkLimits, getClientId, recordTokens } from "@/lib/rate-limit";
import { limitExceededResponse } from "@/lib/rate-limit-response";

export async function POST(request: Request) {
  const clientId = getClientId(request);
  const limit = checkLimits(clientId);
  if (!limit.ok) return limitExceededResponse(limit);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = parseQuestion(body);
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 422 });
  const mode = (body as { mode?: unknown }).mode ?? "stable";
  if (mode !== "stable" && mode !== "broken")
    return Response.json({ error: "`mode` must be \"stable\" or \"broken\"" }, { status: 422 });

  try {
    const run = await runCacheRequest({
      model: google(CACHE_MODEL),
      // Префікс = instructions, хвіст = prompt. Питання — В КІНЦІ, тож різні питання
      // ділять один і той самий закешований префікс.
      instructions: mode === "stable" ? HANDBOOK_SYSTEM : brokenHandbookSystem(),
      prompt: parsed.question,
      abortSignal: request.signal,
    });
    // Кешовані токени теж рахуємо в бюджет: вони дешевші, але не безкоштовні.
    recordTokens(clientId, run.inputTokens + run.outputTokens);
    return Response.json(
      { mode, model: CACHE_MODEL, ...run },
      { headers: { "RateLimit-Remaining": String(limit.remaining) } },
    );
  } catch (err) {
    if (request.signal.aborted) return Response.json({ error: "Client closed request" }, { status: 499 });
    const { status, error } = classifyAiError(err);
    return Response.json({ error }, { status });
  }
}
