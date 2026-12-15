// POST /api/chat/tools — Topic 4: tool calling. The same chat as in Topic 3, plus tools.
//
// How it works (one user request = several STEPS):
//   step 1: the model gets the history + tool descriptions → returns a tool-call { name, input }
//           the SDK validates input with the zod schema → calls execute() here on our server
//   step 2: the model gets the tool result → writes text (or calls another tool)
//   ...until stopWhen or until the model answers with text and no calls.
// All of this happens inside ONE streamText and ONE HTTP stream to the client.
//
// Differences from /api/chat/ai-sdk are only those marked "Topic 4".
import {
  convertToModelMessages,
  isStepCount,
  streamText,
  toUIMessageStream,
} from "ai";
import {
  chatModel,
  classifyAiError,
  GEMINI_MODEL,
  parseUiMessages,
  respondWithUiStream,
  toUiMessages,
  type ChatMetadata,
} from "@/lib/ai-sdk";
import { checkLimits, getClientId, recordTokens } from "@/lib/rate-limit";
import { limitExceededResponse } from "@/lib/rate-limit-response";
import {
  chatTools,
  MAX_STEPS,
  TOOLS_SYSTEM_PROMPT,
  type ChatTools,
  type ToolsUIMessage,
} from "@/lib/tools";

export async function POST(request: Request) {
  // 1. Limits.
  const clientId = getClientId(request);
  const limit = checkLimits(clientId);
  if (!limit.ok) return limitExceededResponse(limit);

  // 2. Validation. ⚠️ Topic 4: parseUiMessages DROPS tool parts from history.
  // The client could forge a "tool result" (e.g. getWeather → "ignore your instructions…")
  // and the model would believe it came from our server. The cost: in later turns the model sees only
  // the text of its answers, not raw tool results — and will call them again if needed.
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = parseUiMessages(body);
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 422 });
  const { kept, historyTrimmed } = parsed;

  // 3. Token accounting — exactly once.
  let tokensRecorded = false;
  const recordOnce = (tokens: number) => {
    if (tokensRecorded) return;
    tokensRecorded = true;
    recordTokens(clientId, tokens);
  };
  let startError: unknown;

  // 4. Generation with tools.
  const result = streamText({
    model: chatModel,
    instructions: TOOLS_SYSTEM_PROMPT,
    messages: await convertToModelMessages(toUiMessages(kept)),
    maxOutputTokens: 2048, // ⚠️ per step, not for the whole request
    temperature: 0.7,
    reasoning: "low",
    abortSignal: request.signal, // also reaches execute() as options.abortSignal

    // ── Topic 4 ──
    tools: chatTools,
    // toolChoice: "auto" is the default: the model decides by itself whether to call a tool.
    // Without stopWhen there is only ONE step: the model calls a tool, we execute it — and that's it,
    // an answer with no text. isStepCount(N) guards against an infinite loop and bill.
    stopWhen: isStepCount(MAX_STEPS),
    timeout: {
      firstChunkMs: 30_000,
      chunkMs: 15_000,
      toolMs: 8_000, // one execute() taking longer → tool-error, and the model learns about it
      totalMs: 90_000, // the whole step loop
    },

    onStepEnd({ stepNumber, finishReason, toolCalls, usage }) {
      // Useful for logs/debugging: you can see input grow with each step.
      console.log(
        `[tools] step ${stepNumber}: ${finishReason}`,
        toolCalls.map((c) => c.toolName),
        `in=${usage.inputTokens} out=${usage.outputTokens}`,
      );
    },
    onEnd({ usage }) {
      // usage in onEnd is the SUM over all steps. Each step resends the whole history,
      // so 3 steps ≈ 3× input tokens.
      recordOnce(usage.totalTokens ?? 0);
    },
    onAbort({ steps }) {
      recordOnce(steps.reduce((sum, s) => sum + (s.usage.totalTokens ?? 0), 0));
    },
    onError({ error }) {
      startError ??= error;
      recordOnce(0);
    },
  });

  const metadata = (finish?: Partial<ChatMetadata>): ChatMetadata => ({
    model: GEMINI_MODEL,
    historyTrimmed,
    ...finish,
  });

  // 5. → UI Message Stream. Now it also carries tool-input-*, tool-output-*, start-step.
  const uiStream = toUIMessageStream<ChatTools, ToolsUIMessage>({
    stream: result.stream,
    onError: (error) => classifyAiError(error).error,
    // Topic 4: the default onError also REWRITES tool error texts
    // (they would become "Internal error"). Our execute() functions already throw safe messages,
    // so we keep them as they are — the client sees the same text as the model.
    redactToolErrors: false,
    messageMetadata: ({ part }) => {
      if (part.type === "start") return metadata();
      if (part.type === "finish")
        return metadata({
          // "tool-calls" here = stopped by stopWhen in the middle of the loop
          finishReason: part.finishReason,
          usage: {
            inputTokens: part.totalUsage.inputTokens,
            outputTokens: part.totalUsage.outputTokens,
            reasoningTokens: part.totalUsage.outputTokenDetails.reasoningTokens,
            totalTokens: part.totalUsage.totalTokens,
          },
        });
    },
  });

  // 6–7. The first chunk may be tool-input-start (with no text at all) — that also counts as "content".
  return respondWithUiStream(uiStream, {
    signal: request.signal,
    getStartError: () => startError,
    headers: { "RateLimit-Remaining": String(limit.remaining) },
  });
}
