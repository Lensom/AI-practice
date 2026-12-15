// Topic 5 — the agent loop, written BY HAND.
//
// In Topic 4 the SDK ran the loop: streamText({ stopWhen: isStepCount(5) }).
// Here we do the same ourselves, to see every detail:
//
//   messages = [user]
//   loop:
//     r = generateText({ messages, tools })   ← exactly ONE step: the model + executing its tool calls
//     messages.push(...r.responseMessages)     ← assistant{tool-call} + tool{result}
//     no tool calls?     → stop (the model answered with text)
//     the same calls as the previous step? → stop (a loop)
//     step limit?        → a final step WITHOUT tools (toolChoice: "none")
//
// The model has no state. The agent's whole "memory" is the messages array that WE grow.
// So every next step resends EVERYTHING before it → input tokens grow.
import {
  generateText,
  type LanguageModelUsage,
  type ModelMessage,
  type StepResult,
  type ToolSet,
} from "ai";
import { chatModel } from "./ai-sdk";
import { chatTools, TOOLS_SYSTEM_PROMPT } from "./tools";

export const AGENT_MAX_STEPS = 6;

export const AGENT_SYSTEM_PROMPT = `${TOOLS_SYSTEM_PROMPT}
Ти — агент: розбий задачу на кроки й виконуй їх інструментами по черзі.
Незалежні виклики (напр. погода у двох містах) роби в ОДНОМУ кроці, паралельно.
Коли даних достатньо — дай фінальну відповідь текстом, без зайвих викликів.`;

const FINAL_STEP_HINT =
  "Ліміт кроків вичерпано. Дай найкращу відповідь на основі вже отриманих даних і чесно скажи, чого не вдалося з'ясувати.";

/** Why the loop stopped. The names are deliberately similar to the SDK's `stoppedBy` (see agent.ts). */
export type ManualStopReason =
  | "model" // the model answered without tool calls — the natural end
  | "loop-detected" // repeated the same calls with the same arguments
  | "max-steps"; // hit the limit → forced final step without tools

export type TraceToolCall = {
  toolName: string;
  input: unknown;
  /** Exactly one of the two: output (success) or error (execute threw / invalid input). */
  output?: unknown;
  error?: string;
};

export type TraceStep = {
  step: number;
  /** How many messages went to the model at this step — shows how the context grows. */
  messagesSent: number;
  finishReason: string;
  text: string;
  toolCalls: TraceToolCall[];
  /** cacheRead — how many input tokens were read from cache (Topic 8). */
  usage: { input: number; output: number; total: number; cacheRead: number };
  ms: number;
};

export type AgentTrace = {
  task: string;
  answer: string;
  stoppedBy: ManualStopReason;
  steps: TraceStep[];
  totalTokens: number;
};

type RunOptions = {
  task: string;
  maxSteps?: number;
  abortSignal?: AbortSignal;
  /** Called after EVERY step — so token accounting isn't lost on abort/error. */
  onStepTokens?: (tokens: number) => void;
};

