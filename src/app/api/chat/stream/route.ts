// POST /api/chat/stream — Topic 2: the same conversation, but the answer arrives in chunks (SSE).
//
// Request body — as in /api/chat. Response:
//   • error BEFORE the stream starts → plain JSON with the correct status (429/422/400/5xx);
//   • otherwise 200 + text/event-stream with events (see src/lib/sse.ts):
//       event: delta  data: {"text":"..."}            — a chunk of text, many times
//       event: done   data: {finishReason, usage, ...} — successful completion, exactly once
//       event: error  data: {"error":"..."}            — failure mid-stream (status is already 200!)
//
// Main rule: the HTTP status is sent with the first byte and cannot be changed
// afterwards. So everything that can be checked before the start is checked before the start.
import type {
  GenerateContentResponse,
  GenerateContentResponseUsageMetadata,
} from "@google/genai";
import {
  GENERATION_CONFIG,
  parseChatRequest,
  toContents,
  trimHistory,
} from "@/lib/chat";
import { GEMINI_MODEL, getGemini, toErrorResponse } from "@/lib/gemini";
import { checkLimits, getClientId, recordTokens } from "@/lib/rate-limit";
import { limitExceededResponse } from "@/lib/rate-limit-response";
import { encodeSse, type StreamEvent } from "@/lib/sse";

// For a stream, "30 s for the whole answer" is a bad metric: a long answer may legitimately
// take longer to generate. Instead, two timeouts:
const FIRST_CHUNK_TIMEOUT_MS = 30_000; // how long we wait for the first chunk (including SDK retries)
const IDLE_TIMEOUT_MS = 15_000; // maximum pause between chunks — beyond it we consider the stream stuck

export async function POST(request: Request) {
  // 1. Limits and validation — as in /api/chat, before any spending.
  const clientId = getClientId(request);
  const limit = checkLimits(clientId);
  if (!limit.ok) return limitExceededResponse(limit);

  const parsed = await parseChatRequest(request);
  if (!parsed.ok) return parsed.response;

  const { messages } = parsed;
  const kept = trimHistory(messages);

  // 2. Cancellation: the client left (request.signal) OR one of our timeouts fired.
  const timeout = new AbortController();
  const signal = AbortSignal.any([request.signal, timeout.signal]);
  let timer = setTimeout(
    () => abortWithTimeout(timeout),
    FIRST_CHUNK_TIMEOUT_MS,
  );
  const resetIdleTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => abortWithTimeout(timeout), IDLE_TIMEOUT_MS);
  };

  // usageMetadata is in every chunk, but it's a RUNNING total (17 → 45 → 70 → 91),
  // the final one is in the last chunk. So we overwrite rather than add.
  let usage: GenerateContentResponseUsageMetadata | undefined;
  let tokensRecorded = false;
  const recordOnce = () => {
    if (tokensRecorded) return;
    tokensRecorded = true;
    recordTokens(clientId, usage?.totalTokenCount ?? 0);
  };

  // 3. Start generation and get the FIRST chunk — before sending headers.
  // That way start errors (503 from Google, retry timeout, blocked prompt)
  // get a proper HTTP status instead of 200 + an error inside the stream.
  let iterator: AsyncGenerator<GenerateContentResponse>;
  let first: IteratorResult<GenerateContentResponse>;
  try {
    iterator = await getGemini().models.generateContentStream({
      model: GEMINI_MODEL,
      contents: toContents(kept),
      config: { ...GENERATION_CONFIG, abortSignal: signal },
    });
    first = await iterator.next();
  } catch (err) {
    clearTimeout(timer);
    return toErrorResponse(err);
  }
  resetIdleTimer();

  if (!first.done) usage = first.value.usageMetadata ?? usage;
  const blockReason = first.done
    ? undefined
    : first.value.promptFeedback?.blockReason;
  if (blockReason) {
    clearTimeout(timer);
    recordOnce();
    return Response.json(
      { error: "Prompt was blocked", reason: blockReason },
      { status: 422 },
    );
  }

  // 4. Then — the stream. From now on status 200 is fixed.
  const encoder = new TextEncoder();
  let closed = false;

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (e: StreamEvent) => {
        if (!closed) controller.enqueue(encoder.encode(encodeSse(e)));
      };

      let finishReason: string | undefined;
      let model = GEMINI_MODEL;
      let sentText = false;

      const handle = (chunk: GenerateContentResponse) => {
        usage = chunk.usageMetadata ?? usage;
        model = chunk.modelVersion ?? model;
        finishReason = chunk.candidates?.[0]?.finishReason ?? finishReason;
        const text = chunk.text;
        if (text) {
          sentText = true;
          send({ event: "delta", data: { text } });
        }
      };

      try {
        if (!first.done) handle(first.value);
        for (
          let next = await iterator.next();
          !next.done;
          next = await iterator.next()
        ) {
          resetIdleTimer();
          handle(next.value);
        }

        if (!sentText) {
          // E.g. finishReason: "SAFETY" right away — there's no text.
          send({
            event: "error",
            data: { error: "Model returned no text", finishReason },
          });
        } else {
          send({
            event: "done",
            data: {
              finishReason, // "STOP" — normal; "MAX_TOKENS"/"SAFETY" — the answer was cut off
              model,
              historyTrimmed: messages.length - kept.length,
              usage: {
                inputTokens: usage?.promptTokenCount,
                outputTokens: usage?.candidatesTokenCount,
                thinkingTokens: usage?.thoughtsTokenCount,
              },
            },
          });
        }
      } catch (err) {
        // Mid-stream failure: turn it into the same short safe phrase as in /api/chat,
        // but send it as an event, since the status can no longer be changed.
        const { error } = (await toErrorResponse(err).json()) as {
          error: string;
        };
        send({ event: "error", data: { error } });
      } finally {
        clearTimeout(timer);
        // ⚠️ If the stream broke off, usage may be incomplete or missing — some of the
        // spent tokens won't make it into the budget. A trade-off: Google gives no exact figures here.
        recordOnce();
        if (!closed) {
          closed = true;
          controller.close();
        }
      }
    },

    // The client closed the connection (tab, "Stop" button) — stop generation
    // so we don't pay for text nobody will read.
    cancel() {
      closed = true;
      timeout.abort();
    },
  });

  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      // no-transform: proxies/CDNs must not compress or buffer the stream
      "Cache-Control": "no-cache, no-transform",
      // Nginx buffers responses by default — then the "stream" arrives as one piece
      "X-Accel-Buffering": "no",
      "RateLimit-Remaining": String(limit.remaining),
    },
  });
}

function abortWithTimeout(c: AbortController) {
  c.abort(new DOMException("Model stream timed out", "TimeoutError"));
}
