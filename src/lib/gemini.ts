// Server module: the Gemini client + converting SDK errors into HTTP responses.
// Import it only from route handlers / server code — the API key lives here.
import { ApiError, GoogleGenAI } from "@google/genai";

export const GEMINI_MODEL = process.env.GEMINI_MODEL ?? "gemini-3.5-flash";

// One client per process (in dev Next reloads modules, so we cache it in globalThis).
const globalForGemini = globalThis as unknown as { gemini?: GoogleGenAI };

export function getGemini(): GoogleGenAI {
  if (globalForGemini.gemini) return globalForGemini.gemini;

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY is not set");

  globalForGemini.gemini = new GoogleGenAI({ apiKey });
  return globalForGemini.gemini;
}

/**
 * Turns any model call error into a response for the client.
 * Rule: the client gets a clear status and a short message,
 * details (keys, Google's internal messages) go only to the server log.
 */
export function toErrorResponse(err: unknown): Response {
  // Timeout / request cancellation (AbortSignal)
  if (
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  ) {
    return Response.json({ error: "Model request timed out" }, { status: 504 });
  }

  if (err instanceof ApiError) {
    console.error(`[gemini] ApiError ${err.status}:`, err.message);

    // A Gemini quirk: an invalid key comes as 400 (not 401) with reason API_KEY_INVALID
    if (err.message.includes("API_KEY_INVALID")) {
      return Response.json(
        { error: "AI service misconfigured" },
        { status: 500 },
      );
    }

    switch (err.status) {
      case 400: // bad request (e.g. context too large, a bad parameter)
        return Response.json(
          { error: "Bad request to model" },
          { status: 400 },
        );
      case 401:
      case 403: // a key problem is our configuration, not the user's fault
        return Response.json(
          { error: "AI service misconfigured" },
          { status: 500 },
        );
      case 404: // nonexistent model
        return Response.json({ error: "Model not found" }, { status: 500 });
      case 429: // rate limit / quota
        return Response.json(
          { error: "Too many requests, try again later" },
          { status: 429, headers: { "Retry-After": "10" } },
        );
      default: // 500/503 from Google — temporary upstream unavailability
        return Response.json(
          { error: "AI service unavailable" },
          { status: 502 },
        );
    }
  }

  console.error("[gemini] Unexpected error:", err);
  return Response.json({ error: "Internal error" }, { status: 500 });
}
