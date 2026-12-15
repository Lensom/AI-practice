// Тема 5, крок 2 — той самий агент, але цикл крутить SDK: ToolLoopAgent.
//
// Порівняйте з agent-loop.ts — кожна ручна деталь має тут свій «важіль»:
//
//   ручний цикл (agent-loop.ts)              ToolLoopAgent (тут)
//   ───────────────────────────────────────  ───────────────────────────────────────────
//   for (step < maxSteps)                    stopWhen: isStepCount(AGENT_MAX_STEPS)
//   if (toolCalls.length === 0) break        toolChoice "required" + hasToolCall("finalAnswer")
//   детектор зациклення → break              prepareStep → змусити finalAnswer
//   фінальний крок з toolChoice "none"       prepareStep → toolChoice: finalAnswer
//   messages.push(...responseMessages)       SDK робить сам
//   onStepTokens після кожного кроку         onStepEnd
//
// Нове порівняно з ручним циклом:
//   • finalAnswer — «tool-фінал». Відповідь приходить СТРУКТУРОВАНОЮ (zod-схема), а не довільним
//     текстом, і зупинка явна: агент сам каже «я закінчив».
//   • Бюджет токенів — власна StopCondition (жорсткий ліміт) + м'який поріг у prepareStep.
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

// ─── 1. Tool-фінал ───────────────────────────────────────────────────────────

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
  // execute є лише для того, щоб у історії був tool-result (протокол вимагає пару call → result).
  // Зупиняє цикл не він, а hasToolCall("finalAnswer") у stopWhen.
  // Без execute цикл теж зупинився б, але зі stoppedBy "tool-without-execute" — це патерн
  // «результат дасть клієнт/людина», а не «агент закінчив».
  execute: async () => ({ delivered: true }),
});

export const agentTools = { ...chatTools, finalAnswer };
export type AgentTools = typeof agentTools;

// ─── 2. Бюджет ───────────────────────────────────────────────────────────────

/** Жорсткий ліміт на один запуск агента: перевищили — цикл обривається, навіть без відповіді. */
export const AGENT_TOKEN_BUDGET = 8_000;
/** М'який поріг: після нього агент ще встигає дати finalAnswer у межах жорсткого ліміту. */
export const AGENT_SOFT_BUDGET = 6_000;

/** Мінімум про крок, потрібний для рішень. StepResult підходить; підходить і те, що route
 *  збирає сам із частин стріму (див. /api/agent). */
export type StepSummary = {
  usage: { totalTokens?: number };
  toolCalls: ReadonlyArray<{ toolName: string; input: unknown }>;
};

const usedTokens = (steps: ReadonlyArray<StepSummary>) =>
  steps.reduce((sum, s) => sum + (s.usage.totalTokens ?? 0), 0);

/** Власна умова зупинки. SDK перевіряє stopWhen ПІСЛЯ кожного кроку з tool-calls. */
export const isTokenBudgetExceeded =
  (budget: number): StopCondition<AgentTools> =>
  ({ steps }) =>
    usedTokens(steps) >= budget;

// ─── 3. Чому треба фінішувати зараз ──────────────────────────────────────────

export type ForceReason = "step-limit" | "budget" | "loop";

/**
 * Чиста функція: за історією кроків вирішує, чи час змусити агента відповісти.
 * Використовується і в prepareStep (до кроку), і в трасі (щоб показати, чому крок був примусовим).
 */