export async function runManualAgentLoop({
  task,
  maxSteps = AGENT_MAX_STEPS,
  abortSignal,
  onStepTokens,
}: RunOptions): Promise<AgentTrace> {
  // ① The agent's state is just this. No sessions, no "model memory".
  const messages: ModelMessage[] = [{ role: "user", content: task }];
  const steps: TraceStep[] = [];
  let previousSignature = "";
  let stoppedBy: ManualStopReason = "max-steps";
  let answer = "";

  for (let step = 0; step < maxSteps; step++) {
    const started = Date.now();
    const messagesSent = messages.length;

    // ② One step. Without stopWhen, generateText = isStepCount(1):
    //    the model generated → the SDK ran execute() for its tool calls → returned everything to us.
    const r = await generateText({
      model: chatModel,
      instructions: AGENT_SYSTEM_PROMPT,
      messages,
      tools: chatTools,
      maxOutputTokens: 2048,
      temperature: 0.3, // an agent needs predictability more than creativity
      reasoning: "low",
      abortSignal,
    });

    // ③ The key line of the loop: append the model's answer and tool results to history.
    //    Without it the model won't see at the next step what it already called — and will call it again.
    messages.push(...r.responseMessages);

    const record = toTraceStep(step, messagesSent, r, Date.now() - started);
    steps.push(record);
    onStepTokens?.(record.usage.total);

    // ④ Exit condition #1: the model asks for no tools → this is the final answer.
    if (r.toolCalls.length === 0) {
      stoppedBy = "model";
      answer = r.text;
      break;
    }

    // ⑤ Exit condition #2: loop detector. If the model calls the same thing twice in a row
    //    with the same arguments — a new result changes nothing, but money is spent.
    const signature = callSignature(r.toolCalls);
    if (signature === previousSignature) {
      stoppedBy = "loop-detected";
      break;
    }
    previousSignature = signature;
  }

  // ⑥ WE cut the loop off (limit or loop), not the model → there is no answer text.
  //    Instead of emptiness — one more step where tools are FORBIDDEN: "summarize what you have".
  if (stoppedBy !== "model") {
    const started = Date.now();
    const messagesSent = messages.length;
    // Topic 8: the "summarize" instruction goes AT THE END of messages, and is NOT appended to instructions.
    // instructions sit at the very start of the prompt: changing them = breaking the cached prefix
    // (system + the whole step history) exactly on the longest request of the loop.
    messages.push({ role: "user", content: FINAL_STEP_HINT });
    const r = await generateText({
      model: chatModel,
      instructions: AGENT_SYSTEM_PROMPT, // the same string as in steps 0…N → the prefix matches
      messages,
      tools: chatTools, // history contains tool calls → the tool descriptions must be present…
      toolChoice: "none", // …but the model can no longer call them
      maxOutputTokens: 1024,
      temperature: 0.3,
      reasoning: "low",
      abortSignal,
    });
    const record = toTraceStep(steps.length, messagesSent, r, Date.now() - started);
    steps.push(record);
    onStepTokens?.(record.usage.total);
    answer = r.text;
  }

  return {
    task,
    answer,
    stoppedBy,
    steps,
    totalTokens: steps.reduce((sum, s) => sum + s.usage.total, 0),
  };
}

// ─── Shared with agent.ts ────────────────────────────────────────────────────

/** A "fingerprint" of a step's calls: the same fingerprint twice in a row = a loop. */
export function callSignature(calls: ReadonlyArray<{ toolName: string; input: unknown }>): string {
  return JSON.stringify(
    calls.map((c) => [c.toolName, c.input]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  );
}

/** The minimum present both in a generateText result and in every agent StepResult. */
type StepLike<TOOLS extends ToolSet> = Pick<StepResult<TOOLS>, "content" | "finishReason" | "text" | "usage">;

export function toTraceStep<TOOLS extends ToolSet>(
  step: number,
  messagesSent: number,
  r: StepLike<TOOLS>,
  ms: number,
): TraceStep {
  // r.content — everything that happened in the step, in order: text, tool-call, tool-result / tool-error.
  // Merge a call and its result into one record by toolCallId.
  const calls = new Map<string, TraceToolCall>();
  for (const part of r.content) {
    if (part.type === "tool-call") {
      calls.set(part.toolCallId, { toolName: part.toolName, input: part.input });
    } else if (part.type === "tool-result") {
      const c = calls.get(part.toolCallId);
      if (c) c.output = part.output;
    } else if (part.type === "tool-error") {
      const c = calls.get(part.toolCallId);
      if (c) c.error = part.error instanceof Error ? part.error.message : String(part.error);
    }
  }

  return {
    step,
    messagesSent,
    finishReason: r.finishReason,
    text: r.text,
    toolCalls: [...calls.values()],
    usage: toUsage(r.usage),
    ms,
  };
}

function toUsage(u: LanguageModelUsage) {
  const input = u.inputTokens ?? 0;
  const output = u.outputTokens ?? 0;
  return {
    input,
    output,
    total: u.totalTokens ?? input + output,
    cacheRead: u.inputTokenDetails.cacheReadTokens ?? 0,
  };
}
