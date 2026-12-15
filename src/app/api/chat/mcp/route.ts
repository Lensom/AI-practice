// POST /api/chat/mcp — Topic 7, step 5: a chat whose tools come from an MCP server.
//
// Compare with /api/chat/tools (Topic 4). Only ONE thing differs: where the tools come from.
//   Topic 4:  tools: chatTools                     — imported from our code, execute() right here;
//   Topic 7:  tools: (await connectMcp()).tools    — tools/list over HTTP, execute() = tools/call.
// The model doesn't see the difference: for it, it's still function calling.
//
// The path of a single tool call:
//   Gemini → tool-call { name: "get_weather", input } → AI SDK validates input (JSON Schema from the server)
//   → the MCP client's execute() → POST /api/mcp { method: "tools/call" } → our McpServer
//   → fetchWeather() → CallToolResult { content: [...] } → back to the model as a tool-result.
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
  // 1. Limits — before any work (and before connecting to MCP).
  const clientId = getClientId(request);
  const limit = checkLimits(clientId);
  if (!limit.ok) return limitExceededResponse(limit);

  // 2. Validation — as in Topic 4: tool parts from history are dropped (the client could forge them).
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = parseUiMessages(body);
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 422 });
  const { kept, historyTrimmed } = parsed;

  // 3. ── Topic 7 ── Connect to the MCP server: handshake + tools/list.
  //    The client lives for exactly one request: open → use → close.
  //    (It can be kept longer, but then you have to handle drops, sessions and list_changed.)
  let mcp;
  try {
    mcp = await connectMcp();
  } catch (err) {
    console.error("[chat/mcp] MCP server unavailable:", err);
    // The alternative is to degrade: answer without tools. We honestly say "unavailable".
    return Response.json({ error: "Tools server unavailable" }, { status: 503 });
  }
  console.log(
    `[chat/mcp] connected to ${mcp.server.name} v${mcp.server.version}`,
    `(protocol ${mcp.server.protocolVersion}), tools:`,
    Object.keys(mcp.tools),
  );

  // The user closed the tab mid-answer — close the MCP connection too.
  request.signal.addEventListener("abort", () => void mcp.close(), { once: true });

  // 4. Token accounting — exactly once (as in Topic 4).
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

    // ── Topic 7 ── the only significant difference from /api/chat/tools.
    tools: mcp.tools,
    stopWhen: isStepCount(MAX_STEPS),
    timeout: {
      firstChunkMs: 30_000,
      chunkMs: 15_000,
      toolMs: 10_000, // now this also includes the network hop to the MCP server, so a bit more than in Topic 4
      totalMs: 90_000,
    },

    onStepEnd({ stepNumber, finishReason, toolCalls, usage }) {
      console.log(
        `[chat/mcp] step ${stepNumber}: ${finishReason}`,
        toolCalls.map((c) => c.toolName),
        `in=${usage.inputTokens} out=${usage.outputTokens}`,
      );
    },
    // Close the MCP client when the model is done (the AI SDK docs recommend onEnd specifically).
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

  // Tool types are unknown at compile time → ToolSet and AppUIMessage (no typed tool-* parts).
  // On the client, MCP tools arrive as parts of type "dynamic-tool".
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
  // Error before the first chunk (respondWithUiStream already cancelled the stream) — be safe.
  if (!response.ok) await mcp.close();
  return response;
}
