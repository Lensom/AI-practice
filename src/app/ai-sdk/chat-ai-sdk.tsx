"use client";

// Topic 3: the same chat, but built on useChat from @ai-sdk/react.
// Compare with src/app/chat.tsx: there we kept messages/pending/abortRef ourselves,
// read SSE and glued deltas together. Here all of that lives inside useChat.
//
// Topic 4: the same component also serves /tools — only `api` and the title differ.
// Bubble now renders all parts in order: text and tool-call cards.
//
// Topic 6 (UX): useChat → useUxChat. Markdown instead of raw text, "smart" scrolling,
// message actions (copy, regenerate, 👍/👎, edit), "stopped/interrupted" badges,
// chat persistence across reloads, visible remaining limits, a live region for screen readers.
import Link from "next/link";
import { APICallError, getToolName, isToolUIPart } from "ai";
import { useEffect, useState, type FormEvent, type KeyboardEvent } from "react";
// `import type` — types only, the server module (with the key) doesn't end up in the bundle.
// ToolsUIMessage ⊇ AppUIMessage: the same metadata + typed tool parts.
import type { ToolsUIMessage } from "@/lib/tools";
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

type ServerError = { error?: string; reason?: string; retryAfterSec?: number };

type Props = {
  api: string;
  title: string;
  subtitle: string;
  emptyHint?: string;
  /** Topic 6: clickable examples — the empty state hints at what the chat can do. */
  examples?: string[];
};

