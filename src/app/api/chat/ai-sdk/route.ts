// POST /api/chat/ai-sdk — Topic 3: the same conversation, but on the Vercel AI SDK (streamText + useChat).
//
// Compare with /api/chat/stream (Topic 2): there we wrote SSE, timers and the buffer by hand,
// here the SDK does it. Our part is what the SDK doesn't do: limits, validation,
// history trimming, the system prompt on the server, correct HTTP statuses.
//
// Body — as sent by useChat (DefaultChatTransport): { id, messages: UIMessage[], trigger, messageId }.
// Response:
//   • error before start → plain JSON with the correct status (429/422/400/5xx);
//   • otherwise 200 + UI Message Stream (SSE): start → text-delta… → finish → [DONE].
import {
  convertToModelMessages,
  streamText,
  toUIMessageStream,
  type ToolSet,
} from "ai";
import {
  chatModel,
  classifyAiError,
  GEMINI_MODEL,
  parseUiMessages,
  respondWithUiStream,
  toUiMessages,
  type AppUIMessage,
  type ChatMetadata,
} from "@/lib/ai-sdk";
import { SYSTEM_PROMPT } from "@/lib/chat";
import { checkLimits, getClientId, recordTokens } from "@/lib/rate-limit";
import { limitExceededResponse } from "@/lib/rate-limit-response";

export async function POST(request: Request) {
  // 1. Limits — before anything else, as before.
  const clientId = getClientId(request);
  const limit = checkLimits(clientId);
  if (!limit.ok) return limitExceededResponse(limit);

  // 2. Parsing and validating UIMessage[] (allowlist of roles and parts).
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = parseUiMessages(body);
  if (!parsed.ok)
    return Response.json({ error: parsed.error }, { status: 422 });
  const { kept, historyTrimmed } = parsed;

  // 3. Token accounting. onEnd — success; onAbort — stop/timeout; onError — failure.
  // We count exactly once, whatever happens.
  let tokensRecorded = false;
  const recordOnce = (tokens: number) => {
    if (tokensRecorded) return;
    tokensRecorded = true;
    recordTokens(clientId, tokens);
  };
  let startError: unknown; // the raw error — to give it the correct HTTP status at start

  // 4. Generation. streamText must NOT be awaited and it does NOT throw — it returns an object immediately.
  const result = streamText({
    model: chatModel,
    instructions: SYSTEM_PROMPT, // from the server only (in v7 it's `instructions`, formerly `system`)
    messages: await convertToModelMessages(toUiMessages(kept)),
    maxOutputTokens: 2048,
    temperature: 0.7,
    reasoning: "low", // provider-independent analogue of thinkingConfig.thinkingLevel
    // What in Topic 2 was two setTimeouts + resetIdleTimer:
    timeout: { firstChunkMs: 30_000, chunkMs: 15_000 },
    // The client left (tab closed, "Stop") → cancel the model request.
    abortSignal: request.signal,
    // maxRetries: 2 — the default: the SDK retries a failure at start by itself.

    onEnd({ usage }) {
      recordOnce(usage.totalTokens ?? 0);
    },
    onAbort({ steps }) {
      // ⚠️ An incomplete step that was cut off doesn't end up here — the same inaccuracy as in Topic 2.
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

  // 5. streamText → UI Message Stream (the format useChat understands).
  const uiStream = toUIMessageStream<ToolSet, AppUIMessage>({
    stream: result.stream,
    // Without onError the client gets "An error occurred." — safe, but uninformative.
    onError: (error) => classifyAiError(error).error,
    // Metadata: at start — the model and history trimming, at the end — usage too.
    messageMetadata: ({ part }) => {
      if (part.type === "start") return metadata();
      if (part.type === "finish")
        return metadata({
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

  // 6–7. Wait for the first meaningful chunk BEFORE sending headers:
  // start error → JSON with the correct status; text started → 200 + stream.
  return respondWithUiStream(uiStream, {
    signal: request.signal,
    getStartError: () => startError,
    headers: { "RateLimit-Remaining": String(limit.remaining) },
  });
}
