"use client";

// Тема 3: той самий чат, але на useChat з @ai-sdk/react.
// Порівняйте з src/app/chat.tsx: там ми самі тримали messages/pending/abortRef,
// читали SSE і склеювали дельти. Тут це все всередині useChat.
//
// Тема 4: той самий компонент обслуговує і /tools — відрізняються лише `api` і заголовок.
// Bubble тепер рендерить усі parts по порядку: текст і картки викликів інструментів.
import { useChat } from "@ai-sdk/react";
import Link from "next/link";
import { APICallError, DefaultChatTransport, getToolName, isToolUIPart } from "ai";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
// `import type` — лише типи, серверний модуль (з ключем) у бандл не потрапляє.
// ToolsUIMessage ⊇ AppUIMessage: ті самі metadata + типізовані tool-частини.
import type { ToolsUIMessage } from "@/lib/tools";

const MAX_MESSAGE_CHARS = 4_000; // має збігатися з src/lib/chat.ts

type ServerError = { error?: string; reason?: string; retryAfterSec?: number };

type Props = {
  api: string;
  title: string;
  subtitle: string;
  emptyHint?: string;
};

export default function ChatAiSdk({ api, title, subtitle, emptyHint }: Props) {
  const [input, setInput] = useState("");
  const [retryUntil, setRetryUntil] = useState<number | null>(null);
  const [now, setNow] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [totalTokens, setTotalTokens] = useState(0);
  const stoppedByUser = useRef(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  const { messages, sendMessage, status, stop, regenerate, error, clearError, setMessages } =
    useChat<ToolsUIMessage>({
      transport: new DefaultChatTransport({ api }),
      // Не перемальовувати на кожен чанк — раз на 50 мс досить для очей.
      throttle: 50,
      onFinish({ message, isAbort, isError }) {
        const usage = message.metadata?.usage;
        if (usage?.totalTokens) setTotalTokens((t) => t + usage.totalTokens!);
        if (isAbort && !stoppedByUser.current)
          setNotice("Відповідь перервано: модель надто довго мовчала (таймаут).");
        else if (!isError && message.metadata?.finishReason === "length")
          setNotice("Відповідь обрізана: досягнуто maxOutputTokens.");
        else if (!isError && message.metadata?.finishReason === "tool-calls")
          // Тема 4: останній крок закінчився викликом tool, а stopWhen не дав зробити наступний.
          setNotice("Модель зупинено лімітом кроків (stopWhen) до фінальної відповіді.");
        stoppedByUser.current = false;
      },
      onError(e) {
        // Не-2xx відповідь (наш JSON з 429/422/5xx) приходить як APICallError з тілом.
        const body = serverError(e);
        if (APICallError.isInstance(e) && e.statusCode === 429) {
          setRetryUntil(Date.now() + (body?.retryAfterSec ?? 10) * 1000);
          setNow(Date.now());
        }
      },
    });

  const pending = status === "submitted" || status === "streaming";
  const lastAssistant = messages.findLast((m) => m.role === "assistant");
  const lastMeta = lastAssistant?.metadata;

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, status]);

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

  function onSubmit(e?: FormEvent) {
    e?.preventDefault();
    if (!canSend) return;
    setNotice(null);
    clearError();
    void sendMessage({ text: input.trim() });
    setInput("");
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      onSubmit();
    }
  }

  function onStop() {
    stoppedByUser.current = true;
    void stop();
  }

  function reset() {
    void stop();
    setMessages([]);
    clearError();
    setNotice(null);
  }

  return (
    <div className="mx-auto flex h-dvh w-full max-w-6xl gap-6 p-4 sm:p-6">
      <section className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-950">
        <header className="flex items-center justify-between border-b border-zinc-200 px-5 py-3 dark:border-zinc-800">
          <div>
            <h1 className="text-base font-semibold">{title}</h1>
            <p className="text-xs text-zinc-500">{subtitle}</p>
          </div>
          <div className="flex items-center gap-2">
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

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-6">
          {messages.length === 0 && (
            <p className="mx-auto mt-16 max-w-sm text-center text-sm text-zinc-500">
              {emptyHint ?? "Напишіть щось, щоб почати."}
            </p>
          )}

          {!!lastMeta?.historyTrimmed && (
            <Notice>
              Старі повідомлення ({lastMeta.historyTrimmed}) не влізли в бюджет і не були
              надіслані моделі.
            </Notice>
          )}

          {messages.map((m) => (
            <Bubble key={m.id} message={m} />
          ))}

          {pending && (
            <div className="flex items-center gap-2 text-sm text-zinc-500">
              {/* status замість нашого pending + перевірки «чи є вже текст» */}
              {status === "submitted" ? "Модель думає…" : "Модель пише…"}
              <button onClick={onStop} className="ml-2 underline">
                стоп
              </button>
            </div>
          )}

          {notice && !pending && <Notice>{notice}</Notice>}

          {error && (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
              <span>
                {describeError(error)}
                {waitSec > 0 && ` Спробуйте через ${waitSec} с.`}
              </span>
              <button
                onClick={() => {
                  clearError();
                  void regenerate();
                }}
                disabled={pending || waitSec > 0}
                className="shrink-0 rounded-lg border border-current px-3 py-1 disabled:opacity-40"
              >
                Повторити
              </button>
            </div>
          )}

          <div ref={bottomRef} />
        </div>

        <form onSubmit={onSubmit} className="border-t border-zinc-200 p-3 dark:border-zinc-800">
          <div className="flex items-end gap-2 rounded-xl border border-zinc-300 bg-zinc-50 p-2 focus-within:border-zinc-500 dark:border-zinc-700 dark:bg-zinc-900">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKeyDown}
              rows={1}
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
                {/* Тема 4: кожен крок = окремий виклик моделі, позначений part step-start */}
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

/** Тіло нашої JSON-помилки (якщо сервер відповів не-2xx до старту стріму). */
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
    // Помилка ПОСЕРЕД стріму (статус був 200) — текст із onError на сервері.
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

function Bubble({ message }: { message: ToolsUIMessage }) {
  const isUser = message.role === "user";
  // Відповідь — це масив parts у порядку появи: step-start, tool-*, text, step-start, text...
  const blocks = message.parts.flatMap((part, i) => {
    if (part.type === "text") return part.text ? [<Text key={i} text={part.text} isUser={isUser} />] : [];
    // isToolUIPart звужує тип до `tool-${name}` (getCurrentTime | calculate | getWeather).
    if (isToolUIPart(part)) return [<ToolCard key={part.toolCallId} part={part} />];
    return []; // step-start, reasoning тощо — не показуємо
  });
  if (blocks.length === 0) return null;
  return (
    <div className={`flex flex-col gap-2 ${isUser ? "items-end" : "items-start"}`}>{blocks}</div>
  );
}

function Text({ text, isUser }: { text: string; isUser: boolean }) {
  return (
    <div
      className={`max-w-[80%] whitespace-pre-wrap rounded-2xl px-4 py-2.5 text-sm leading-relaxed ${
        isUser
          ? "rounded-br-md bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
          : "rounded-bl-md bg-zinc-100 text-zinc-900 dark:bg-zinc-900 dark:text-zinc-100"
      }`}
    >
      {text}
    </div>
  );
}

type ToolPart = Extract<ToolsUIMessage["parts"][number], { toolCallId: string }>;

/** Життєвий цикл tool-частини: input-streaming → input-available → output-available | output-error. */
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