export function forceFinalReason(
  stepNumber: number,
  steps: ReadonlyArray<StepSummary>,
): ForceReason | null {
  if (stepNumber >= AGENT_MAX_STEPS - 1) return "step-limit"; // останній дозволений крок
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

// ─── 4. Сам агент ────────────────────────────────────────────────────────────
// Один екземпляр на модуль: конфігурація без стану. Усе, що стосується конкретного запуску
// (abortSignal, облік токенів), передається в generate()/stream().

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

  // Кожен крок модель МУСИТЬ викликати якийсь tool. Отже «просто текстом» відповісти не може —
  // єдиний вихід із циклу для неї: finalAnswer. Це робить фінал явним і структурованим.
  toolChoice: "required",

  // Масив = АБО: зупинка, щойно спрацює будь-яка умова.
  stopWhen: [
    isStepCount(AGENT_MAX_STEPS), // запобіжник (дефолт ToolLoopAgent — 20, для нас забагато)
    hasToolCall("finalAnswer"), // штатний фінал
    isTokenBudgetExceeded(AGENT_TOKEN_BUDGET), // аварійний фінал
  ],

  // Виконується ПЕРЕД кожним кроком. Повернене діє лише на цей крок (крім instructions/messages).
  prepareStep: ({ stepNumber, steps, messages }) => {
    const reason = forceFinalReason(stepNumber, steps);
    if (!reason) return {}; // звичайний крок: усі tools, toolChoice "required"

    // Примусовий фінал: модель мусить викликати саме finalAnswer.
    // Аналог кроку ⑥ ручного циклу (toolChoice "none"), але відповідь — структурована.
    //
    // Тема 8 (prompt caching): ПРЕФІКС НЕ ЧІПАЄМО.
    //   ✗ instructions: `${AGENT_INSTRUCTIONS}\n…` — змінює початок промпту → кеш втрачено цілком;
    //   ✗ activeTools: ["finalAnswer"] — змінює набір описів tools, що теж іде на початку;
    //   ✓ toolChoice — обмеження на ВИХІД моделі (що їй дозволено згенерувати), а не опис tools;
    //     чи впливає він на кеш у конкретного провайдера — перевіряйте за cacheRead у трасі;
    //   ✓ вказівка — новим user-повідомленням у КІНЕЦЬ. Override messages у prepareStep
    //     зберігається для наступних кроків, але це й так останній крок.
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

// ─── Типи для стрімінгового /api/agent і сторінки /agent ─────────────────────

/** cachedTokens — input-токени кроку, прочитані з кешу (Тема 8). */
export type AgentStepStat = { tokens: number; cachedTokens: number; forced: ForceReason | null };

/** metadata повідомлення асистента: те саме, що в чаті, + інформація про цикл. */
export type AgentMetadata = ChatMetadata & {
  stoppedBy?: StoppedBy;
  /** По одному запису на завершений крок — оновлюється після КОЖНОГО кроку. */
  stepStats?: AgentStepStat[];
};

/** UIMessage, виведений із самого агента: tool-частини типізовані за agentTools. */
export type AgentUIMessage = InferAgentUIMessage<typeof agent, AgentMetadata>;

// ─── 5. Запуск з трасою (для /api/agent/tool-loop) ───────────────────────────

export type AgentRun = {
  task: string;
  /** null — якщо цикл обірвав жорсткий бюджет до finalAnswer. */
  answer: FinalAnswer | null;
  /** Відповідь SDK: model | stop-condition | tool-without-execute | approval. */
  stoppedBy: StoppedBy | undefined;
  /** Наша інтерпретація: stop-condition сам по собі не каже, ЯКА умова спрацювала. */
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
    // Колбеки виклику додаються до колбеків конструктора (спершу конструктор, потім ці).
    onStepStart: ({ stepNumber, messages }) => {
      messagesSent[stepNumber] = messages.length;
    },
    onStepEnd: ({ usage }) => onStepTokens?.(usage.totalTokens ?? 0),
  });

  const steps = result.steps.map((s, i) => ({
    ...toTraceStep(i, messagesSent[i] ?? 0, s, s.performance.stepTimeMs),
    forced: forceFinalReason(i, result.steps.slice(0, i)),
  }));

  // Шукаємо finalAnswer у ОСТАННЬОМУ кроці: він міг бути викликаний поряд з іншими tools.
  const call = result.finalStep.toolCalls.find((c) => c.toolName === "finalAnswer");
  const answer = call ? (call.input as FinalAnswer) : null;

  let endedBy: AgentRun["endedBy"];
  if (answer) endedBy = "final-answer";
  else if (result.stoppedBy === "model") endedBy = "model-text"; // модель проігнорувала "required"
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
