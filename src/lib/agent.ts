// Topic 5, step 2 — the same agent, but the SDK runs the loop: ToolLoopAgent.
//
// Compare with agent-loop.ts — every manual detail has its own "lever" here:
//
//   manual loop (agent-loop.ts)              ToolLoopAgent (here)
//   ───────────────────────────────────────  ───────────────────────────────────────────
//   for (step < maxSteps)                    stopWhen: isStepCount(AGENT_MAX_STEPS)
//   if (toolCalls.length === 0) break        toolChoice "required" + hasToolCall("finalAnswer")
//   loop detector → break                    prepareStep → force finalAnswer
//   final step with toolChoice "none"        prepareStep → toolChoice: finalAnswer
//   messages.push(...responseMessages)       the SDK does it itself
//   onStepTokens after every step            onStepEnd
//
// New compared to the manual loop:
//   • finalAnswer is a "tool final". The answer arrives STRUCTURED (a zod schema) rather than as free
//     text, and stopping is explicit: the agent itself says "I'm done".
//   • Token budget — a custom StopCondition (hard limit) + a soft threshold in prepareStep.
import {
  hasToolCall,
  isStepCount,
  tool,
  ToolLoopAgent,
  type InferAgentUIMessage,
  type StopCondition,
  type StoppedBy,
} from "ai";
import { z } from "zod";
import { chatModel, type ChatMetadata } from "./ai-sdk";
import { AGENT_MAX_STEPS, AGENT_SYSTEM_PROMPT, callSignature, toTraceStep, type TraceStep } from "./agent-loop";
import { chatTools } from "./tools";

// ─── 1. Tool final ───────────────────────────────────────────────────────────

const finalAnswerSchema = z.object({
  answer: z.string().min(1).max(2000).describe("Відповідь користувачу українською, коротко"),
  facts: z
    .array(z.object({ label: z.string().max(80), value: z.string().max(200) }))
    .max(10)
    .describe("Ключові факти й числа з результатів інструментів, на яких ґрунтується відповідь"),
  confidence: z.enum(["high", "medium", "low"]).describe("Наскільки повно вдалося виконати задачу"),
  unresolved: z.array(z.string().max(200)).max(5).optional().describe("Що не вдалося з'ясувати"),
});
export type FinalAnswer = z.infer<typeof finalAnswerSchema>;

export const finalAnswer = tool({
  description:
    "Фінальна відповідь користувачу. Виклич РІВНО ОДИН раз — коли даних достатньо " +
    "або коли зібрати їх неможливо. Після цього виклику агент зупиняється.",
  inputSchema: finalAnswerSchema,
  // execute exists only so that history has a tool-result (the protocol requires a call → result pair).
  // It's not what stops the loop — hasToolCall("finalAnswer") in stopWhen does.
  // Without execute the loop would stop too, but with stoppedBy "tool-without-execute" — that's the
  // "the client/a human will provide the result" pattern, not "the agent is done".
  execute: async () => ({ delivered: true }),
});

export const agentTools = { ...chatTools, finalAnswer };
export type AgentTools = typeof agentTools;

// ─── 2. Budget ───────────────────────────────────────────────────────────────

/** Hard limit per agent run: exceeded — the loop is cut off, even without an answer. */
export const AGENT_TOKEN_BUDGET = 8_000;
/** Soft threshold: after it the agent still has room to give finalAnswer within the hard limit. */
export const AGENT_SOFT_BUDGET = 6_000;

/** The minimum about a step needed for decisions. StepResult fits; so does what the route
 *  assembles itself from stream parts (see /api/agent). */
export type StepSummary = {
  usage: { totalTokens?: number };
  toolCalls: ReadonlyArray<{ toolName: string; input: unknown }>;
};

const usedTokens = (steps: ReadonlyArray<StepSummary>) =>
  steps.reduce((sum, s) => sum + (s.usage.totalTokens ?? 0), 0);

/** A custom stop condition. The SDK checks stopWhen AFTER every step with tool calls. */
export const isTokenBudgetExceeded =
  (budget: number): StopCondition<AgentTools> =>
  ({ steps }) =>
    usedTokens(steps) >= budget;

// ─── 3. Why we must finish now ───────────────────────────────────────────────

export type ForceReason = "step-limit" | "budget" | "loop";

/**
 * A pure function: decides from the step history whether it's time to force the agent to answer.
 * Used both in prepareStep (before a step) and in the trace (to show why a step was forced).
 */
export function forceFinalReason(
  stepNumber: number,
  steps: ReadonlyArray<StepSummary>,
): ForceReason | null {
  if (stepNumber >= AGENT_MAX_STEPS - 1) return "step-limit"; // the last allowed step
  if (usedTokens(steps) >= AGENT_SOFT_BUDGET) return "budget";
  const [prev, last] = steps.slice(-2);
  if (prev && last?.toolCalls.length && callSignature(last.toolCalls) === callSignature(prev.toolCalls))
    return "loop";
  return null;
}

const FORCE_HINT: Record<ForceReason, string> = {
  "step-limit": "Ліміт кроків вичерпано.",
  budget: "Бюджет токенів майже вичерпано.",
  loop: "Ти повторюєш ті самі виклики — нових даних вони не дадуть.",
};

// ─── 4. The agent itself ─────────────────────────────────────────────────────
// One instance per module: stateless configuration. Everything about a specific run
// (abortSignal, token accounting) is passed to generate()/stream().

