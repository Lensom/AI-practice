// POST /api/chat/mcp — Тема 7, крок 5: чат, у якого інструменти приходять з MCP-сервера.
//
// Порівняйте з /api/chat/tools (Тема 4). Відрізняється лише ОДНЕ: звідки взялися tools.
//   Тема 4:  tools: chatTools                      — імпорт з нашого коду, execute() тут же;
//   Тема 7:  tools: (await connectMcp()).tools     — tools/list по HTTP, execute() = tools/call.
// Модель різниці не бачить: для неї це все одно function calling.
//
// Шлях одного виклику інструмента:
//   Gemini → tool-call { name: "get_weather", input } → AI SDK валідує input (JSON Schema з сервера)
//   → execute() MCP-клієнта → POST /api/mcp { method: "tools/call" } → наш McpServer
//   → fetchWeather() → CallToolResult { content: [...] } → назад моделі як tool-result.
import { convertToModelMessages, isStepCount, streamText, toUIMessageStream, type ToolSet } from "ai";
import {
  chatModel,
  classifyAiError,
  GEMINI_MODEL,
  parseUiMessages,
  respondWithUiStream,
  toUiMessages,
  type AppUIMessage,
  type ChatMetadata,
} from "@/lib/ai-sdk";
import { connectMcp } from "@/lib/mcp-client";
import { checkLimits, getClientId, recordTokens } from "@/lib/rate-limit";
import { limitExceededResponse } from "@/lib/rate-limit-response";
import { MAX_STEPS, TOOLS_SYSTEM_PROMPT } from "@/lib/tools";

export async function POST(request: Request) {
  // 1. Ліміти — до будь-якої роботи (і до підключення до MCP).
  const clientId = getClientId(request);
  const limit = checkLimits(clientId);
  if (!limit.ok) return limitExceededResponse(limit);

  // 2. Валідація — як у Темі 4: tool-частини з історії відкидаються (клієнт міг їх підробити).
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = parseUiMessages(body);
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 422 });
  const { kept, historyTrimmed } = parsed;

  // 3. ── Тема 7 ── Підключення до MCP-сервера: handshake + tools/list.
  //    Клієнт живе рівно один запит: відкрили → використали → закрили.
  //    (Можна тримати довго, але тоді треба стежити за обривами, сесіями й list_changed.)
  let mcp;
  try {
    mcp = await connectMcp();
  } catch (err) {
    console.error("[chat/mcp] MCP server unavailable:", err);
    // Альтернатива — деградувати: відповідати без інструментів. Ми чесно кажемо «недоступно».
    return Response.json({ error: "Tools server unavailable" }, { status: 503 });
  }
  console.log(
    `[chat/mcp] connected to ${mcp.server.name} v${mcp.server.version}`,
    `(protocol ${mcp.server.protocolVersion}), tools:`,
    Object.keys(mcp.tools),
  );

  // Користувач закрив вкладку посеред відповіді — теж закриваємо MCP-з'єднання.
  request.signal.addEventListener("abort", () => void mcp.close(), { once: true });

  // 4. Облік токенів — рівно один раз (як у Темі 4).
  let tokensRecorded = false;
  const recordOnce = (tokens: number) => {
    if (tokensRecorded) return;
    tokensRecorded = true;
    recordTokens(clientId, tokens);
  };
  let startError: unknown;

  const result = streamText({
    model: chatModel,
    instructions: TOOLS_SYSTEM_PROMPT,
    messages: await convertToModelMessages(toUiMessages(kept)),
    maxOutputTokens: 2048,
    temperature: 0.7,
    reasoning: "low",
    abortSignal: request.signal,

    // ── Тема 7 ── єдина суттєва відмінність від /api/chat/tools.
    tools: mcp.tools,
    stopWhen: isStepCount(MAX_STEPS),
    timeout: {
      firstChunkMs: 30_000,
      chunkMs: 15_000,
      toolMs: 10_000, // тепер це ще й мережа до MCP-сервера, тож трохи більше, ніж у Темі 4
      totalMs: 90_000,
    },

    onStepEnd({ stepNumber, finishReason, toolCalls, usage }) {
      console.log(
        `[chat/mcp] step ${stepNumber}: ${finishReason}`,
        toolCalls.map((c) => c.toolName),
        `in=${usage.inputTokens} out=${usage.outputTokens}`,
      );
    },
    // Закриваємо MCP-клієнта, коли модель закінчила (документація AI SDK радить саме onEnd).
    async onEnd({ usage }) {
      recordOnce(usage.totalTokens ?? 0);
      await mcp.close();
    },
    async onAbort({ steps }) {
      recordOnce(steps.reduce((sum, s) => sum + (s.usage.totalTokens ?? 0), 0));
      await mcp.close();
    },
    async onError({ error }) {
      startError ??= error;
      recordOnce(0);
      await mcp.close();
    },
  });

  const metadata = (finish?: Partial<ChatMetadata>): ChatMetadata => ({
    model: GEMINI_MODEL,
    historyTrimmed,
    ...finish,
  });

  // Типи інструментів невідомі під час компіляції → ToolSet і AppUIMessage (без типізованих tool-*).
  // На клієнті MCP-інструменти приходять як parts типу "dynamic-tool".
  const uiStream = toUIMessageStream<ToolSet, AppUIMessage>({
    stream: result.stream,
    onError: (error) => classifyAiError(error).error,
    redactToolErrors: false,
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

  const response = await respondWithUiStream(uiStream, {
    signal: request.signal,
    getStartError: () => startError,
    headers: { "RateLimit-Remaining": String(limit.remaining) },
  });
  // Помилка до першого чанка (respondWithUiStream уже скасував стрім) — підстраховуємось.
  if (!response.ok) await mcp.close();
  return response;
}
