// Серверний модуль: клієнт Gemini + перетворення помилок SDK у HTTP-відповіді.
// Імпортуйте його лише з route handlers / server code — тут живе API-ключ.
import { ApiError, GoogleGenAI } from "@google/genai";

export const GEMINI_MODEL = process.env.GEMINI_MODEL ?? "gemini-3.5-flash";

// Один клієнт на процес (у dev Next перезавантажує модулі, тому кешуємо в globalThis).
const globalForGemini = globalThis as unknown as { gemini?: GoogleGenAI };

export function getGemini(): GoogleGenAI {
  if (globalForGemini.gemini) return globalForGemini.gemini;

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY is not set");

  globalForGemini.gemini = new GoogleGenAI({ apiKey });
  return globalForGemini.gemini;
}

/**
 * Перетворює будь-яку помилку виклику моделі на відповідь для клієнта.
 * Правило: клієнту — зрозумілий статус і коротке повідомлення,
 * деталі (ключі, внутрішні повідомлення Google) — лише в серверний лог.
 */
export function toErrorResponse(err: unknown): Response {
  // Таймаут / скасування запиту (AbortSignal)
  if (
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  ) {
    return Response.json({ error: "Model request timed out" }, { status: 504 });
  }

  if (err instanceof ApiError) {
    console.error(`[gemini] ApiError ${err.status}:`, err.message);

    // Особливість Gemini: невалідний ключ приходить як 400 (а не 401) з reason API_KEY_INVALID
    if (err.message.includes("API_KEY_INVALID")) {
      return Response.json(
        { error: "AI service misconfigured" },
        { status: 500 },
      );
    }

    switch (err.status) {
      case 400: // некоректний запит (напр. завеликий контекст, поганий параметр)
        return Response.json(
          { error: "Bad request to model" },
          { status: 400 },
        );
      case 401:
      case 403: // проблема з ключем — це наша конфігурація, а не вина користувача
        return Response.json(
          { error: "AI service misconfigured" },
          { status: 500 },
        );
      case 404: // неіснуюча модель
        return Response.json({ error: "Model not found" }, { status: 500 });
      case 429: // rate limit / квота
        return Response.json(
          { error: "Too many requests, try again later" },
          { status: 429, headers: { "Retry-After": "10" } },
        );
      default: // 500/503 від Google — тимчасова недоступність upstream
        return Response.json(
          { error: "AI service unavailable" },
          { status: 502 },
        );
    }
  }

  console.error("[gemini] Unexpected error:", err);
  return Response.json({ error: "Internal error" }, { status: 500 });
}
