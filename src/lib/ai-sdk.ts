// Topic 3 — server helpers for the Vercel AI SDK route (/api/chat/ai-sdk).
// Import only from server code: the API key lives here. The client may take only TYPES from here
// (`import type` is erased at compile time and doesn't pull the module into the bundle).
import { createGoogle } from "@ai-sdk/google";
import {
  APICallError,
  createUIMessageStreamResponse,
  LoadAPIKeyError,
  RetryError,
  StreamProviderError,
  type FinishReason,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import { trimHistory, validate, type ChatMessage } from "./chat";
import { GEMINI_MODEL } from "./gemini";

// By default the provider reads GOOGLE_GENERATIVE_AI_API_KEY.
// Our key already lives in GEMINI_API_KEY, so we pass it explicitly.
export const google = createGoogle({ apiKey: process.env.GEMINI_API_KEY });

/** The model is just a value. Switching providers = changing this line. */
export const chatModel = google(GEMINI_MODEL);
export { GEMINI_MODEL };

// ─── Message types ───────────────────────────────────────────────────────────

/** What the server adds to the assistant's answer (message.metadata on the client). */
export type ChatMetadata = {
  model?: string;
  historyTrimmed?: number;
  finishReason?: FinishReason;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
    totalTokens?: number;
  };
  // Topic 6: fields set only by the CLIENT (via setMessages) and stored in localStorage.
  // The server doesn't read metadata from history (parseUiMessages takes only text), so there's no need to trust them.
  /** How the answer ended, if not normally: stopped by the user / broken off (timeout, network). */
  clientState?: "stopped" | "interrupted";
  /** User feedback 👍/👎. */
  feedback?: "up" | "down";
};

/** UIMessage with our metadata — a shared type for the route and useChat. */
export type AppUIMessage = UIMessage<ChatMetadata>;

// ─── Validating the body from useChat ────────────────────────────────────────
//
// DefaultChatTransport sends { id, messages: UIMessage[], trigger, messageId }.
// This is UNTRUSTED input: any roles and parts can be sent via curl.
// So we don't pass messages to the model as is, but rebuild them from an allowlist:
// only user/assistant roles and only text parts.

type Parsed =
  | { ok: true; kept: ChatMessage[]; historyTrimmed: number }
  | { ok: false; error: string };

export function parseUiMessages(body: unknown): Parsed {
  const raw = (body as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(raw)) return { ok: false, error: "`messages` must be an array" };

  const messages: ChatMessage[] = [];
  for (const m of raw as Partial<UIMessage>[]) {
    if (typeof m !== "object" || m === null)
      return { ok: false, error: "Each message must be an object" };
    // ⚠️ The key check: role "system" is a valid UIMessage, but we don't accept it from the client.
    if (m.role !== "user" && m.role !== "assistant")
      return { ok: false, error: "Only 'user' and 'assistant' roles are allowed" };
    if (!Array.isArray(m.parts))
      return { ok: false, error: "Each message needs `parts`" };

    // Other part types (reasoning, step-start, files, tool-*) are silently dropped.
    const text = m.parts
      .filter((p) => p?.type === "text" && typeof p.text === "string")
      .map((p) => (p as { text: string }).text)
      .join("");

    // An empty assistant reply happens if the stream was stopped before the first word — just skip it.
    if (m.role === "assistant" && !text.trim()) continue;
    messages.push({ role: m.role === "assistant" ? "model" : "user", text });
  }

  // The same rules as in Topics 1–2 (count, length, the last one is from the user).
  const error = validate({ messages });
  if (error) return { ok: false, error };

  const kept = trimHistory(messages);
  return { ok: true, kept, historyTrimmed: messages.length - kept.length };
}

/** Back to the SDK format: text UIMessages from which convertToModelMessages makes ModelMessages. */
export function toUiMessages(messages: ChatMessage[]): Omit<UIMessage, "id">[] {
  return messages.map((m) => ({
    role: m.role === "model" ? "assistant" : "user",
    parts: [{ type: "text", text: m.text }],
  }));
}

// ─── Errors ──────────────────────────────────────────────────────────────────
//
// The counterpart of toErrorResponse from gemini.ts, but for AI SDK errors.
// The client gets a status and a short phrase; details go only to the server log.

export type ClassifiedError = { status: number; error: string };

