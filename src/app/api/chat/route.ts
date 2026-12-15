// POST /api/chat — Topic 1: a single non-streaming request to Gemini.
//
// Request body:
// {
//   "messages": [{ "role": "user", "text": "Hi" }, { "role": "model", "text": "..." }, ...]
// }
//
// The model API is stateless: the client sends the full dialogue history every time.
// Everything from the client is untrusted: the system prompt lives only on the server,
// length is bounded, request rate and tokens are limited per client.
// Shared logic (validation, history trimming, config) is in src/lib/chat.ts.
import {
  GENERATION_CONFIG,
  parseChatRequest,
  toContents,
  trimHistory,
} from "@/lib/chat";
import { GEMINI_MODEL, getGemini, toErrorResponse } from "@/lib/gemini";
import { checkLimits, getClientId, recordTokens } from "@/lib/rate-limit";
import { limitExceededResponse } from "@/lib/rate-limit-response";

const TIMEOUT_MS = 30_000;

export async function POST(request: Request) {
  // 1. Limits first: a refusal must be cheap, even before parsing the body.
  const clientId = getClientId(request);
  const limit = checkLimits(clientId);
  if (!limit.ok) return limitExceededResponse(limit);

  // 2. Parsing and validation
  const parsed = await parseChatRequest(request);
  if (!parsed.ok) return parsed.response;

  const { messages } = parsed;
  const kept = trimHistory(messages);

  // 3. Model call
  try {
    const response = await getGemini().models.generateContent({
      model: GEMINI_MODEL,
      contents: toContents(kept),
      config: {
        ...GENERATION_CONFIG,
        // Timeout: if the client closed the connection OR 30s passed — cancel the model request.
        abortSignal: AbortSignal.any([
          request.signal,
          AbortSignal.timeout(TIMEOUT_MS),
        ]),
      },
    });

    // We pay for tokens even when the answer turned out unusable — so record them right away.
    const usage = response.usageMetadata;
    recordTokens(clientId, usage?.totalTokenCount ?? 0);

    // The prompt was blocked by filters before generation
    const blockReason = response.promptFeedback?.blockReason;
    if (blockReason) {
      return Response.json(
        { error: "Prompt was blocked", reason: blockReason },
        { status: 422 },
      );
    }

    const finishReason = response.candidates?.[0]?.finishReason;
    const text = response.text ?? "";

    // Empty answer (e.g. stopped due to SAFETY) — that's not a 200 OK for the UI
    if (!text) {
      return Response.json(
        { error: "Model returned no text", finishReason },
        { status: 502 },
      );
    }

    return Response.json(
      {
        text,
        finishReason, // "STOP" — normal; "MAX_TOKENS" — the answer was truncated
        model: response.modelVersion ?? GEMINI_MODEL,
        historyTrimmed: messages.length - kept.length, // the UI can show "older messages were forgotten"
        usage: {
          inputTokens: usage?.promptTokenCount,
          outputTokens: usage?.candidatesTokenCount,
          thinkingTokens: usage?.thoughtsTokenCount,
        },
      },
      { headers: { "RateLimit-Remaining": String(limit.remaining) } },
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
