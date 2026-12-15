"use client";

// Topic 5: the agent page. Same useChat as in Topics 3–4, but the answer is shown
// as a STEP TIMELINE: every step-start in parts = a new turn of the "model → tool → result" loop.
// The final answer is not text but the finalAnswer tool part, rendered as a separate card.
//
// Topic 6 (UX): useUxChat (persistence, badges, limits, feedback, editing), Markdown in finalAnswer,
// "smart" scrolling, live region. Transparency matters most for an agent: the timeline
// is "showing the work", and confidence/unresolved calibrate trust in the answer.
import Link from "next/link";
import { APICallError, getToolName, isToolUIPart } from "ai";
import { useState, type FormEvent, type KeyboardEvent } from "react";
// Types only: the server-side agent module (with the key) doesn't end up in the bundle.
import type { AgentStepStat, AgentUIMessage, ForceReason } from "@/lib/agent";
import { Markdown } from "@/components/ai/markdown";
import {
  AssistantActions,
  EditableUserMessage,
  LiveRegion,
  NewContentButton,
  RemainingBadge,
  StateBadge,
} from "@/components/ai/chat-ux";
import { useStickToBottom } from "@/hooks/use-stick-to-bottom";
import { textOf, useUxChat } from "@/hooks/use-ux-chat";

const MAX_MESSAGE_CHARS = 4_000; // must match src/lib/chat.ts
const MAX_STEPS = 6; // must match AGENT_MAX_STEPS in src/lib/agent-loop.ts
const TOKEN_BUDGET = 8_000; // must match AGENT_TOKEN_BUDGET in src/lib/agent.ts

const EXAMPLES = [
  "Порівняй погоду в Києві й Львові, скажи різницю температур у °F і котра зараз година в Нью-Йорку",
  "Де зараз тепліше: в Одесі, Харкові чи Ужгороді? І на скільки градусів найтепліше місто тепліше за найхолодніше?",
  "Дізнайся погоду по черзі в 10 обласних центрах України, строго по одному виклику за крок, і назви найтепліше",
];

const FORCE_LABEL: Record<ForceReason, string> = {
  "step-limit": "ліміт кроків",
  budget: "бюджет токенів",
  loop: "зациклення",
};

type AgentPart = AgentUIMessage["parts"][number];
type ToolPart = Extract<AgentPart, { toolCallId: string }>;
type FinalAnswerPart = Extract<AgentPart, { type: "tool-finalAnswer" }>;

/** Text for "Copy" and feedback: the agent's answer is finalAnswer, not the text parts. */
function agentText(message: AgentUIMessage): string {
  const final = message.parts.findLast((p): p is FinalAnswerPart => p.type === "tool-finalAnswer");
  const a = final?.input;
  if (!a?.answer) return textOf(message);
  const facts = (a.facts ?? []).map((f) => `- ${f?.label}: ${f?.value}`).join("\n");
  return facts ? `${a.answer}\n\n${facts}` : a.answer;
}