export function classifyAiError(err: unknown): ClassifiedError {
  // After retries (maxRetries) are exhausted, the SDK wraps the last error in a RetryError.
  const e = RetryError.isInstance(err) ? err.lastError : err;

  if (LoadAPIKeyError.isInstance(e)) {
    console.error("[ai-sdk] API key missing:", e.message);
    return { status: 500, error: "AI service misconfigured" };
  }

  if (APICallError.isInstance(e)) {
    console.error(`[ai-sdk] APICallError ${e.statusCode}:`, e.message);
    // A Gemini quirk: an invalid key is a 400 with reason API_KEY_INVALID
    if (`${e.message} ${e.responseBody ?? ""}`.includes("API_KEY_INVALID"))
      return { status: 500, error: "AI service misconfigured" };
    switch (e.statusCode) {
      case 400:
        return { status: 400, error: "Bad request to model" };
      case 401:
      case 403:
        return { status: 500, error: "AI service misconfigured" };
      case 404:
        return { status: 500, error: "Model not found" };
      case 429:
        return { status: 429, error: "Too many requests, try again later" };
      default:
        return { status: 502, error: "AI service unavailable" };
    }
  }

  // An error that arrived ALREADY INSIDE the stream (HTTP 200 was opened, then the provider sent
  // an error event: e.g. 503 "high demand"). The status is in statusCode — classify it the same way.
  if (StreamProviderError.isInstance(e) && typeof e.statusCode === "number") {
    console.error(`[ai-sdk] StreamProviderError ${e.statusCode}:`, e.message);
    if (e.statusCode === 429) return { status: 429, error: "Too many requests, try again later" };
    if (e.statusCode >= 500) return { status: 502, error: "AI service unavailable" };
  }

  console.error("[ai-sdk] Unexpected error:", err);
  return { status: 500, error: "Internal error" };
}

// ─── "Peek" at the first chunk before sending headers ────────────────────────
//
// streamText is lazy and doesn't throw: a start error (503, 429, timeout) arrives
// INSIDE the stream. If we return a Response right away, the status is 200 even for a 503.
// So, as in Topic 2, we read the stream up to the first meaningful chunk, and only then decide:
// a plain JSON error with the correct status — or 200 and the stream.

// Topic 4: "tool-input-start" is also "content". The model may start its answer right away with a
// tool call, without a single word of text — that is NOT an empty answer.
const CONTENT_CHUNKS = new Set<UIMessageChunk["type"]>([
  "text-delta",
  "reasoning-delta",
  "tool-input-start",
]);

export type FirstChunk =
  | { kind: "content" } // text or a tool call started — stream it
  | { kind: "error" } // an error before the first word
  | { kind: "abort" } // firstChunkMs timeout or the client left
  | { kind: "empty"; finishReason?: FinishReason }; // finished without text (e.g. content-filter)

export async function peekFirstChunk<T extends UIMessageChunk>(
  stream: ReadableStream<T>,
): Promise<{ first: FirstChunk; stream: ReadableStream<T> }> {
  const reader = stream.getReader();
  const buffered: T[] = [];
  let first: FirstChunk = { kind: "empty" };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffered.push(value);
    if (CONTENT_CHUNKS.has(value.type)) {
      first = { kind: "content" };
      break;
    }
    if (value.type === "error") {
      first = { kind: "error" };
      break;
    }
    if (value.type === "abort") {
      first = { kind: "abort" };
      break;
    }
    if (value.type === "finish") {
      first = { kind: "empty", finishReason: value.finishReason };
      break;
    }
  }

  // A new stream: first "replay" the chunks already read, then the rest from the original.
  const replay = new ReadableStream<T>({
    start(controller) {
      for (const chunk of buffered) controller.enqueue(chunk);
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    // The client closed the connection → cancel the original → the SDK stops the model request.
    cancel(reason) {
      return reader.cancel(reason);
    },
  });

  return { first, stream: replay };
}

/**
 * Steps 6–7 of any useChat route: wait for the first meaningful chunk and decide —
 * a JSON error with the correct status or 200 + UI Message Stream.
 * `getStartError` is a getter because the error is recorded by streamText's onError while the stream is being read.
 */
export async function respondWithUiStream(
  uiStream: ReadableStream<UIMessageChunk>,
  opts: { signal: AbortSignal; getStartError: () => unknown; headers?: Record<string, string> },
): Promise<Response> {
  const { first, stream } = await peekFirstChunk(uiStream);

  if (first.kind === "error") {
    await stream.cancel();
    const { status, error } = classifyAiError(opts.getStartError());
    return Response.json(
      { error },
      { status, headers: status === 429 ? { "Retry-After": "10" } : undefined },
    );
  }
  if (first.kind === "abort") {
    await stream.cancel();
    // The client has already left — nobody will read the answer; otherwise it's our firstChunkMs.
    return Response.json(
      { error: "Model request timed out" },
      { status: opts.signal.aborted ? 499 : 504 },
    );
  }
  if (first.kind === "empty") {
    await stream.cancel();
    return first.finishReason === "content-filter"
      ? Response.json({ error: "Prompt was blocked", reason: "content-filter" }, { status: 422 })
      : Response.json(
          { error: "Model returned no text", finishReason: first.finishReason },
          { status: 502 },
        );
  }

  // Text or a tool call started — return the stream. The SSE headers
  // (no-cache, x-accel-buffering, x-vercel-ai-ui-message-stream: v1) are set by the SDK itself.
  return createUIMessageStreamResponse({ stream, headers: opts.headers });
}
