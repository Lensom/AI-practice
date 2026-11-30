// POST /api/chat/stream — Тема 2: та сама розмова, але відповідь іде шматками (SSE).
//
// Тіло запиту — як у /api/chat. Відповідь:
//   • помилка ДО старту стріму  → звичайний JSON з правильним статусом (429/422/400/5xx);
//   • інакше 200 + text/event-stream з подіями (див. src/lib/sse.ts):
//       event: delta  data: {"text":"..."}            — шматок тексту, багато разів
//       event: done   data: {finishReason, usage, ...} — успішне завершення, рівно один раз
//       event: error  data: {"error":"..."}            — збій посеред стріму (статус уже 200!)
//
// Головне правило: HTTP-статус відправляється разом із першим байтом і змінити його потім
// неможливо. Тому все, що можна перевірити до старту, перевіряємо до старту.
import type {
  GenerateContentResponse,
  GenerateContentResponseUsageMetadata,
} from "@google/genai";
import {
  GENERATION_CONFIG,
  parseChatRequest,
  toContents,
  trimHistory,
} from "@/lib/chat";
import { GEMINI_MODEL, getGemini, toErrorResponse } from "@/lib/gemini";
import { checkLimits, getClientId, recordTokens } from "@/lib/rate-limit";
import { limitExceededResponse } from "@/lib/rate-limit-response";
import { encodeSse, type StreamEvent } from "@/lib/sse";

// Для стріму «30 с на всю відповідь» — погана метрика: довга відповідь може законно
// генеруватися довше. Натомість два таймаути:
const FIRST_CHUNK_TIMEOUT_MS = 30_000; // скільки чекаємо першого чанка (включно з ретраями SDK)
const IDLE_TIMEOUT_MS = 15_000; // максимальна пауза між чанками — інакше вважаємо, що стрім завис

export async function POST(request: Request) {
  // 1. Ліміти і валідація — як у /api/chat, до будь-яких витрат.
  const clientId = getClientId(request);
  const limit = checkLimits(clientId);
  if (!limit.ok) return limitExceededResponse(limit);

  const parsed = await parseChatRequest(request);
  if (!parsed.ok) return parsed.response;

  const { messages } = parsed;
  const kept = trimHistory(messages);

  // 2. Скасування: клієнт пішов (request.signal) АБО спрацював один із наших таймаутів.
  const timeout = new AbortController();
  const signal = AbortSignal.any([request.signal, timeout.signal]);
  let timer = setTimeout(
    () => abortWithTimeout(timeout),
    FIRST_CHUNK_TIMEOUT_MS,
  );
  const resetIdleTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => abortWithTimeout(timeout), IDLE_TIMEOUT_MS);
  };

  // usageMetadata є в кожному чанку, але це НАРОСТАЮЧИЙ підсумок (17 → 45 → 70 → 91),
  // остаточний — в останньому. Тому перезаписуємо, а не додаємо.
  let usage: GenerateContentResponseUsageMetadata | undefined;
  let tokensRecorded = false;
  const recordOnce = () => {
    if (tokensRecorded) return;
    tokensRecorded = true;
    recordTokens(clientId, usage?.totalTokenCount ?? 0);
  };

  // 3. Старт генерації і ПЕРШИЙ чанк — ще до відправки заголовків.
  // Так помилки на старті (503 від Google, таймаут ретраїв, заблокований промпт)
  // отримують нормальний HTTP-статус, а не 200 + error всередині стріму.
  let iterator: AsyncGenerator<GenerateContentResponse>;
  let first: IteratorResult<GenerateContentResponse>;
  try {
    iterator = await getGemini().models.generateContentStream({
      model: GEMINI_MODEL,
      contents: toContents(kept),
      config: { ...GENERATION_CONFIG, abortSignal: signal },
    });
    first = await iterator.next();
  } catch (err) {
    clearTimeout(timer);
    return toErrorResponse(err);
  }
  resetIdleTimer();

  if (!first.done) usage = first.value.usageMetadata ?? usage;
  const blockReason = first.done
    ? undefined
    : first.value.promptFeedback?.blockReason;
  if (blockReason) {
    clearTimeout(timer);
    recordOnce();
    return Response.json(
      { error: "Prompt was blocked", reason: blockReason },
      { status: 422 },
    );
  }

  // 4. Далі — стрім. Відтепер статус 200 зафіксовано.
  const encoder = new TextEncoder();
  let closed = false;

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (e: StreamEvent) => {
        if (!closed) controller.enqueue(encoder.encode(encodeSse(e)));
      };

      let finishReason: string | undefined;
      let model = GEMINI_MODEL;
      let sentText = false;

      const handle = (chunk: GenerateContentResponse) => {
        usage = chunk.usageMetadata ?? usage;
        model = chunk.modelVersion ?? model;
        finishReason = chunk.candidates?.[0]?.finishReason ?? finishReason;
        const text = chunk.text;
        if (text) {
          sentText = true;
          send({ event: "delta", data: { text } });
        }
      };

      try {
        if (!first.done) handle(first.value);
        for (
          let next = await iterator.next();
          !next.done;
          next = await iterator.next()
        ) {
          resetIdleTimer();
          handle(next.value);
        }

        if (!sentText) {
          // Напр. finishReason: "SAFETY" одразу — тексту немає.
          send({
            event: "error",
            data: { error: "Model returned no text", finishReason },
          });
        } else {
          send({
            event: "done",
            data: {
              finishReason, // "STOP" — нормально; "MAX_TOKENS"/"SAFETY" — відповідь обірвана
              model,
              historyTrimmed: messages.length - kept.length,
              usage: {
                inputTokens: usage?.promptTokenCount,
                outputTokens: usage?.candidatesTokenCount,
                thinkingTokens: usage?.thoughtsTokenCount,
              },
            },
          });
        }
      } catch (err) {
        // Збій посеред стріму: перетворюємо на ту саму коротку безпечну фразу, що й у /api/chat,
        // але передаємо подією, бо змінити статус уже неможливо.
        const { error } = (await toErrorResponse(err).json()) as {
          error: string;
        };
        send({ event: "error", data: { error } });
      } finally {
        clearTimeout(timer);
        // ⚠️ Якщо стрім обірвався, usage може бути неповним або відсутнім — частина
        // витрачених токенів не потрапить у бюджет. Компроміс: точних цифр Google тут не дає.
        recordOnce();
        if (!closed) {
          closed = true;
          controller.close();
        }
      }
    },

    // Клієнт закрив з'єднання (вкладка, кнопка «Стоп») — зупиняємо генерацію,
    // щоб не платити за текст, який ніхто не прочитає.
    cancel() {
      closed = true;
      timeout.abort();
    },
  });

  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      // no-transform: проксі/CDN не мають стискати чи буферизувати потік
      "Cache-Control": "no-cache, no-transform",
      // Nginx за замовчуванням буферизує відповіді — тоді «стрім» приходить одним шматком
      "X-Accel-Buffering": "no",
      "RateLimit-Remaining": String(limit.remaining),
    },
  });
}

function abortWithTimeout(c: AbortController) {
  c.abort(new DOMException("Model stream timed out", "TimeoutError"));
}
