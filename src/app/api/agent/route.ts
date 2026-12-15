// POST /api/agent — Тема 5, крок 3: ToolLoopAgent зі СТРІМІНГОМ для сторінки /agent (useChat).
//
// Порівняно з /api/chat/tools (Тема 4) змінилось небагато, і це головна думка:
//   streamText({ model, tools, stopWhen, ... })  →  agent.stream({ messages })
// Уся конфігурація циклу (tools, stopWhen, prepareStep, toolChoice) живе в агенті (lib/agent.ts),
// а роут відповідає лише за HTTP: ліміти, валідацію, облік токенів, формат відповіді.
//
// Нове тут: metadata після КОЖНОГО кроку (stepStats) — щоб UI показував токени й
// «примусовість» кроку ще під час роботи агента, а не лише в кінці.
import { convertToModelMessages, toUIMessageStream, type UIMessage } from "ai";
import {
  classifyAiError,
  GEMINI_MODEL,
  parseUiMessages,
  respondWithUiStream,
  toUiMessages,
} from "@/lib/ai-sdk";
import {
  agent,
  forceFinalReason,
  type AgentMetadata,
  type AgentStepStat,
  type AgentTools,
  type AgentUIMessage,
  type StepSummary,
} from "@/lib/agent";
import { checkLimits, getClientId, recordTokens } from "@/lib/rate-limit";
import { limitExceededResponse } from "@/lib/rate-limit-response";

export async function POST(request: Request) {
  // 1. Ліміти.
  const clientId = getClientId(request);
  const limit = checkLimits(clientId);
  if (!limit.ok) return limitExceededResponse(limit);

  // 2. Валідація.
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = parseUiMessages(finalAnswersToText(body));
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 422 });
  const { kept, historyTrimmed } = parsed;

  // 3. Стан одного запуску — у замиканні роуту, НЕ в агенті (агент спільний для всіх запитів).
  let startError: unknown;
  const steps: StepSummary[] = []; // завершені кроки, зібрані з частин стріму
  let current: StepSummary["toolCalls"][number][] = []; // tool-calls поточного кроку
  const stepStats: AgentStepStat[] = [];

  // 4. Запуск. agent.stream — async: повертає результат зі стрімом (як streamText).
  const result = await agent.stream({
    messages: await convertToModelMessages(toUiMessages(kept)),
    abortSignal: request.signal,
    timeout: { firstChunkMs: 30_000, chunkMs: 15_000, toolMs: 8_000, totalMs: 120_000 },
    // Облік ПОКРОКОВО: abort на кроці 4 — кроки 0–3 вже записані. Не треба onAbort/recordOnce.
    onStepEnd: ({ usage }) => recordTokens(clientId, usage.totalTokens ?? 0),
  });

  const metadata = (extra?: Partial<AgentMetadata>): AgentMetadata => ({
    model: GEMINI_MODEL,
    historyTrimmed,
    ...extra,
  });

  // 5. → UI Message Stream. messageMetadata бачить КОЖНУ частину стріму по черзі.
  const uiStream = toUIMessageStream<AgentTools, AgentUIMessage>({
    stream: result.stream,
    onError: (error) => {
      startError ??= error; // для respondWithUiStream: помилка до першого чанка → JSON зі статусом
      return classifyAiError(error).error;
    },
    redactToolErrors: false, // як у Темі 4: тексти помилок наших tools уже безпечні
    messageMetadata: ({ part }) => {
      if (part.type === "start") return metadata();

      if (part.type === "tool-call") {
        current.push({ toolName: part.toolName, input: part.input });
        return;
      }

      if (part.type === "finish-step") {
        // Та сама чиста функція, що й у prepareStep: «чи був цей крок примусовим фіналом?»
        const forced = forceFinalReason(steps.length, steps);
        steps.push({ usage: part.usage, toolCalls: current });
        current = [];
        stepStats.push({
          tokens: part.usage.totalTokens ?? 0,
          cachedTokens: part.usage.inputTokenDetails.cacheReadTokens ?? 0,
          forced,
        });
        // Знімок масиву цілком: на клієнті metadata зливається, тож новий знімок покриває старий.
        return metadata({ stepStats: [...stepStats] });
      }

      if (part.type === "finish")
        return metadata({
          stepStats: [...stepStats],
          finishReason: part.finishReason,
          // Тема 5: чому зупинився ЦИКЛ, а не лише останній виклик моделі.
          stoppedBy: part.stoppedBy,
          usage: {
            inputTokens: part.totalUsage.inputTokens,
            outputTokens: part.totalUsage.outputTokens,
            reasoningTokens: part.totalUsage.outputTokenDetails.reasoningTokens,
            totalTokens: part.totalUsage.totalTokens,
          },
        });
    },
  });

  // 6–7. Як у Темі 4: перший змістовний чанк — tool-input-start (агент завжди починає з tool).
  return respondWithUiStream(uiStream, {
    signal: request.signal,
    getStartError: () => startError,
    headers: { "RateLimit-Remaining": String(limit.remaining) },
  });
}

/**
 * Агент відповідає НЕ текстом, а викликом finalAnswer. parseUiMessages (Тема 4) викидає всі
 * tool-частини з історії — і модель не побачила б власних минулих відповідей.
 * Тому перед валідацією перетворюємо tool-finalAnswer → text з полем answer.
 * Безпека не гірша, ніж була: клієнт і так може надіслати будь-який «текст асистента»,
 * а сирих результатів інших tools (де міг би бути підроблений «вихід сервера») ми не пропускаємо.
 */
function finalAnswersToText(body: unknown): unknown {
  const messages = (body as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(messages)) return body;
  return {
    messages: messages.map((m: Partial<UIMessage>) =>
      m?.role === "assistant" && Array.isArray(m.parts)
        ? {
            ...m,
            parts: m.parts.map((p) => {
              const answer = (p as { type?: unknown; input?: { answer?: unknown } })?.input?.answer;
              return p?.type === "tool-finalAnswer" && typeof answer === "string"
                ? { type: "text", text: answer }
                : p;
            }),
          }
        : m,
    ),
  };
}
