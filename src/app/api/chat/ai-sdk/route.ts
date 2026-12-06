// POST /api/chat/ai-sdk — Тема 3: та сама розмова, але на Vercel AI SDK (streamText + useChat).
//
// Порівняйте з /api/chat/stream (Тема 2): там ми вручну писали SSE, таймери, буфер,
// а тут це робить SDK. Наша частина — те, чого SDK не робить: ліміти, валідація,
// обрізка історії, системний промпт на сервері, правильні HTTP-статуси.
//
// Тіло — як шле useChat (DefaultChatTransport): { id, messages: UIMessage[], trigger, messageId }.
// Відповідь:
//   • помилка до старту → звичайний JSON з правильним статусом (429/422/400/5xx);
//   • інакше 200 + UI Message Stream (SSE): start → text-delta… → finish → [DONE].
import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  streamText,
  toUIMessageStream,
  type ToolSet,
} from "ai";
import {
  chatModel,
  classifyAiError,
  GEMINI_MODEL,
  parseUiMessages,
  peekFirstChunk,
  toUiMessages,
  type AppUIMessage,
  type ChatMetadata,
} from "@/lib/ai-sdk";
import { SYSTEM_PROMPT } from "@/lib/chat";
import { checkLimits, getClientId, recordTokens } from "@/lib/rate-limit";
import { limitExceededResponse } from "@/lib/rate-limit-response";

export async function POST(request: Request) {
  // 1. Ліміти — до всього, як і раніше.
  const clientId = getClientId(request);
  const limit = checkLimits(clientId);
  if (!limit.ok) return limitExceededResponse(limit);

  // 2. Парсинг і валідація UIMessage[] (білий список ролей і parts).
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = parseUiMessages(body);
  if (!parsed.ok)
    return Response.json({ error: parsed.error }, { status: 422 });
  const { kept, historyTrimmed } = parsed;

  // 3. Облік токенів. onEnd — успіх; onAbort — стоп/таймаут; onError — збій.
  // Рахуємо рівно один раз, що б не сталося.
  let tokensRecorded = false;
  const recordOnce = (tokens: number) => {
    if (tokensRecorded) return;
    tokensRecorded = true;
    recordTokens(clientId, tokens);
  };
  let startError: unknown; // сира помилка — щоб на старті дати їй правильний HTTP-статус

  // 4. Генерація. streamText НЕ треба await-ити і він НЕ кидає — повертає об'єкт одразу.
  const result = streamText({
    model: chatModel,
    instructions: SYSTEM_PROMPT, // лише з сервера (у v7 це `instructions`, раніше `system`)
    messages: await convertToModelMessages(toUiMessages(kept)),
    maxOutputTokens: 2048,
    temperature: 0.7,
    reasoning: "low", // провайдер-незалежний аналог thinkingConfig.thinkingLevel
    // Те, що в Темі 2 було двома setTimeout + resetIdleTimer:
    timeout: { firstChunkMs: 30_000, chunkMs: 15_000 },
    // Клієнт пішов (вкладка, «Стоп») → скасовуємо запит до моделі.
    abortSignal: request.signal,
    // maxRetries: 2 — за замовчуванням: SDK сам повторює збій на старті.

    onEnd({ usage }) {
      recordOnce(usage.totalTokens ?? 0);
    },
    onAbort({ steps }) {
      // ⚠️ Неповний крок, що обірвався, сюди не потрапляє — та сама неточність, що в Темі 2.
      recordOnce(steps.reduce((sum, s) => sum + (s.usage.totalTokens ?? 0), 0));
    },
    onError({ error }) {
      startError ??= error;
      recordOnce(0);
    },
  });

  const metadata = (finish?: Partial<ChatMetadata>): ChatMetadata => ({
    model: GEMINI_MODEL,
    historyTrimmed,
    ...finish,
  });

  // 5. streamText → UI Message Stream (формат, який розуміє useChat).
  const uiStream = toUIMessageStream<ToolSet, AppUIMessage>({
    stream: result.stream,
    // Без onError клієнт отримає "An error occurred." — безпечно, але неінформативно.
    onError: (error) => classifyAiError(error).error,
    // Метадані: на старті — модель і обрізку історії, у фіналі — ще й usage.
    messageMetadata: ({ part }) => {
      if (part.type === "start") return metadata();
      if (part.type === "finish")
        return metadata({
          finishReason: part.finishReason,
          usage: {
            inputTokens: part.totalUsage.inputTokens,
            outputTokens: part.totalUsage.outputTokens,
            reasoningTokens: part.totalUsage.outputTokenDetails.reasoningTokens,
            totalTokens: part.totalUsage.totalTokens,
          },
        });
    },
  });

  // 6. Чекаємо першого змістовного чанка ДО відправки заголовків.
  const { first, stream } = await peekFirstChunk(uiStream);

  if (first.kind === "error") {
    await stream.cancel();
    const { status, error } = classifyAiError(startError);
    return Response.json(
      { error },
      {
        status,
        headers: status === 429 ? { "Retry-After": "10" } : undefined,
      },
    );
  }
  if (first.kind === "abort") {
    await stream.cancel();
    // Клієнт уже пішов — відповідь ніхто не прочитає; інакше це наш firstChunkMs.
    return Response.json(
      { error: "Model request timed out" },
      { status: request.signal.aborted ? 499 : 504 },
    );
  }
  if (first.kind === "empty") {
    await stream.cancel();
    return first.finishReason === "content-filter"
      ? Response.json(
          { error: "Prompt was blocked", reason: "content-filter" },
          { status: 422 },
        )
      : Response.json(
          { error: "Model returned no text", finishReason: first.finishReason },
          { status: 502 },
        );
  }

  // 7. Пішов текст — віддаємо стрім. Заголовки SSE (no-cache, x-accel-buffering,
  // x-vercel-ai-ui-message-stream: v1) SDK ставить сам.
  return createUIMessageStreamResponse({
    stream,
    headers: { "RateLimit-Remaining": String(limit.remaining) },
  });
}
