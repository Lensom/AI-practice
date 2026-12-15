// POST /api/agent/manual — Topic 5, step 1: a hand-written agent loop.
// Body: { "task": "..." }. Response: JSON trace of all steps (no streaming — the goal is to see the loop).
//
//   curl -X POST localhost:3000/api/agent/manual -H "content-type: application/json" \
//     -d '{"task":"Compare the weather in Kyiv and Lviv, the difference in °F, and the time in New York"}'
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
      // Accounting PER STEP: if step 4 fails, the tokens of steps 0–3 are already spent and recorded.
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
