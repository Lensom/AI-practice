// POST /api/agent/tool-loop — Topic 5, step 2: the same agent via ToolLoopAgent.
// Body and trace format are the same as /api/agent/manual, for a one-to-one comparison.
// Differences in the response: answer is structured (finalAnswer), plus stoppedBy from the SDK,
// endedBy (our interpretation) and steps[].forced (why a step was a forced final).
import { classifyAiError } from "@/lib/ai-sdk";
import { runAgent } from "@/lib/agent";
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
    const run = await runAgent({
      task,
      abortSignal: request.signal,
      onStepTokens: (tokens) => recordTokens(clientId, tokens),
    });
    return Response.json(run, { headers: { "RateLimit-Remaining": String(limit.remaining) } });
  } catch (err) {
    if (request.signal.aborted)
      return Response.json({ error: "Client closed request" }, { status: 499 });
    const { status, error } = classifyAiError(err);
    return Response.json({ error }, { status });
  }
}
