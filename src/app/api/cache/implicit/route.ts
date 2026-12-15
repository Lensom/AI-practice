// POST /api/cache/implicit — Topic 8, step 1: Gemini's implicit cache.
// Body: { "question": "...", "mode": "stable" | "broken" }.
//
//   stable — the system prompt is static → the second and later requests read the prefix from cache;
//   broken — the current time at the start of system → the prefix differs every time → cacheRead ≈ 0.
//
// There is NO caching code here — and that's the point: the implicit cache turns on by itself if the prompt
// is ordered correctly (static first, variable last) and is long enough.
//
//   curl -X POST localhost:3000/api/cache/implicit -H "content-type: application/json" \
//     -d '{"question":"How much is T-042 and is it in stock?","mode":"stable"}'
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
      // Prefix = instructions, tail = prompt. The question goes AT THE END, so different questions
      // share one and the same cached prefix.
      instructions: mode === "stable" ? HANDBOOK_SYSTEM : brokenHandbookSystem(),
      prompt: parsed.question,
      abortSignal: request.signal,
    });
    // Cached tokens count toward the budget too: they're cheaper, but not free.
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