export default function AgentChat() {
  const [input, setInput] = useState("");

  const chat = useUxChat<AgentUIMessage>({ api: "/api/agent", toText: agentText });
  const { messages, sendMessage, status, stop, regenerate, error, clearError, setMessages } = chat;
  const { scrollRef, onScroll, hasNew, scrollToBottom } = useStickToBottom(chat.version);

  const pending = status === "submitted" || status === "streaming";
  const lastAssistant = messages.findLast((m) => m.role === "assistant");
  const meta = lastAssistant?.metadata;

  const tooLong = input.length > MAX_MESSAGE_CHARS;
  const canSend = !pending && input.trim().length > 0 && !tooLong;

  function send(text: string) {
    clearError();
    void sendMessage({ text });
    setInput("");
    scrollToBottom(false);
  }

  function onSubmit(e?: FormEvent) {
    e?.preventDefault();
    if (canSend) send(input.trim());
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      onSubmit();
    }
  }

  function retry(messageId?: string) {
    clearError();
    void regenerate(messageId ? { messageId } : undefined);
  }

  const stats = meta?.stepStats ?? [];
  const usedTokens = stats.reduce((s, x) => s + x.tokens, 0);

  return (
    <div className="mx-auto flex h-dvh w-full max-w-6xl gap-6 p-4 sm:p-6">
      <LiveRegion status={status} hasMessages={messages.length > 0} />
      <section className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-950">
        <header className="flex items-center justify-between gap-3 border-b border-zinc-200 px-5 py-3 dark:border-zinc-800">
          <div className="min-w-0">
            <h1 className="text-base font-semibold">Gemini Agent</h1>
            <p className="text-xs text-zinc-500">Тема 5 · агентний цикл · ToolLoopAgent</p>
          </div>
          <div className="flex items-center gap-2">
            <RemainingBadge remaining={chat.remaining} />
            <Link
              href="/tools"
              className="rounded-lg px-3 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-900"
            >
              ← Tools-чат
            </Link>
            <button
              onClick={() => {
                void chat.stop();
                setMessages([]);
                clearError();
              }}
              disabled={messages.length === 0}
              className="rounded-lg px-3 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100 disabled:opacity-40 dark:text-zinc-400 dark:hover:bg-zinc-900"
            >
              Нова задача
            </button>
          </div>
        </header>

        <div className="relative min-h-0 flex-1">
          <div ref={scrollRef} onScroll={onScroll} className="h-full space-y-5 overflow-y-auto px-5 py-6">
            {messages.length === 0 && (
              <div className="mx-auto mt-10 max-w-md space-y-2 text-sm">
                <p className="mb-3 text-center text-zinc-500">
                  Дайте агенту задачу, що потребує кількох кроків:
                </p>
                {EXAMPLES.map((ex) => (
                  <button
                    key={ex}
                    onClick={() => send(ex)}
                    className="block w-full rounded-xl border border-zinc-200 px-4 py-2.5 text-left text-zinc-700 hover:bg-zinc-50 dark:border-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-900"
                  >
                    {ex}
                  </button>
                ))}
              </div>
            )}

            {messages.map((m, i) =>
              m.role === "user" ? (
                <EditableUserMessage
                  key={m.id}
                  text={textOf(m)}
                  disabled={pending}
                  hasFollowUps={i < messages.length - 1}
                  onSubmit={(text) => {
                    clearError();
                    chat.editMessage(m.id, text);
                  }}
                />
              ) : (
                <div key={m.id} className="space-y-2">
                  <Timeline message={m} running={pending && m.id === lastAssistant?.id} />
                  {!(pending && m.id === lastAssistant?.id) && (
                    <div className="space-y-2 pl-7">
                      <StateBadge
                        state={m.metadata?.clientState}
                        onRetry={m.id === lastAssistant?.id && !pending ? () => retry(m.id) : undefined}
                      />
                      {agentText(m) && (
                        <AssistantActions
                          getText={() => agentText(m)}
                          feedback={m.metadata?.feedback}
                          onFeedback={(r) => chat.setFeedback(m, r)}
                          onRegenerate={m.id === lastAssistant?.id && !pending ? () => retry(m.id) : undefined}
                        />
                      )}
                    </div>
                  )}
                </div>
              ),
            )}

            {status === "submitted" && (
              <p className="text-sm text-zinc-500">Агент думає над першим кроком…</p>
            )}
            {pending && (
              <button onClick={stop} className="text-sm text-zinc-500 underline">
                зупинити агента
              </button>
            )}

            {error && (
              <div className="flex items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
                <span>{describeError(error)}</span>
                <button
                  onClick={() => retry()}
                  disabled={pending}
                  className="shrink-0 rounded-lg border border-current px-3 py-1 disabled:opacity-40"
                >
                  Повторити
                </button>
              </div>
            )}
          </div>
          <NewContentButton visible={hasNew} onClick={() => scrollToBottom()} />
        </div>

        <form onSubmit={onSubmit} className="border-t border-zinc-200 p-3 dark:border-zinc-800">
          <div className="flex items-end gap-2 rounded-xl border border-zinc-300 bg-zinc-50 p-2 focus-within:border-zinc-500 dark:border-zinc-700 dark:bg-zinc-900">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKeyDown}
              rows={1}
              aria-label="Задача для агента"
              placeholder="Задача для агента… (Enter — надіслати)"
              className="max-h-40 min-h-9 flex-1 resize-none bg-transparent px-2 py-1.5 text-sm outline-none [field-sizing:content]"
            />
            <button
              type="submit"
              disabled={!canSend}
              className="rounded-lg bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-30 dark:bg-zinc-100 dark:text-zinc-900"
            >
              Запустити
            </button>
          </div>
        </form>
      </section>

      <aside className="hidden w-80 shrink-0 flex-col gap-4 overflow-y-auto lg:flex">
        <Panel title="Цикл">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
            <Row label="status">{status}</Row>
            <Row label="Кроків">
              {stats.length} / {MAX_STEPS}
            </Row>
            {/* stoppedBy — why the LOOP stopped; finishReason — only the last model call */}
            <Row label="stoppedBy">{meta?.stoppedBy ?? "—"}</Row>
            <Row label="finishReason">{meta?.finishReason ?? "—"}</Row>
            <Row label="Модель">{meta?.model ?? "—"}</Row>
          </dl>
        </Panel>

        <Panel title="Токени по кроках">
          <StepBars stats={stats} />
          <p className="mt-3 text-xs text-zinc-500">
            Разом <span className="font-mono font-medium text-zinc-800 dark:text-zinc-200">{usedTokens}</span> із
            бюджету {TOKEN_BUDGET}. Кожен крок надсилає всю історію заново, тому стовпчики ростуть.
          </p>
        </Panel>

        <Panel title="Останнє повідомлення (UIMessage)">
          <pre className="max-h-72 overflow-auto rounded-lg bg-zinc-100 p-2 font-mono text-[11px] leading-snug dark:bg-zinc-900">
            {JSON.stringify(messages.at(-1) ?? null, null, 2)}
          </pre>
        </Panel>
      </aside>
    </div>
  );
}

