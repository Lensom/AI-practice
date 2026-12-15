// POST /api/agent — Topic 5, step 3: ToolLoopAgent with STREAMING for the /agent page (useChat).
//
// Compared to /api/chat/tools (Topic 4) little has changed, and that's the main point:
//   streamText({ model, tools, stopWhen, ... })  →  agent.stream({ messages })
// All loop configuration (tools, stopWhen, prepareStep, toolChoice) lives in the agent (lib/agent.ts),
// and the route is only responsible for HTTP: limits, validation, token accounting, response format.
//
// New here: metadata after EVERY step (stepStats) — so the UI shows tokens and
// whether a step was forced while the agent is still running, not only at the end.
import { convertToModelMessages, toUIMessageStream, type UIMessage } from "ai";
import {
  classifyAiError,
  GEMINI_MODEL,
  parseUiMessages,
  respondWithUiStream,
  toUiMessages,
} from "@/lib/ai-sdk";
import {
  agent,
  forceFinalReason,
  type AgentMetadata,
  type AgentStepStat,
  type AgentTools,
  type AgentUIMessage,
  type StepSummary,
} from "@/lib/agent";
import { checkLimits, getClientId, recordTokens } from "@/lib/rate-limit";
import { limitExceededResponse } from "@/lib/rate-limit-response";

export async function POST(request: Request) {
  // 1. Limits.
  const clientId = getClientId(request);
  const limit = checkLimits(clientId);
  if (!limit.ok) return limitExceededResponse(limit);

  // 2. Validation.
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = parseUiMessages(finalAnswersToText(body));
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 422 });
  const { kept, historyTrimmed } = parsed;

  // 3. Per-run state — in the route's closure, NOT in the agent (the agent is shared by all requests).
  let startError: unknown;
  const steps: StepSummary[] = []; // finished steps, assembled from stream parts
  let current: StepSummary["toolCalls"][number][] = []; // tool calls of the current step
  const stepStats: AgentStepStat[] = [];

  // 4. Run. agent.stream is async: it returns a result with a stream (like streamText).
  const result = await agent.stream({
    messages: await convertToModelMessages(toUiMessages(kept)),
    abortSignal: request.signal,
    timeout: { firstChunkMs: 30_000, chunkMs: 15_000, toolMs: 8_000, totalMs: 120_000 },
    // Accounting PER STEP: abort on step 4 — steps 0–3 are already recorded. No need for onAbort/recordOnce.
    onStepEnd: ({ usage }) => recordTokens(clientId, usage.totalTokens ?? 0),
  });

  const metadata = (extra?: Partial<AgentMetadata>): AgentMetadata => ({
    model: GEMINI_MODEL,
    historyTrimmed,
    ...extra,
  });

  // 5. → UI Message Stream. messageMetadata sees EVERY stream part in turn.
  const uiStream = toUIMessageStream<AgentTools, AgentUIMessage>({
    stream: result.stream,
    onError: (error) => {
      startError ??= error; // for respondWithUiStream: error before the first chunk → JSON with a status
      return classifyAiError(error).error;
    },
    redactToolErrors: false, // as in Topic 4: error texts of our tools are already safe
    messageMetadata: ({ part }) => {
      if (part.type === "start") return metadata();

      if (part.type === "tool-call") {
        current.push({ toolName: part.toolName, input: part.input });
        return;
      }

      if (part.type === "finish-step") {
        // The same pure function as in prepareStep: "was this step a forced final?"
        const forced = forceFinalReason(steps.length, steps);
        steps.push({ usage: part.usage, toolCalls: current });
        current = [];
        stepStats.push({
          tokens: part.usage.totalTokens ?? 0,
          cachedTokens: part.usage.inputTokenDetails.cacheReadTokens ?? 0,
          forced,
        });
        // A snapshot of the whole array: metadata is merged on the client, so a new snapshot replaces the old one.
        return metadata({ stepStats: [...stepStats] });
      }

      if (part.type === "finish")
        return metadata({
          stepStats: [...stepStats],
          finishReason: part.finishReason,
          // Topic 5: why the LOOP stopped, not just the last model call.
          stoppedBy: part.stoppedBy,
          usage: {
            inputTokens: part.totalUsage.inputTokens,
            outputTokens: part.totalUsage.outputTokens,
            reasoningTokens: part.totalUsage.outputTokenDetails.reasoningTokens,
            totalTokens: part.totalUsage.totalTokens,
          },
        });
    },
  });

  // 6–7. As in Topic 4: the first meaningful chunk is tool-input-start (the agent always starts with a tool).
  return respondWithUiStream(uiStream, {
    signal: request.signal,
    getStartError: () => startError,
    headers: { "RateLimit-Remaining": String(limit.remaining) },
  });
}

/**
 * The agent answers NOT with text but with a finalAnswer call. parseUiMessages (Topic 4) drops all
 * tool parts from history — and the model would not see its own past answers.
 * So before validation we turn tool-finalAnswer → text with the answer field.
 * Security is no worse than before: the client can already send any "assistant text",
 * and we don't let through raw results of other tools (where a forged "server output" could hide).
 */
function finalAnswersToText(body: unknown): unknown {
  const messages = (body as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return body;
  return {
    messages: messages.map((m: Partial<UIMessage>) =>
      m?.role === "assistant" && Array.isArray(m.parts)
        ? {
            ...m,
            parts: m.parts.map((p) => {
              const answer = (p as { type?: unknown; input?: { answer?: unknown } })?.input?.answer;
              return p?.type === "tool-finalAnswer" && typeof answer === "string"
                ? { type: "text", text: answer }
                : p;
            }),
          }
        : m,
    ),
  };
}
