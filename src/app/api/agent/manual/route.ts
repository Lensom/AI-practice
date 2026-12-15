// POST /api/agent/manual — Тема 5, крок 1: ручний агентний цикл.
// Тіло: { "task": "..." }. Відповідь: JSON-траса всіх кроків (без стрімінгу — ціль побачити цикл).
//
//   curl -X POST localhost:3000/api/agent/manual -H "content-type: application/json" \
//     -d '{"task":"Порівняй погоду в Києві й Львові, різницю в °F, і котра година в Нью-Йорку"}'
import { classifyAiError } from "@/lib/ai-sdk";
import { runManualAgentLoop } from "@/lib/agent-loop";
import { MAX_MESSAGE_CHARS } from "@/lib/chat";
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
  const task = (body as { task?: unknown } | null)?.task;
  if (typeof task !== "string" || !task.trim())
    return Response.json({ error: "`task` must be a non-empty string" }, { status: 422 });
  if (task.length > MAX_MESSAGE_CHARS)
    return Response.json({ error: `\`task\` is longer than ${MAX_MESSAGE_CHARS} chars` }, { status: 422 });

  try {
    const trace = await runManualAgentLoop({
      task,
      abortSignal: request.signal,
      // Облік ПОКРОКОВО: якщо крок 4 впаде, токени кроків 0–3 вже витрачені й записані.
      onStepTokens: (tokens) => recordTokens(clientId, tokens),
    });
    return Response.json(trace, {
      headers: { "RateLimit-Remaining": String(limit.remaining) },
    });
  } catch (err) {
    if (request.signal.aborted)
      return Response.json({ error: "Client closed request" }, { status: 499 });
    const { status, error } = classifyAiError(err);
    return Response.json({ error }, { status });
  }
}