export default function ChatAiSdk({ api, title, subtitle, emptyHint, examples = [] }: Props) {
  const [input, setInput] = useState("");
  const [retryUntil, setRetryUntil] = useState<number | null>(null);
  const [now, setNow] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [totalTokens, setTotalTokens] = useState(0);

  const chat = useUxChat<ToolsUIMessage>({
    api,
    onFinish({ message, isError }) {
      const usage = message.metadata?.usage;
      if (usage?.totalTokens) setTotalTokens((t) => t + usage.totalTokens!);
      // "Stopped by you" / "interrupted" is now a badge next to the message itself (useUxChat).
      if (!isError && message.metadata?.finishReason === "length")
        setNotice("Відповідь обрізана: досягнуто maxOutputTokens.");
      else if (!isError && message.metadata?.finishReason === "tool-calls")
        // Topic 4: the last step ended with a tool call, and stopWhen didn't allow another step.
        setNotice("Модель зупинено лімітом кроків (stopWhen) до фінальної відповіді.");
    },
    onError(e) {
      // A non-2xx response (our JSON with 429/422/5xx) arrives as an APICallError with a body.
      const body = serverError(e);
      if (APICallError.isInstance(e) && e.statusCode === 429) {
        setRetryUntil(Date.now() + (body?.retryAfterSec ?? 10) * 1000);
        setNow(Date.now());
      }
    },
  });
  const { messages, sendMessage, status, stop, regenerate, error, clearError, setMessages } = chat;

  const pending = status === "submitted" || status === "streaming";
  const lastAssistant = messages.findLast((m) => m.role === "assistant");
  const lastMeta = lastAssistant?.metadata;
  const { scrollRef, onScroll, hasNew, scrollToBottom } = useStickToBottom(chat.version);

  useEffect(() => {
    if (!retryUntil) return;
    const id = setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (t >= retryUntil) setRetryUntil(null);
    }, 250);
    return () => clearInterval(id);
  }, [retryUntil]);

  const waitSec = retryUntil ? Math.max(0, Math.ceil((retryUntil - now) / 1000)) : 0;
  const tooLong = input.length > MAX_MESSAGE_CHARS;
  const canSend = !pending && !waitSec && input.trim().length > 0 && !tooLong;

  function send(text: string) {
    setNotice(null);
    clearError();
    void sendMessage({ text });
    setInput("");
    scrollToBottom(false); // your own message — always show it, even if you were reading further up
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

  function reset() {
    void chat.stop();
    setMessages([]); // empty list → usePersistedMessages clears the saved copy too
    clearError();
    setNotice(null);
  }

  function retry(messageId?: string) {
    setNotice(null);
    clearError();
    void regenerate(messageId ? { messageId } : undefined);
  }

  return (
    <div className="mx-auto flex h-dvh w-full max-w-6xl gap-6 p-4 sm:p-6">
      <LiveRegion status={status} hasMessages={messages.length > 0} />
      <section className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-950">
        <header className="flex items-center justify-between gap-3 border-b border-zinc-200 px-5 py-3 dark:border-zinc-800">
          <div className="min-w-0">
            <h1 className="text-base font-semibold">{title}</h1>
            <p className="text-xs text-zinc-500">{subtitle}</p>
          </div>
          <div className="flex items-center gap-2">
            <RemainingBadge remaining={chat.remaining} />
            <Link
              href="/"
              className="rounded-lg px-3 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-900"
            >
              ← Ручна версія
            </Link>
            <button
              onClick={reset}
              disabled={messages.length === 0}
              className="rounded-lg px-3 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100 disabled:opacity-40 dark:text-zinc-400 dark:hover:bg-zinc-900"
            >
              Новий чат
            </button>
          </div>
        </header>

        <div className="relative min-h-0 flex-1">
          <div ref={scrollRef} onScroll={onScroll} className="h-full space-y-4 overflow-y-auto px-5 py-6">
            {messages.length === 0 && (
              <div className="mx-auto mt-12 max-w-md space-y-2 text-center text-sm text-zinc-500">
                <p>{emptyHint ?? "Напишіть щось, щоб почати."}</p>
                {examples.map((ex) => (
                  <button
                    key={ex}
                    onClick={() => send(ex)}
                    disabled={!!waitSec}
                    className="block w-full rounded-xl border border-zinc-200 px-4 py-2.5 text-left text-zinc-700 hover:bg-zinc-50 dark:border-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-900"
                  >
                    {ex}
                  </button>
                ))}
              </div>
            )}

            {!!lastMeta?.historyTrimmed && (
              <Notice>
                Старі повідомлення ({lastMeta.historyTrimmed}) не влізли в бюджет і не були
                надіслані моделі.
              </Notice>
            )}

            {messages.map((m, i) =>
              m.role === "user" ? (
                <EditableUserMessage
                  key={m.id}
                  text={textOf(m)}
                  disabled={pending}
                  hasFollowUps={i < messages.length - 1}
                  onSubmit={(text) => {
                    setNotice(null);
                    clearError();
                    chat.editMessage(m.id, text);
                  }}
                />
              ) : (
                <AssistantMessage
                  key={m.id}
                  message={m}
                  streaming={pending && m.id === lastAssistant?.id}
                  isLast={m.id === lastAssistant?.id}
                  busy={pending}
                  onFeedback={(r) => chat.setFeedback(m, r)}
                  onRegenerate={() => retry(m.id)}
                />
              ),
            )}

            {status === "submitted" && <p className="text-sm text-zinc-500">Модель думає…</p>}
            {pending && (
              <button onClick={stop} className="text-sm text-zinc-500 underline">
                зупинити
              </button>
            )}

            {notice && !pending && <Notice>{notice}</Notice>}

            {error && (
              <div className="flex items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
                <span>
                  {describeError(error)}
                  {waitSec > 0 && ` Спробуйте через ${waitSec} с.`}
                </span>
                <button
                  onClick={() => retry()}
                  disabled={pending || waitSec > 0}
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
              aria-label="Повідомлення"
              placeholder={
                waitSec ? `Ліміт запитів — зачекайте ${waitSec} с` : "Повідомлення… (Enter — надіслати)"
              }
              className="max-h-40 min-h-9 flex-1 resize-none bg-transparent px-2 py-1.5 text-sm outline-none [field-sizing:content]"
            />
            <button
              type="submit"
              disabled={!canSend}
              className="rounded-lg bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-30 dark:bg-zinc-100 dark:text-zinc-900"
            >
              Надіслати
            </button>
          </div>
          <div
            className={`mt-1 px-1 text-right text-xs ${tooLong ? "text-red-600" : "text-zinc-400"}`}
          >
            {input.length} / {MAX_MESSAGE_CHARS}
          </div>
        </form>
      </section>

      <aside className="hidden w-80 shrink-0 flex-col gap-4 overflow-y-auto lg:flex">
        <Panel title="Стан useChat">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
            <Row label="status">{status}</Row>
            <Row label="messages">{messages.length}</Row>
            {lastAssistant && (
              <>
                {/* Topic 4: each step = a separate model call, marked by a step-start part */}
                <Row label="Кроків">{lastAssistant.parts.filter((p) => p.type === "step-start").length}</Row>
                <Row label="Tool calls">
                  {lastAssistant.parts.filter(isToolUIPart).map(getToolName).join(", ") || "—"}
                </Row>
              </>
            )}
            {lastMeta && (
              <>
                <Row label="Модель">{lastMeta.model ?? "—"}</Row>
                <Row label="finishReason">{lastMeta.finishReason ?? "—"}</Row>
                <Row label="Input">{lastMeta.usage?.inputTokens ?? "—"}</Row>
                <Row label="Output">{lastMeta.usage?.outputTokens ?? "—"}</Row>
                <Row label="Reasoning">{lastMeta.usage?.reasoningTokens ?? 0}</Row>
              </>
            )}
            {error && APICallError.isInstance(error) && (
              <Row label="HTTP">
                <span className="text-red-600">{error.statusCode}</span>
              </Row>
            )}
          </dl>
        </Panel>

        <Panel title="За сесію">
          <p>
            Витрачено токенів: <span className="font-mono font-medium">{totalTokens}</span>
          </p>
        </Panel>

        <Panel title="Останнє повідомлення (UIMessage)">
          <p className="text-zinc-500">
            Не {"{ role, text }"}, а {"{ id, role, parts[], metadata }"}.
          </p>
          <pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-zinc-100 p-2 font-mono text-[11px] leading-snug dark:bg-zinc-900">
            {JSON.stringify(messages.at(-1) ?? null, null, 2)}
          </pre>
        </Panel>
      </aside>
    </div>
  );
}

/** Body of our JSON error (if the server replied non-2xx before the stream started). */
function serverError(e: Error): ServerError | null {
  if (!APICallError.isInstance(e) || !e.responseBody) return null;
  try {
    return JSON.parse(e.responseBody) as ServerError;
  } catch {
    return null;
  }
}

function describeError(e: Error): string {
  if (!APICallError.isInstance(e)) {
    // An error IN THE MIDDLE of the stream (status was 200) — text from onError on the server.
    return `Відповідь обірвалась: ${e.message}`;
  }
  const body = serverError(e);
  switch (e.statusCode) {
    case 429:
      return body?.reason === "budget"
        ? "Денний бюджет токенів вичерпано."
        : "Забагато запитів за хвилину.";
    case 422:
      return body?.reason ? `Запит відхилено (${body.reason}).` : `Невалідний запит: ${body?.error}`;
    case 502:
      return "Сервіс AI тимчасово недоступний.";
    case 504:
      return "Модель не відповіла вчасно.";
    default:
      return `Помилка ${e.statusCode}: ${body?.error ?? e.message}`;
  }
}

function AssistantMessage({
  message,
  streaming,
  isLast,
  busy,
  onFeedback,
  onRegenerate,
}: {
  message: ToolsUIMessage;
  streaming: boolean;
  isLast: boolean;
  busy: boolean;
  onFeedback: (r: "up" | "down") => void;
  onRegenerate: () => void;
}) {
  // The answer is an array of parts in order of appearance: step-start, tool-*, text, step-start, text...
  const lastTextIndex = message.parts.findLastIndex((p) => p.type === "text");
  const blocks = message.parts.flatMap((part, i) => {
    if (part.type === "text")
      return part.text
        ? [
            <div
              key={i}
              className="max-w-[80%] rounded-2xl rounded-bl-md bg-zinc-100 px-4 py-2.5 text-zinc-900 dark:bg-zinc-900 dark:text-zinc-100"
            >
              {/* Caret — only in the last text block, while streaming */}
              <Markdown text={part.text} streaming={streaming && i === lastTextIndex} />
            </div>,
          ]
        : [];
    // isToolUIPart narrows the type to `tool-${name}` (getCurrentTime | calculate | getWeather).
    if (isToolUIPart(part)) return [<ToolCard key={part.toolCallId} part={part} />];
    return []; // step-start, reasoning etc. — not shown
  });
  const meta = message.metadata;
  const text = textOf(message);
  if (blocks.length === 0 && !meta?.clientState) return null;
  return (
    <div className="flex flex-col items-start gap-2">
      {blocks}
      <StateBadge state={meta?.clientState} onRetry={isLast && !busy ? onRegenerate : undefined} />
      {!streaming && text && (
        <AssistantActions
          getText={() => text}
          feedback={meta?.feedback}
          onFeedback={onFeedback}
          onRegenerate={isLast && !busy ? onRegenerate : undefined}
        />
      )}
    </div>
  );
}

type ToolPart = Extract<ToolsUIMessage["parts"][number], { toolCallId: string }>;

/** Tool part lifecycle: input-streaming → input-available → output-available | output-error. */
function ToolCard({ part }: { part: ToolPart }) {
  const name = getToolName(part);
  const label: Record<ToolPart["state"], string> = {
    "input-streaming": "модель пише аргументи…",
    "input-available": "виконується…",
    "approval-requested": "чекає підтвердження",
    "approval-responded": "підтвердження отримано",
    "output-available": "готово",
    "output-error": "помилка",
    "output-denied": "відхилено",
  };
  const isError = part.state === "output-error";
  return (
    <details
      className={`w-full max-w-[80%] rounded-xl border px-3 py-2 text-xs ${
        isError
          ? "border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"
          : "border-sky-200 bg-sky-50 text-sky-900 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-200"
      }`}
    >
      <summary className="cursor-pointer select-none font-mono">
        🔧 {name}({part.input ? JSON.stringify(part.input) : ""}) — {label[part.state]}
      </summary>
      <pre className="mt-2 overflow-auto whitespace-pre-wrap font-mono text-[11px] leading-snug">
        {part.state === "output-available"
          ? JSON.stringify(part.output, null, 2)
          : part.state === "output-error"
            ? part.errorText
            : JSON.stringify(part.input ?? null, null, 2)}
      </pre>
    </details>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
      {children}
    </div>
  );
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
