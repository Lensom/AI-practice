// Тема 3 — серверні помічники для роуту на Vercel AI SDK (/api/chat/ai-sdk).
// Імпортуйте лише з server code: тут живе API-ключ. Клієнт може брати звідси лише ТИПИ
// (`import type` стирається при компіляції і не тягне модуль у бандл).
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

// Провайдер за замовчуванням читає GOOGLE_GENERATIVE_AI_API_KEY.
// У нас ключ уже лежить у GEMINI_API_KEY, тож передаємо явно.
export const google = createGoogle({ apiKey: process.env.GEMINI_API_KEY });

/** Модель — просто значення. Замінити провайдера = змінити цей рядок. */
export const chatModel = google(GEMINI_MODEL);
export { GEMINI_MODEL };

// ─── Типи повідомлень ────────────────────────────────────────────────────────

/** Що сервер додає до відповіді асистента (message.metadata на клієнті). */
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
  // Тема 6: поля, які ставить лише КЛІЄНТ (через setMessages) і зберігає в localStorage.
  // Сервер metadata з історії не читає (parseUiMessages бере лише текст), тож довіряти їм не треба.
  /** Чим закінчилась відповідь, якщо не штатно: зупинив користувач / обірвалось (таймаут, мережа). */
  clientState?: "stopped" | "interrupted";
  /** Відгук користувача 👍/👎. */
  feedback?: "up" | "down";
};

/** UIMessage з нашими метаданими — спільний тип для роуту і useChat. */
export type AppUIMessage = UIMessage<ChatMetadata>;

// ─── Валідація тіла від useChat ──────────────────────────────────────────────
//
// DefaultChatTransport шле { id, messages: UIMessage[], trigger, messageId }.
// Це НЕДОВІРЕНИЙ вхід: через curl можна надіслати будь-які ролі й parts.
// Тому ми не передаємо messages у модель як є, а будуємо їх заново з білого списку:
// лише ролі user/assistant і лише текстові частини.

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
    // ⚠️ Головна перевірка: role "system" — валідний UIMessage, але від клієнта його не приймаємо.
    if (m.role !== "user" && m.role !== "assistant")
      return { ok: false, error: "Only 'user' and 'assistant' roles are allowed" };
    if (!Array.isArray(m.parts))
      return { ok: false, error: "Each message needs `parts`" };

    // Інші типи parts (reasoning, step-start, файли, tool-*) мовчки відкидаємо.
    const text = m.parts
      .filter((p) => p?.type === "text" && typeof p.text === "string")
      .map((p) => (p as { text: string }).text)
      .join("");

    // Порожня репліка асистента буває, якщо стрім зупинили до першого слова — просто пропускаємо.
    if (m.role === "assistant" && !text.trim()) continue;
    messages.push({ role: m.role === "assistant" ? "model" : "user", text });
  }

  // Ті самі правила, що в Темах 1–2 (кількість, довжина, остання — від user).
  const error = validate({ messages });
  if (error) return { ok: false, error };

  const kept = trimHistory(messages);
  return { ok: true, kept, historyTrimmed: messages.length - kept.length };
}

/** Назад у формат SDK: текстові UIMessage, з яких convertToModelMessages зробить ModelMessage. */
export function toUiMessages(messages: ChatMessage[]): Omit<UIMessage, "id">[] {
  return messages.map((m) => ({
    role: m.role === "model" ? "assistant" : "user",
    parts: [{ type: "text", text: m.text }],
  }));
}

// ─── Помилки ─────────────────────────────────────────────────────────────────
//
// Аналог toErrorResponse з gemini.ts, але для помилок AI SDK.
// Клієнту — статус і коротка фраза; деталі — лише в серверний лог.

export type ClassifiedError = { status: number; error: string };

export function classifyAiError(err: unknown): ClassifiedError {
  // Після вичерпання ретраїв (maxRetries) SDK загортає останню помилку в RetryError.
  const e = RetryError.isInstance(err) ? err.lastError : err;

  if (LoadAPIKeyError.isInstance(e)) {
    console.error("[ai-sdk] API key missing:", e.message);
    return { status: 500, error: "AI service misconfigured" };
  }

  if (APICallError.isInstance(e)) {
    console.error(`[ai-sdk] APICallError ${e.statusCode}:`, e.message);
    // Особливість Gemini: невалідний ключ — це 400 з reason API_KEY_INVALID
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

  // Помилка, що прийшла ВЖЕ ВСЕРЕДИНІ стріму (HTTP 200 відкрився, а потім провайдер надіслав
  // error-подію: напр. 503 «high demand»). Статус лежить у statusCode — класифікуємо так само.
  if (StreamProviderError.isInstance(e) && typeof e.statusCode === "number") {
    console.error(`[ai-sdk] StreamProviderError ${e.statusCode}:`, e.message);
    if (e.statusCode === 429) return { status: 429, error: "Too many requests, try again later" };
    if (e.statusCode >= 500) return { status: 502, error: "AI service unavailable" };
  }

  console.error("[ai-sdk] Unexpected error:", err);
  return { status: 500, error: "Internal error" };
}

// ─── «Підглянути» перший чанк до відправки заголовків ────────────────────────
//
// streamText лінивий і не кидає: помилка старту (503, 429, таймаут) приходить
// ВСЕРЕДИНІ стріму. Якщо одразу повернути Response, статус буде 200 навіть для 503.
// Тому, як у Темі 2, читаємо стрім до першого змістовного чанка, і лише тоді вирішуємо:
// звичайна JSON-помилка з правильним статусом — чи 200 і стрім.

// Тема 4: "tool-input-start" — теж «зміст». Модель може почати відповідь одразу з виклику
// інструмента, без жодного слова тексту — це НЕ порожня відповідь.
const CONTENT_CHUNKS = new Set<UIMessageChunk["type"]>([
  "text-delta",
  "reasoning-delta",
  "tool-input-start",
]);

export type FirstChunk =
  | { kind: "content" } // пішов текст або виклик tool — стрімимо
  | { kind: "error" } // помилка до першого слова
  | { kind: "abort" } // таймаут firstChunkMs або клієнт пішов
  | { kind: "empty"; finishReason?: FinishReason }; // завершилось без тексту (напр. content-filter)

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

  // Новий стрім: спершу «програємо» вже прочитані чанки, далі — решту з оригіналу.
  const replay = new ReadableStream<T>({
    start(controller) {
      for (const chunk of buffered) controller.enqueue(chunk);
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    // Клієнт закрив з'єднання → скасовуємо оригінал → SDK зупиняє запит до моделі.
    cancel(reason) {
      return reader.cancel(reason);
    },
  });

  return { first, stream: replay };
}

/**
 * Кроки 6–7 будь-якого useChat-роуту: дочекатися першого змістовного чанка і вирішити —
 * JSON-помилка з правильним статусом чи 200 + UI Message Stream.
 * `getStartError` — геттер, бо помилку записує onError у streamText уже під час читання стріму.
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
    // Клієнт уже пішов — відповідь ніхто не прочитає; інакше це наш firstChunkMs.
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

  // Пішов текст або виклик tool — віддаємо стрім. Заголовки SSE
  // (no-cache, x-accel-buffering, x-vercel-ai-ui-message-stream: v1) SDK ставить сам.
  return createUIMessageStreamResponse({ stream, headers: opts.headers });
}