// ─── Timeline ────────────────────────────────────────────────────────────────

/** Split parts at step-start markers: [[step 0 parts], [step 1 parts], ...]. */
function splitSteps(parts: AgentPart[]): AgentPart[][] {
  const steps: AgentPart[][] = [];
  for (const p of parts) {
    if (p.type === "step-start") steps.push([]);
    else (steps.at(-1) ?? steps[steps.push([]) - 1]).push(p);
  }
  return steps;
}

function Timeline({ message, running }: { message: AgentUIMessage; running: boolean }) {
  const steps = splitSteps(message.parts);
  const stats = message.metadata?.stepStats ?? [];

  return (
    <ol className="relative ml-2 space-y-4 border-l border-zinc-200 pl-5 dark:border-zinc-800">
      {steps.map((parts, i) => {
        const stat: AgentStepStat | undefined = stats[i];
        const isLast = i === steps.length - 1;
        return (
          <li key={i} className="relative">
            <span
              className={`absolute -left-[27px] top-1 size-3 rounded-full border-2 border-white dark:border-zinc-950 ${
                running && isLast ? "animate-pulse bg-sky-500 motion-reduce:animate-none" : "bg-zinc-400"
              }`}
            />
            <div className="mb-2 flex items-center gap-2 text-xs text-zinc-500">
              <span className="font-semibold text-zinc-700 dark:text-zinc-300">Крок {i}</span>
              {stat && <span className="font-mono">{stat.tokens} tok</span>}
              {stat && stat.cachedTokens > 0 && (
                <span className="font-mono text-emerald-600 dark:text-emerald-400" title="input-токени з кешу">
                  ⚡{stat.cachedTokens} cached
                </span>
              )}
              {stat?.forced && (
                <span className="rounded-full bg-amber-100 px-2 py-0.5 text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                  примусовий фінал: {FORCE_LABEL[stat.forced]}
                </span>
              )}
              {running && isLast && !stat && <span>виконується…</span>}
            </div>
            <div className="space-y-2">
              {parts.map((p, j) => {
                if (p.type === "tool-finalAnswer") return <AnswerCard key={p.toolCallId} part={p} />;
                if (isToolUIPart(p)) return <ToolCard key={p.toolCallId} part={p} />;
                if (p.type === "text" && p.text.trim())
                  return <Markdown key={j} text={p.text} streaming={running && isLast} />;
                return null;
              })}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * During input-streaming finalAnswer arrives as a PARTIAL object (DeepPartial):
 * answer is written before your eyes, facts appear one by one. Streaming a structured answer.
 */
function AnswerCard({ part }: { part: FinalAnswerPart }) {
  const a = part.input;
  if (!a) return null;
  const confidenceStyle = {
    high: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
    medium: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
    low: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  };
  const confidenceLabel = { high: "впевнено", medium: "частково", low: "неповно" };
  return (
    <div className="rounded-2xl border border-emerald-200 bg-emerald-50/50 p-4 text-sm dark:border-emerald-900 dark:bg-emerald-950/20">
      <div className="mb-2 flex items-center justify-between">
        <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-400">Відповідь агента</span>
        {a.confidence && (
          <span className={`rounded-full px-2 py-0.5 text-xs ${confidenceStyle[a.confidence]}`}>
            {confidenceLabel[a.confidence]}
          </span>
        )}
      </div>
      {a.answer && <Markdown text={a.answer} streaming={part.state === "input-streaming"} />}
      {!!a.facts?.length && (
        <table className="mt-3 w-full text-xs">
          <tbody>
            {a.facts.map((f, i) => (
              <tr key={i} className="border-t border-emerald-200/60 dark:border-emerald-900/60">
                <td className="py-1 pr-3 text-zinc-500">{f?.label}</td>
                <td className="py-1 text-right font-mono">{f?.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!!a.unresolved?.length && (
        <p className="mt-3 text-xs text-amber-700 dark:text-amber-400">
          Не з&apos;ясовано: {a.unresolved.join(", ")}
        </p>
      )}
    </div>
  );
}

function ToolCard({ part }: { part: ToolPart }) {
  const isError = part.state === "output-error";
  const done = part.state === "output-available";
  return (
    <details
      className={`rounded-xl border px-3 py-2 text-xs ${
        isError
          ? "border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"
          : "border-sky-200 bg-sky-50 text-sky-900 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-200"
      }`}
    >
      <summary className="cursor-pointer select-none font-mono">
        {isError ? "✗" : done ? "✓" : "…"} {getToolName(part)}({part.input ? JSON.stringify(part.input) : ""})
      </summary>
      <pre className="mt-2 overflow-auto whitespace-pre-wrap font-mono text-[11px] leading-snug">
        {done ? JSON.stringify(part.output, null, 2) : isError ? part.errorText : "виконується…"}
      </pre>
    </details>
  );
}

function StepBars({ stats }: { stats: AgentStepStat[] }) {
  if (stats.length === 0) return <p className="text-xs text-zinc-500">Ще немає завершених кроків.</p>;
  const max = Math.max(...stats.map((s) => s.tokens), 1);
  return (
    <div className="space-y-1.5">
      {stats.map((s, i) => (
        <div key={i} className="flex items-center gap-2 text-xs">
          <span className="w-4 text-right text-zinc-500">{i}</span>
          <div className="h-3 flex-1 rounded bg-zinc-100 dark:bg-zinc-900">
            <div
              className={`h-3 rounded ${s.forced ? "bg-amber-500" : "bg-sky-500"}`}
              style={{ width: `${(s.tokens / max) * 100}%` }}
            />
          </div>
          <span className="w-12 text-right font-mono">{s.tokens}</span>
        </div>
      ))}
    </div>
  );
}

// ─── Small helpers ───────────────────────────────────────────────────────────

function describeError(e: Error): string {
  if (!APICallError.isInstance(e)) return `Агента обірвано: ${e.message}`;
  let body: { error?: string; reason?: string } | null = null;
  try {
    body = e.responseBody ? JSON.parse(e.responseBody) : null;
  } catch {}
  if (e.statusCode === 429)
    return body?.reason === "budget" ? "Денний бюджет токенів вичерпано." : "Забагато запитів, зачекайте.";
  return `Помилка ${e.statusCode}: ${body?.error ?? e.message}`;
}

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-zinc-200 bg-white p-4 text-sm shadow-sm dark:border-zinc-800 dark:bg-zinc-950">
      <h2 className="mb-3 text-xs font-semibold uppercase tracking-wide text-zinc-500">{title}</h2>
      {children}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-zinc-500">{label}</dt>
      <dd className="truncate font-mono text-xs leading-5">{children}</dd>
    </>
  );
}