export const AGENT_INSTRUCTIONS = `${AGENT_SYSTEM_PROMPT}
Ти НЕ можеш відповідати звичайним текстом — лише інструментами.
Коли готовий відповісти — виклич finalAnswer: answer, facts (числа з результатів інструментів), confidence.`;

export const agent = new ToolLoopAgent({
  model: chatModel,
  instructions: AGENT_INSTRUCTIONS,
  tools: agentTools,
  temperature: 0.3,
  maxOutputTokens: 2048,
  reasoning: "low",

  // At every step the model MUST call some tool. So it can't answer "just with text" —
  // its only way out of the loop is finalAnswer. This makes the final explicit and structured.
  toolChoice: "required",

  // Array = OR: stop as soon as any condition fires.
  stopWhen: [
    isStepCount(AGENT_MAX_STEPS), // a safety net (ToolLoopAgent's default is 20, too many for us)
    hasToolCall("finalAnswer"), // the normal final
    isTokenBudgetExceeded(AGENT_TOKEN_BUDGET), // the emergency final
  ],

  // Runs BEFORE every step. What it returns applies only to this step (except instructions/messages).
  prepareStep: ({ stepNumber, steps, messages }) => {
    const reason = forceFinalReason(stepNumber, steps);
    if (!reason) return {}; // a regular step: all tools, toolChoice "required"

    // Forced final: the model must call finalAnswer specifically.
    // The counterpart of step ⑥ of the manual loop (toolChoice "none"), but the answer is structured.
    //
    // Topic 8 (prompt caching): DON'T TOUCH THE PREFIX.
    //   ✗ instructions: `${AGENT_INSTRUCTIONS}\n…` — changes the start of the prompt → the cache is lost entirely;
    //   ✗ activeTools: ["finalAnswer"] — changes the set of tool descriptions, which also comes first;
    //   ✓ toolChoice — a constraint on the model's OUTPUT (what it may generate), not on the tool descriptions;
    //     whether it affects the cache for a given provider — check cacheRead in the trace;
    //   ✓ the instruction — as a new user message AT THE END. A messages override in prepareStep
    //     persists for later steps, but this is the last step anyway.
    return {
      toolChoice: { type: "tool", toolName: "finalAnswer" },
      messages: [
        ...messages,
        {
          role: "user",
          content: `${FORCE_HINT[reason]} Виклич finalAnswer з тим, що вже маєш; у unresolved чесно перелічи, чого не з'ясовано.`,
        },
      ],
    };
  },
});

// ─── Types for the streaming /api/agent and the /agent page ──────────────────

/** cachedTokens — the step's input tokens read from cache (Topic 8). */
export type AgentStepStat = { tokens: number; cachedTokens: number; forced: ForceReason | null };

/** Assistant message metadata: the same as in the chat + information about the loop. */
export type AgentMetadata = ChatMetadata & {
  stoppedBy?: StoppedBy;
  /** One entry per finished step — updated after EVERY step. */
  stepStats?: AgentStepStat[];
};

/** UIMessage inferred from the agent itself: tool parts are typed by agentTools. */
export type AgentUIMessage = InferAgentUIMessage<typeof agent, AgentMetadata>;

// ─── 5. Run with a trace (for /api/agent/tool-loop) ──────────────────────────

export type AgentRun = {
  task: string;
  /** null — if the hard budget cut the loop off before finalAnswer. */
  answer: FinalAnswer | null;
  /** The SDK's answer: model | stop-condition | tool-without-execute | approval. */
  stoppedBy: StoppedBy | undefined;
  /** Our interpretation: stop-condition by itself doesn't say WHICH condition fired. */
  endedBy: "final-answer" | "budget" | "step-limit" | "model-text";
  steps: (TraceStep & { forced: ForceReason | null })[];
  totalTokens: number;
};

export async function runAgent({
  task,
  abortSignal,
  onStepTokens,
}: {
  task: string;
  abortSignal?: AbortSignal;
  onStepTokens?: (tokens: number) => void;
}): Promise<AgentRun> {
  const messagesSent: number[] = [];

  const result = await agent.generate({
    prompt: task,
    abortSignal,
    // Call callbacks are added to the constructor's callbacks (constructor first, then these).
    onStepStart: ({ stepNumber, messages }) => {
      messagesSent[stepNumber] = messages.length;
    },
    onStepEnd: ({ usage }) => onStepTokens?.(usage.totalTokens ?? 0),
  });

  const steps = result.steps.map((s, i) => ({
    ...toTraceStep(i, messagesSent[i] ?? 0, s, s.performance.stepTimeMs),
    forced: forceFinalReason(i, result.steps.slice(0, i)),
  }));

  // Look for finalAnswer in the LAST step: it may have been called alongside other tools.
  const call = result.finalStep.toolCalls.find((c) => c.toolName === "finalAnswer");
  const answer = call ? (call.input as FinalAnswer) : null;

  let endedBy: AgentRun["endedBy"];
  if (answer) endedBy = "final-answer";
  else if (result.stoppedBy === "model") endedBy = "model-text"; // the model ignored "required"
  else if (usedTokens(result.steps) >= AGENT_TOKEN_BUDGET) endedBy = "budget";
  else endedBy = "step-limit";

  return {
    task,
    answer: answer ?? (result.text ? { answer: result.text, facts: [], confidence: "low" } : null),
    stoppedBy: result.stoppedBy,
    endedBy,
    steps,
    totalTokens: result.usage.totalTokens ?? 0,
  };
}
