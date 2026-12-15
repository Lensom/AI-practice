"use client";

// UI for POST /api/chat (Topic 1, no streaming) and POST /api/chat/stream (Topic 2, SSE).
// The client keeps the whole history and sends it in full every time — the model is stateless.
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import Link from "next/link";
import { readSseStream } from "@/lib/sse";

type Role = "user" | "model";
type ChatMessage = { role: Role; text: string };

type Usage = {
  inputTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
};

type ChatOk = {
  text: string;
  finishReason?: string;
  model: string;
  historyTrimmed: number;
  usage: Usage;
};

type ChatErr = {
  error: string;
  reason?: string;
  retryAfterSec?: number;
  finishReason?: string;
};

/** What happened during the last request — shown in the "Under the hood" panel. */
type Mode = "stream" | "json";

type RequestInfo = {
  mode: Mode;
  status: number;
  ms: number;
  ttftMs?: number; // time to first token — the key streaming metric
  chunks?: number;
  sentMessages: number;
  remaining: string | null;
  ok?: ChatOk;
  err?: ChatErr;
};

const MAX_MESSAGE_CHARS = 4_000; // must match the limit in src/lib/chat.ts
// (not imported from there: that module pulls @google/genai into the client bundle)

/** Stopwatch: returns a function "how many ms have passed since start". */
function startTimer() {
  const started = performance.now();
  return () => Math.round(performance.now() - started);
}

