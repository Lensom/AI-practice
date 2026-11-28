// POST /api/chat — Тема 1: один запит до Gemini без стрімінгу.
//
// Тіло запиту:
// {
//   "messages": [{ "role": "user", "text": "Привіт" }, { "role": "model", "text": "..." }, ...]
// }
//
// API моделі stateless: історію діалогу клієнт щоразу надсилає повністю.
// Усе, що приходить від клієнта, — недовірене: системний промпт живе лише тут,
// довжина обмежена, частота запитів і токени — лімітовані на клієнта.
import { ThinkingLevel, type Content } from "@google/genai";
import { GEMINI_MODEL, getGemini, toErrorResponse } from "@/lib/gemini";
import { checkLimits, getClientId, recordTokens } from "@/lib/rate-limit";

type Role = "user" | "model"; // у Gemini роль асистента називається "model"
type ChatMessage = { role: Role; text: string };
type ChatBody = { messages: ChatMessage[] };

// Лише на сервері. Поле `system` з тіла запиту більше не приймається:
// інакше будь-хто через curl міг би замінити інструкції.
const SYSTEM_PROMPT =
  "Ти — лаконічний помічник у веб-застосунку. Відповідай українською, коротко і по суті.";

const MAX_MESSAGES = 50;
const MAX_MESSAGE_CHARS = 4_000; // одне повідомлення довше — це 422
const MAX_HISTORY_CHARS = 24_000; // історія довша — обрізаємо найстаріше (≈ бюджет input-токенів)
const TIMEOUT_MS = 30_000;

function isChatMessage(v: unknown): v is ChatMessage {
  const m = v as ChatMessage;
  return (
    typeof v === "object" &&
    v !== null &&
    (m.role === "user" || m.role === "model") &&
    typeof m.text === "string" &&
    m.text.trim().length > 0
  );
}

function validate(body: unknown): string | null {
  const b = body as ChatBody;
  if (typeof body !== "object" || body === null) return "Body must be an object";
  if (!Array.isArray(b.messages) || b.messages.length === 0)
    return "`messages` must be a non-empty array";
  if (b.messages.length > MAX_MESSAGES) return `Max ${MAX_MESSAGES} messages`;
  if (!b.messages.every(isChatMessage))
    return "Each message needs role 'user' | 'model' and non-empty `text`";
  if (b.messages.some((m) => m.text.length > MAX_MESSAGE_CHARS))
    return `Each message must be at most ${MAX_MESSAGE_CHARS} characters`;
  if (b.messages.at(-1)!.role !== "user") return "Last message must be from 'user'";
  return null;
}

/**
 * Залишає найновіші повідомлення, що вміщуються в MAX_HISTORY_CHARS.
 * Історія має починатися з "user", тому "model" на початку теж відкидаємо.
 * Символи — грубе наближення токенів; точно рахує ai.models.countTokens,
 * але це ще один мережевий виклик на кожен запит.
 */
function trimHistory(messages: ChatMessage[]): ChatMessage[] {
  let total = 0;
  let start = messages.length;
  while (start > 0 && total + messages[start - 1].text.length <= MAX_HISTORY_CHARS) {
    total += messages[start - 1].text.length;
    start--;
  }
  while (start < messages.length - 1 && messages[start].role !== "user") start++;
  return messages.slice(start);
}

export async function POST(request: Request) {
  // 1. Ліміти — найпершими: відмова має бути дешевою, ще до парсингу тіла.
  const clientId = getClientId(request);
  const limit = checkLimits(clientId);
  if (!limit.ok) {
    const error =
      limit.reason === "rate"
        ? "Too many requests, try again later"
        : "Daily usage limit reached, try again tomorrow";
    return Response.json(
      { error, reason: limit.reason, retryAfterSec: limit.retryAfterSec },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSec) } },
    );
  }

  // 2. Парсинг і валідація
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const validationError = validate(body);
  if (validationError) return Response.json({ error: validationError }, { status: 422 });

  const { messages } = body as ChatBody;
  const kept = trimHistory(messages);

  // Наш формат → формат Gemini: { role, parts: [{ text }] }
  const contents: Content[] = kept.map((m) => ({ role: m.role, parts: [{ text: m.text }] }));

  // 3. Виклик моделі
  try {
    const response = await getGemini().models.generateContent({
      model: GEMINI_MODEL,
      contents,
      config: {
        systemInstruction: SYSTEM_PROMPT,
        // Увага: у "thinking"-моделях токени роздумів теж входять у цей ліміт.
        maxOutputTokens: 2048,
        // Для чату "роздуми" зазвичай зайві: дешевше, швидше, і бюджет іде на відповідь.
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        temperature: 0.7,
        // Таймаут: якщо клієнт закрив з'єднання АБО минуло 30с — скасовуємо запит до моделі.
        abortSignal: AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)]),
      },
    });

    // Платимо за токени навіть тоді, коли відповідь виявилась непридатною — тож рахуємо одразу.
    const usage = response.usageMetadata;
    recordTokens(clientId, usage?.totalTokenCount ?? 0);

    // Промпт заблоковано фільтрами ще до генерації
    const blockReason = response.promptFeedback?.blockReason;
    if (blockReason) {
      return Response.json({ error: "Prompt was blocked", reason: blockReason }, { status: 422 });
    }

    const finishReason = response.candidates?.[0]?.finishReason;
    const text = response.text ?? "";

    // Відповідь порожня (напр. зупинено через SAFETY) — це не 200 OK для UI
    if (!text) {
      return Response.json({ error: "Model returned no text", finishReason }, { status: 502 });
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
