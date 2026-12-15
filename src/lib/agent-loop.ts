// Тема 5 — агентний цикл, написаний ВРУЧНУ.
//
// У Темі 4 цикл крутив SDK: streamText({ stopWhen: isStepCount(5) }).
// Тут ми робимо те саме самі, щоб побачити кожну деталь:
//
//   messages = [user]
//   loop:
//     r = generateText({ messages, tools })   ← рівно ОДИН крок: модель + виконання її tool-calls
//     messages.push(...r.responseMessages)     ← assistant{tool-call} + tool{result}
//     немає tool-calls?  → стоп (модель відповіла текстом)
//     ті самі виклики, що й минулого кроку? → стоп (зациклення)
//     ліміт кроків?      → фінальний крок БЕЗ інструментів (toolChoice: "none")
//
// Модель не має стану. Уся «пам'ять» агента — масив messages, який нарощуємо МИ.
// Тому кожен наступний крок надсилає ВСЕ попереднє заново → input-токени ростуть.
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

/** Чому цикл зупинився. Назви навмисно схожі на `stoppedBy` з SDK (див. agent.ts). */
export type ManualStopReason =
  | "model" // модель відповіла без tool-calls — природний фінал
  | "loop-detected" // повторила ті самі виклики з тими самими аргументами
  | "max-steps"; // вичерпали ліміт → примусовий фінальний крок без tools

export type TraceToolCall = {
  toolName: string;
  input: unknown;
  /** Рівно одне з двох: output (успіх) або error (execute кинув / невалідний input). */
  output?: unknown;
  error?: string;
};

export type TraceStep = {
  step: number;
  /** Скільки повідомлень пішло в модель на цьому кроці — видно, як росте контекст. */
  messagesSent: number;
  finishReason: string;
  text: string;
  toolCalls: TraceToolCall[];
  /** cacheRead — скільки input-токенів прочитано з кешу (Тема 8). */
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
  /** Викликається після КОЖНОГО кроку — щоб облік токенів не загубився при abort/помилці. */
  onStepTokens?: (tokens: number) => void;
};

export async function runManualAgentLoop({
  task,
  maxSteps = AGENT_MAX_STEPS,
  abortSignal,
  onStepTokens,
}: RunOptions): Promise<AgentTrace> {
  // ① Стан агента — лише це. Ні сесій, ні «пам'яті моделі».
  const messages: ModelMessage[] = [{ role: "user", content: task }];
  const steps: TraceStep[] = [];
  let previousSignature = "";
  let stoppedBy: ManualStopReason = "max-steps";
  let answer = "";

  for (let step = 0; step < maxSteps; step++) {
    const started = Date.now();
    const messagesSent = messages.length;

    // ② Один крок. Без stopWhen generateText = isStepCount(1):
    //    модель згенерувала → SDK виконав execute() для її tool-calls → повернув усе нам.
    const r = await generateText({
      model: chatModel,
      instructions: AGENT_SYSTEM_PROMPT,
      messages,
      tools: chatTools,
      maxOutputTokens: 2048,
      temperature: 0.3, // агенту потрібна передбачуваність більше, ніж креативність
      reasoning: "low",
      abortSignal,
    });

    // ③ Головний рядок циклу: дописуємо відповідь моделі й результати tools в історію.
    //    Без нього модель на наступному кроці не побачить, що вже викликала, — і викличе знову.
    messages.push(...r.responseMessages);

    const record = toTraceStep(step, messagesSent, r, Date.now() - started);
    steps.push(record);
    onStepTokens?.(record.usage.total);

    // ④ Умова виходу №1: модель не просить інструментів → це фінальна відповідь.
    if (r.toolCalls.length === 0) {
      stoppedBy = "model";
      answer = r.text;
      break;
    }

    // ⑤ Умова виходу №2: детектор зациклення. Якщо модель вдруге поспіль кличе те саме
    //    з тими самими аргументами — новий результат нічого не змінить, а гроші підуть.
    const signature = callSignature(r.toolCalls);
    if (signature === previousSignature) {
      stoppedBy = "loop-detected";
      break;
    }
    previousSignature = signature;
  }

  // ⑥ Цикл обірвали ми (ліміт або зациклення), а не модель → тексту відповіді немає.
  //    Замість порожнечи — ще один крок, де інструменти ЗАБОРОНЕНІ: «підсумуй, що маєш».
  if (stoppedBy !== "model") {
    const started = Date.now();
    const messagesSent = messages.length;
    // Тема 8: вказівку «підсумуй» додаємо В КІНЕЦЬ messages, а НЕ дописуємо до instructions.
    // instructions стоять на самому початку промпту: змінити їх = зламати кешований префікс
    // (system + уся історія кроків) саме на найдовшому запиті циклу.
    messages.push({ role: "user", content: FINAL_STEP_HINT });
    const r = await generateText({
      model: chatModel,
      instructions: AGENT_SYSTEM_PROMPT, // той самий рядок, що й на кроках 0…N → префікс збігається
      messages,
      tools: chatTools, // історія містить tool-calls → описи tools мають бути…
      toolChoice: "none", // …але викликати їх модель уже не може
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

// ─── Спільне з agent.ts ──────────────────────────────────────────────────────

/** «Відбиток» викликів кроку: однаковий відбиток двічі поспіль = зациклення. */
export function callSignature(calls: ReadonlyArray<{ toolName: string; input: unknown }>): string {
  return JSON.stringify(
    calls.map((c) => [c.toolName, c.input]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  );
}

/** Мінімум, який є і в результаті generateText, і в кожному StepResult агента. */
type StepLike<TOOLS extends ToolSet> = Pick<StepResult<TOOLS>, "content" | "finishReason" | "text" | "usage">;

export function toTraceStep<TOOLS extends ToolSet>(
  step: number,
  messagesSent: number,
  r: StepLike<TOOLS>,
  ms: number,
): TraceStep {
  // r.content — усе, що сталося за крок, у порядку: text, tool-call, tool-result / tool-error.
  // Зводимо виклик і його результат в один запис за toolCallId.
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
