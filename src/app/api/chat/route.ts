// POST /api/chat — Тема 1: один запит до Gemini без стрімінгу.
//
// Тіло запиту:
// {
//   "messages": [{ "role": "user", "text": "Привіт" }, { "role": "model", "text": "..." }, ...]
// }
//
// API моделі stateless: історію діалогу клієнт щоразу надсилає повністю.
// Усе, що приходить від клієнта, — недовірене: системний промпт живе лише на сервері,
// довжина обмежена, частота запитів і токени — лімітовані на клієнта.
// Спільна логіка (валідація, обрізка історії, конфіг) — у src/lib/chat.ts.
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
  // 1. Ліміти — найпершими: відмова має бути дешевою, ще до парсингу тіла.
  const clientId = getClientId(request);
  const limit = checkLimits(clientId);
  if (!limit.ok) return limitExceededResponse(limit);

  // 2. Парсинг і валідація
  const parsed = await parseChatRequest(request);
  if (!parsed.ok) return parsed.response;

  const { messages } = parsed;
  const kept = trimHistory(messages);

  // 3. Виклик моделі
  try {
    const response = await getGemini().models.generateContent({
      model: GEMINI_MODEL,
      contents: toContents(kept),
      config: {
        ...GENERATION_CONFIG,
        // Таймаут: якщо клієнт закрив з'єднання АБО минуло 30с — скасовуємо запит до моделі.
        abortSignal: AbortSignal.any([
          request.signal,
          AbortSignal.timeout(TIMEOUT_MS),
        ]),
      },
    });

    // Платимо за токени навіть тоді, коли відповідь виявилась непридатною — тож рахуємо одразу.
    const usage = response.usageMetadata;
    recordTokens(clientId, usage?.totalTokenCount ?? 0);

    // Промпт заблоковано фільтрами ще до генерації
    const blockReason = response.promptFeedback?.blockReason;
    if (blockReason) {
      return Response.json(
        { error: "Prompt was blocked", reason: blockReason },
        { status: 422 },
      );
    }

    const finishReason = response.candidates?.[0]?.finishReason;
    const text = response.text ?? "";

    // Відповідь порожня (напр. зупинено через SAFETY) — це не 200 OK для UI
    if (!text) {
      return Response.json(
        { error: "Model returned no text", finishReason },
        { status: 502 },
      );
    }

    return Response.json(
      {
        text,
        finishReason, // "STOP" — нормально; "MAX_TOKENS" — відповідь обрізана
        model: response.modelVersion ?? GEMINI_MODEL,
        historyTrimmed: messages.length - kept.length, // UI може показати «старі повідомлення забуто»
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
