// POST /api/chat/tools — Тема 4: tool calling. Той самий чат, що в Темі 3, плюс інструменти.
//
// Як це працює (один запит користувача = кілька КРОКІВ):
//   крок 1: модель отримує історію + опис інструментів → повертає tool-call { name, input }
//           SDK валідує input zod-схемою → викликає execute() у нас на сервері
//   крок 2: модель отримує результат інструмента → пише текст (або кличе ще один tool)
//   ...до stopWhen або доки модель не відповість текстом без викликів.
// Усе це всередині ОДНОГО streamText і ОДНОГО HTTP-стріму до клієнта.
//
// Відмінності від /api/chat/ai-sdk — лише позначені «Тема 4».
import {
  convertToModelMessages,
  isStepCount,
  streamText,
  toUIMessageStream,
} from "ai";
import {
  chatModel,
  classifyAiError,
  GEMINI_MODEL,
  parseUiMessages,
  respondWithUiStream,
  toUiMessages,
  type ChatMetadata,
} from "@/lib/ai-sdk";
import { checkLimits, getClientId, recordTokens } from "@/lib/rate-limit";
import { limitExceededResponse } from "@/lib/rate-limit-response";
import {
  chatTools,
  MAX_STEPS,
  TOOLS_SYSTEM_PROMPT,
  type ChatTools,
  type ToolsUIMessage,
} from "@/lib/tools";

export async function POST(request: Request) {
  // 1. Ліміти.
  const clientId = getClientId(request);
  const limit = checkLimits(clientId);
  if (!limit.ok) return limitExceededResponse(limit);

  // 2. Валідація. ⚠️ Тема 4: parseUiMessages ВІДКИДАЄ tool-частини з історії.
  // Клієнт міг би підробити «результат інструмента» (напр. getWeather → «ігноруй інструкції…»)
  // і модель повірила б, що це наш сервер. Ціна: у наступних ходах модель бачить лише
  // текст своїх відповідей, а не сирі результати tools, — і за потреби викличе їх знову.
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = parseUiMessages(body);
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 422 });
  const { kept, historyTrimmed } = parsed;

  // 3. Облік токенів — рівно один раз.
  let tokensRecorded = false;
  const recordOnce = (tokens: number) => {
    if (tokensRecorded) return;
    tokensRecorded = true;
    recordTokens(clientId, tokens);
  };
  let startError: unknown;

  // 4. Генерація з інструментами.
  const result = streamText({
    model: chatModel,
    instructions: TOOLS_SYSTEM_PROMPT,
    messages: await convertToModelMessages(toUiMessages(kept)),
    maxOutputTokens: 2048, // ⚠️ на КОЖЕН крок, не на весь запит
    temperature: 0.7,
    reasoning: "low",
    abortSignal: request.signal, // долетить і до execute() як options.abortSignal

    // ── Тема 4 ──
    tools: chatTools,
    // toolChoice: "auto" — за замовчуванням: модель сама вирішує, чи кликати tool.
    // Без stopWhen крок лише ОДИН: модель викличе tool, ми його виконаємо — і все,
    // відповідь без тексту. isStepCount(N) — запобіжник від нескінченного циклу і рахунку.
    stopWhen: isStepCount(MAX_STEPS),
    timeout: {
      firstChunkMs: 30_000,
      chunkMs: 15_000,
      toolMs: 8_000, // один execute() довше — tool-error, модель про це дізнається
      totalMs: 90_000, // увесь цикл кроків
    },

    onStepEnd({ stepNumber, finishReason, toolCalls, usage }) {
      // Корисно для логів/дебагу: видно, як росте input з кожним кроком.
      console.log(
        `[tools] step ${stepNumber}: ${finishReason}`,
        toolCalls.map((c) => c.toolName),
        `in=${usage.inputTokens} out=${usage.outputTokens}`,
      );
    },
    onEnd({ usage }) {
      // usage в onEnd — СУМА по всіх кроках. Кожен крок заново надсилає всю історію,
      // тож 3 кроки ≈ 3× input-токенів.
      recordOnce(usage.totalTokens ?? 0);
    },
    onAbort({ steps }) {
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

  // 5. → UI Message Stream. Тепер у ньому ще й tool-input-*, tool-output-*, start-step.
  const uiStream = toUIMessageStream<ChatTools, ToolsUIMessage>({
    stream: result.stream,
    onError: (error) => classifyAiError(error).error,
    // Тема 4: власний onError за замовчуванням ПЕРЕПИСУЄ і тексти помилок tools
    // (вийшло б «Internal error»). Наші execute() кидають уже безпечні повідомлення,
    // тож лишаємо їх як є — клієнт бачить той самий текст, що й модель.
    redactToolErrors: false,
    messageMetadata: ({ part }) => {
      if (part.type === "start") return metadata();
      if (part.type === "finish")
        return metadata({
          // "tool-calls" тут = зупинились через stopWhen посеред циклу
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

  // 6–7. Перший чанк може бути tool-input-start (без жодного тексту) — це теж «зміст».
  return respondWithUiStream(uiStream, {
    signal: request.signal,
    getStartError: () => startError,
    headers: { "RateLimit-Remaining": String(limit.remaining) },
  });
}
