// Shared by /api/chat and /api/chat/stream: system prompt, validation, history trimming.
// Both routes have the same rules — only the way the answer is delivered differs.
import {
  ThinkingLevel,
  type Content,
  type GenerateContentConfig,
} from "@google/genai";

export type Role = "user" | "model"; // in Gemini the assistant role is called "model"
export type ChatMessage = { role: Role; text: string };
export type ChatBody = { messages: ChatMessage[] };

// Server-only. A `system` field in the request body is not accepted:
// otherwise anyone could replace the instructions via curl.
export const SYSTEM_PROMPT =
  "Ти — лаконічний помічник у веб-застосунку. Відповідай українською, коротко і по суті.";

export const MAX_MESSAGES = 50;
export const MAX_MESSAGE_CHARS = 4_000; // a single longer message → 422
export const MAX_HISTORY_CHARS = 24_000; // longer history — trim the oldest (≈ input-token budget)

/** Generation settings — the same for both modes, so the comparison is fair. */
export const GENERATION_CONFIG: GenerateContentConfig = {
  systemInstruction: SYSTEM_PROMPT,
  // Note: in "thinking" models the thinking tokens also count toward this limit.
  maxOutputTokens: 2048,
  // For a chat, "thinking" is usually unnecessary: cheaper, faster, and the budget goes to the answer.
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
 * Keeps the newest messages that fit into MAX_HISTORY_CHARS.
 * History must start with "user", so a leading "model" is dropped too.
 * Characters are a rough approximation of tokens; ai.models.countTokens counts exactly,
 * but that's one more network call per request.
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

/** Our format → Gemini format: { role, parts: [{ text }] } */
export function toContents(messages: ChatMessage[]): Content[] {
  return messages.map((m) => ({ role: m.role, parts: [{ text: m.text }] }));
}

/** The first two steps of any chat route: parse the body and validate it. */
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
