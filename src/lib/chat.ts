// Спільне для /api/chat і /api/chat/stream: системний промпт, валідація, обрізка історії.
// Обидва роути мають однакові правила — відрізняється лише спосіб віддачі відповіді.
import {
  ThinkingLevel,
  type Content,
  type GenerateContentConfig,
} from "@google/genai";

export type Role = "user" | "model"; // у Gemini роль асистента називається "model"
export type ChatMessage = { role: Role; text: string };
export type ChatBody = { messages: ChatMessage[] };

// Лише на сервері. Поле `system` з тіла запиту не приймається:
// інакше будь-хто через curl міг би замінити інструкції.
export const SYSTEM_PROMPT =
  "Ти — лаконічний помічник у веб-застосунку. Відповідай українською, коротко і по суті.";

export const MAX_MESSAGES = 50;
export const MAX_MESSAGE_CHARS = 4_000; // одне повідомлення довше — це 422
export const MAX_HISTORY_CHARS = 24_000; // історія довша — обрізаємо найстаріше (≈ бюджет input-токенів)

/** Налаштування генерації — однакові для обох режимів, щоб порівняння було чесним. */
export const GENERATION_CONFIG: GenerateContentConfig = {
  systemInstruction: SYSTEM_PROMPT,
  // Увага: у "thinking"-моделях токени роздумів теж входять у цей ліміт.
  maxOutputTokens: 2048,
  // Для чату "роздуми" зазвичай зайві: дешевше, швидше, і бюджет іде на відповідь.
  thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
  temperature: 0.7,
};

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

export function validate(body: unknown): string | null {
  const b = body as ChatBody;
  if (typeof body !== "object" || body === null)
    return "Body must be an object";
  if (!Array.isArray(b.messages) || b.messages.length === 0)
    return "`messages` must be a non-empty array";
  if (b.messages.length > MAX_MESSAGES) return `Max ${MAX_MESSAGES} messages`;
  if (!b.messages.every(isChatMessage))
    return "Each message needs role 'user' | 'model' and non-empty `text`";
  if (b.messages.some((m) => m.text.length > MAX_MESSAGE_CHARS))
    return `Each message must be at most ${MAX_MESSAGE_CHARS} characters`;
  if (b.messages.at(-1)!.role !== "user")
    return "Last message must be from 'user'";
  return null;
}

/**
 * Залишає найновіші повідомлення, що вміщуються в MAX_HISTORY_CHARS.
 * Історія має починатися з "user", тому "model" на початку теж відкидаємо.
 * Символи — грубе наближення токенів; точно рахує ai.models.countTokens,
 * але це ще один мережевий виклик на кожен запит.
 */
export function trimHistory(messages: ChatMessage[]): ChatMessage[] {
  let total = 0;
  let start = messages.length;
  while (
    start > 0 &&
    total + messages[start - 1].text.length <= MAX_HISTORY_CHARS
  ) {
    total += messages[start - 1].text.length;
    start--;
  }
  while (start < messages.length - 1 && messages[start].role !== "user")
    start++;
  return messages.slice(start);
}

/** Наш формат → формат Gemini: { role, parts: [{ text }] } */
export function toContents(messages: ChatMessage[]): Content[] {
  return messages.map((m) => ({ role: m.role, parts: [{ text: m.text }] }));
}

/** Перші два кроки будь-якого чат-роуту: розпарсити тіло і провалідувати. */
export async function parseChatRequest(
  request: Request,
): Promise<
  { ok: true; messages: ChatMessage[] } | { ok: false; response: Response }
> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return {
      ok: false,
      response: Response.json({ error: "Invalid JSON" }, { status: 400 }),
    };
  }
  const error = validate(body);
  if (error)
    return { ok: false, response: Response.json({ error }, { status: 422 }) };
  return { ok: true, messages: (body as ChatBody).messages };
}