export default function Chat() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryUntil, setRetryUntil] = useState<number | null>(null);
  const [now, setNow] = useState(0); // real time is set only in event handlers (not during render)
  const [info, setInfo] = useState<RequestInfo | null>(null);
  const [totalTokens, setTotalTokens] = useState(0);
  const [showPayload, setShowPayload] = useState(false);
  const [mode, setMode] = useState<Mode>("stream");

  const bottomRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, pending]);

  // Countdown after a 429
  useEffect(() => {
    if (!retryUntil) return;
    const id = setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (t >= retryUntil) setRetryUntil(null);
    }, 250);
    return () => clearInterval(id);
  }, [retryUntil]);

  const waitSec = retryUntil
    ? Math.max(0, Math.ceil((retryUntil - now) / 1000))
    : 0;
  const tooLong = input.length > MAX_MESSAGE_CHARS;
  const canSend = !pending && !waitSec && input.trim().length > 0 && !tooLong;

  async function send(history: ChatMessage[]) {
    setPending(true);
    setError(null);
    const controller = new AbortController();
    abortRef.current = controller;
    const elapsed = startTimer();
    let streamedText = ""; // what we've already shown the user — so it isn't lost if the stream breaks

    try {
      const res = await fetch(
        mode === "stream" ? "/api/chat/stream" : "/api/chat",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messages: history }),
          signal: controller.signal,
        },
      );
      const base = {
        mode,
        status: res.status,
        sentMessages: history.length,
        remaining: res.headers.get("RateLimit-Remaining"),
      };

      // An error BEFORE the stream starts — in both modes it's plain JSON with an HTTP status
      const isStream = res.headers
        .get("Content-Type")
        ?.startsWith("text/event-stream");
      if (!res.ok || !isStream) {
        const data = (await res
          .json()
          .catch(() => ({ error: "Invalid JSON from server" }))) as
          ChatOk | ChatErr;
        if (!res.ok || "error" in data) {
          failRequest({ ...base, ms: elapsed() }, res, data as ChatErr);
          return;
        }
        const ok = data as ChatOk;
        setInfo({ ...base, ms: elapsed(), ttftMs: elapsed(), ok });
        addTokens(ok.usage);
        setMessages([...history, { role: "model", text: ok.text }]);
        return;
      }

      // Stream: add an empty model reply and append each delta to it
      let ttftMs: number | undefined;
      let chunks = 0;
      for await (const e of readSseStream(res.body!)) {
        if (e.event === "delta") {
          ttftMs ??= elapsed();
          chunks++;
          streamedText += e.data.text;
          const text = streamedText;
          setMessages([...history, { role: "model", text }]);
          setInfo({ ...base, ms: elapsed(), ttftMs, chunks });
        } else if (e.event === "done") {
          const ok: ChatOk = { ...e.data, text: streamedText };
          setInfo({ ...base, ms: elapsed(), ttftMs, chunks, ok });
          addTokens(ok.usage);
        } else if (e.event === "error") {
          // The status was 200, but something broke midway
          setInfo({ ...base, ms: elapsed(), ttftMs, chunks, err: e.data });
          setError(
            streamedText
              ? `Відповідь обірвалась: ${e.data.error}`
              : describeError(502, e.data),
          );
        }
      }
    } catch (e) {
      if ((e as Error).name === "AbortError") setError("Запит скасовано.");
      else setError("Мережа недоступна або з'єднання обірвалось.");
    } finally {
      // Keep the part of the answer that already arrived in history; remove an empty reply
      if (!streamedText)
        setMessages((m) =>
          m.at(-1)?.role === "model" && !m.at(-1)!.text ? m.slice(0, -1) : m,
        );
      setPending(false);
      abortRef.current = null;
    }
  }

  function failRequest(
    base: Omit<RequestInfo, "err" | "ok">,
    res: Response,
    err: ChatErr,
  ) {
    setInfo({ ...base, err });
    setError(describeError(res.status, err));
    if (res.status === 429) {
      const sec =
        err.retryAfterSec ?? Number(res.headers.get("Retry-After") ?? 10);
      setRetryUntil(Date.now() + sec * 1000);
      setNow(Date.now());
    }
  }

  function addTokens(u: Usage) {
    setTotalTokens(
      (t) =>
        t +
        (u.inputTokens ?? 0) +
        (u.outputTokens ?? 0) +
        (u.thinkingTokens ?? 0),
    );
  }

  function onSubmit(e?: FormEvent) {
    e?.preventDefault();
    if (!canSend) return;
    const history: ChatMessage[] = [
      ...messages,
      { role: "user", text: input.trim() },
    ];
    setMessages(history);
    setInput("");
    void send(history);
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      onSubmit();
    }
  }

  // Retry after an error: the last reply is already the user's, send the same history
  const lastIsUser = messages.at(-1)?.role === "user";
  function retry() {
    if (lastIsUser && !pending && !waitSec) void send(messages);
  }

  function reset() {
    abortRef.current?.abort();
    setMessages([]);
    setError(null);
    setInfo(null);
  }

  return (
    <div className="mx-auto flex h-dvh w-full max-w-6xl gap-6 p-4 sm:p-6">
      {/* Chat */}
      <section className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-950">
        <header className="flex items-center justify-between border-b border-zinc-200 px-5 py-3 dark:border-zinc-800">
          <div>
            <h1 className="text-base font-semibold">Gemini Chat</h1>
            <p className="text-xs text-zinc-500">
              {mode === "stream"
                ? "Тема 2 · streaming (SSE)"
                : "Тема 1 · один запит без стрімінгу"}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <div className="flex rounded-lg bg-zinc-100 p-0.5 text-xs dark:bg-zinc-900">
              {(
                [
                  ["stream", "Стрім"],
                  ["json", "Без стріму"],
                ] as const
              ).map(([m, label]) => (
                <button
                  key={m}
                  onClick={() => setMode(m)}
                  disabled={pending}
                  className={`rounded-md px-2.5 py-1 ${
                    mode === m
                      ? "bg-white shadow-sm dark:bg-zinc-700"
                      : "text-zinc-500"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <Link
              href="/ai-sdk"
              className="rounded-lg px-3 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-900"
            >
              AI SDK →
            </Link>
            <Link
              href="/tools"
              className="rounded-lg px-3 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-900"
            >
              Tools →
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
            <div className="mx-auto mt-16 max-w-sm text-center text-sm text-zinc-500">
              <p className="mb-4">Напишіть щось, щоб почати.</p>
              <div className="flex flex-wrap justify-center gap-2">
                {[
                  "Поясни, що таке токен",
                  "Чому модель stateless?",
                  "Дай 3 ідеї для AI-продукту",
                ].map((s) => (
                  <button
                    key={s}
                    onClick={() => setInput(s)}
                    className="rounded-full border border-zinc-200 px-3 py-1.5 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-900"
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}

          {info?.ok && info.ok.historyTrimmed > 0 && (
            <Notice>
              Старі повідомлення ({info.ok.historyTrimmed}) не влізли в бюджет і
              не були надіслані моделі.
            </Notice>
          )}

          {messages.map((m, i) => (
            <Bubble key={i} message={m} />
          ))}

          {info?.ok?.finishReason === "MAX_TOKENS" && !pending && (
            <Notice>Відповідь обрізана: досягнуто maxOutputTokens.</Notice>
          )}

          {pending && (
            <div className="flex items-center gap-2 text-sm text-zinc-500">
              <span className="flex gap-1">
                <Dot delay="0ms" />
                <Dot delay="150ms" />
                <Dot delay="300ms" />
              </span>
              {messages.at(-1)?.role === "model"
                ? "Модель пише…"
                : "Модель думає…"}
              <button
                onClick={() => abortRef.current?.abort()}
                className="ml-2 underline"
              >
                {messages.at(-1)?.role === "model" ? "стоп" : "скасувати"}
              </button>
            </div>
          )}

          {error && (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
              <span>
                {error}
                {waitSec > 0 && ` Спробуйте через ${waitSec} с.`}
              </span>
              {lastIsUser && (
                <button
                  onClick={retry}
                  disabled={pending || waitSec > 0}
                  className="shrink-0 rounded-lg border border-current px-3 py-1 disabled:opacity-40"
                >
                  Повторити
                </button>
              )}
            </div>
          )}

          <div ref={bottomRef} />
        </div>

        <form
          onSubmit={onSubmit}
          className="border-t border-zinc-200 p-3 dark:border-zinc-800"
        >
          <div className="flex items-end gap-2 rounded-xl border border-zinc-300 bg-zinc-50 p-2 focus-within:border-zinc-500 dark:border-zinc-700 dark:bg-zinc-900">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKeyDown}
              rows={1}
              placeholder={
                waitSec
                  ? `Ліміт запитів — зачекайте ${waitSec} с`
                  : "Повідомлення… (Enter — надіслати)"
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

      {/* Under the hood */}
      <aside className="hidden w-80 shrink-0 flex-col gap-4 overflow-y-auto lg:flex">
        <Panel title="Останній запит">
          {!info ? (
            <p className="text-zinc-500">Ще не було запитів.</p>
          ) : (
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
              <Row label="HTTP">
                <span
                  className={
                    info.status < 300 ? "text-emerald-600" : "text-red-600"
                  }
                >
                  {info.status}
                </span>
              </Row>
              <Row label="Режим">
                {info.mode === "stream" ? "SSE-стрім" : "JSON"}
              </Row>
              {info.ttftMs !== undefined && (
                <Row label="TTFT">{info.ttftMs} мс</Row>
              )}
              <Row label="Повний час">{info.ms} мс</Row>
              {info.chunks !== undefined && (
                <Row label="Чанків">{info.chunks}</Row>
              )}
              <Row label="Надіслано">{info.sentMessages} повідомл.</Row>
              {info.remaining !== null && (
                <Row label="Ліміт/хв">залишилось {info.remaining}</Row>
              )}
              {info.ok && (
                <>
                  <Row label="Модель">{info.ok.model}</Row>
                  <Row label="finishReason">{info.ok.finishReason ?? "—"}</Row>
                  <Row label="Input">{info.ok.usage.inputTokens ?? "—"}</Row>
                  <Row label="Output">{info.ok.usage.outputTokens ?? "—"}</Row>
                  <Row label="Thinking">
                    {info.ok.usage.thinkingTokens ?? 0}
                  </Row>
                </>
              )}
              {info.err && (
                <>
                  <Row label="error">{info.err.error}</Row>
                  {info.err.reason && (
                    <Row label="reason">{info.err.reason}</Row>
                  )}
                  {info.err.finishReason && (
                    <Row label="finishReason">{info.err.finishReason}</Row>
                  )}
                </>
              )}
            </dl>
          )}
        </Panel>

        <Panel title="За сесію">
          <p>
            Витрачено токенів:{" "}
            <span className="font-mono font-medium">{totalTokens}</span>
          </p>
          <p className="mt-1 text-xs text-zinc-500">
            Денний бюджет рахує сервер (DAILY_TOKEN_BUDGET).
          </p>
        </Panel>

        <Panel title="Тіло наступного запиту">
          <p className="text-zinc-500">
            Модель нічого не пам&apos;ятає: клієнт щоразу шле всю історію (
            {messages.length} повідомл.).
          </p>
          <button
            onClick={() => setShowPayload((v) => !v)}
            className="mt-2 text-xs underline"
          >
            {showPayload ? "Сховати JSON" : "Показати JSON"}
          </button>
          {showPayload && (
            <pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-zinc-100 p-2 font-mono text-[11px] leading-snug dark:bg-zinc-900">
              {JSON.stringify({ messages }, null, 2)}
            </pre>
          )}
        </Panel>
      </aside>
    </div>
  );
}

function describeError(status: number, err: ChatErr): string {
  switch (status) {
    case 429:
      return err.reason === "budget"
        ? "Денний бюджет токенів вичерпано."
        : "Забагато запитів за хвилину.";
    case 422:
      return err.reason
        ? `Запит відхилено (${err.reason}).`
        : `Невалідний запит: ${err.error}`;
    case 502:
      return err.finishReason
        ? `Модель не повернула текст (finishReason: ${err.finishReason}).`
        : "Сервіс AI тимчасово недоступний.";
    case 504:
      return "Модель не відповіла вчасно (таймаут 30 с).";
    case 500:
      return `Помилка сервера: ${err.error}. Перевірте GEMINI_API_KEY.`;
    default:
      return `Помилка ${status}: ${err.error}`;
  }
}

function Bubble({ message }: { message: ChatMessage }) {
  const isUser = message.role === "user";
  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div
        className={`max-w-[80%] whitespace-pre-wrap rounded-2xl px-4 py-2.5 text-sm leading-relaxed ${
          isUser
            ? "rounded-br-md bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
            : "rounded-bl-md bg-zinc-100 text-zinc-900 dark:bg-zinc-900 dark:text-zinc-100"
        }`}
      >
        {message.text}
      </div>
    </div>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
      {children}
    </div>
  );
}

function Panel({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-2xl border border-zinc-200 bg-white p-4 text-sm shadow-sm dark:border-zinc-800 dark:bg-zinc-950">
      <h2 className="mb-3 text-xs font-semibold uppercase tracking-wide text-zinc-500">
        {title}
      </h2>
      {children}
    </div>
  );
}

function Row({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <>
      <dt className="text-zinc-500">{label}</dt>
      <dd className="truncate font-mono text-xs leading-5">{children}</dd>
    </>
  );
}

function Dot({ delay }: { delay: string }) {
  return (
    <span
      className="size-1.5 animate-bounce rounded-full bg-zinc-400"
      style={{ animationDelay: delay }}
    />
  );
}
