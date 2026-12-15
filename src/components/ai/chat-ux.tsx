"use client";

// Topic 6 — small chat UX components: message actions, state badges, editing,
// a live region for screen readers, a "↓ New" button, remaining limits.
import type { ChatStatus } from "ai";
import { useState, type KeyboardEvent } from "react";
import type { ChatMetadata } from "@/lib/ai-sdk";
import type { Rating } from "@/hooks/use-ux-chat";
import { CopyButton } from "./markdown";

const btn =
  "rounded-md px-2 py-1 text-xs text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 disabled:opacity-40 dark:hover:bg-zinc-900 dark:hover:text-zinc-200";

/** Action row under an assistant answer. Shown AFTER the stream: buttons that appear and vanish on every chunk only get in the way. */
export function AssistantActions({
  getText,
  feedback,
  onFeedback,
  onRegenerate,
}: {
  getText: () => string;
  feedback?: Rating;
  onFeedback: (rating: Rating) => void;
  /** Only for the last answer: regenerate replaces exactly that one. */
  onRegenerate?: () => void;
}) {
  return (
    <div className="flex items-center gap-1">
      <CopyButton getText={getText} className={btn} />
      {onRegenerate && (
        <button type="button" onClick={onRegenerate} className={btn} title="Згенерувати інший варіант">
          ↻ Інший варіант
        </button>
      )}
      <span className="mx-1 h-4 w-px bg-zinc-200 dark:bg-zinc-800" aria-hidden />
      {(["up", "down"] as const).map((r) => (
        <button
          key={r}
          type="button"
          onClick={() => onFeedback(r)}
          aria-pressed={feedback === r}
          aria-label={r === "up" ? "Корисна відповідь" : "Погана відповідь"}
          className={`${btn} ${feedback === r ? "bg-zinc-200 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100" : ""}`}
        >
          {r === "up" ? "👍" : "👎"}
        </button>
      ))}
    </div>
  );
}

/** Why the answer is incomplete. Different reasons — different text: "you stopped it" ≠ "something broke". */
export function StateBadge({
  state,
  onRetry,
}: {
  state: ChatMetadata["clientState"];
  onRetry?: () => void;
}) {
  if (!state) return null;
  const stopped = state === "stopped";
  return (
    <div
      className={`flex items-center gap-2 rounded-lg px-2.5 py-1 text-xs ${
        stopped
          ? "bg-zinc-100 text-zinc-600 dark:bg-zinc-900 dark:text-zinc-400"
          : "bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300"
      }`}
    >
      <span>{stopped ? "■ Зупинено вами" : "⚠ Відповідь обірвалась — показано частину"}</span>
      {onRetry && (
        <button type="button" onClick={onRetry} className="underline">
          Повторити
        </button>
      )}
    </div>
  );
}

/** A user message with editing. Saving = a new branch of the conversation from this point. */
export function EditableUserMessage({
  text,
  disabled,
  hasFollowUps,
  onSubmit,
}: {
  text: string;
  disabled: boolean;
  hasFollowUps: boolean;
  onSubmit: (text: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);

  if (draft === null)
    return (
      <div className="group flex flex-col items-end gap-1">
        <div className="max-w-[80%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-zinc-900 px-4 py-2.5 text-sm text-white dark:bg-zinc-100 dark:text-zinc-900">
          {text}
        </div>
        <button
          type="button"
          onClick={() => setDraft(text)}
          disabled={disabled}
          // Visible on hover or keyboard focus — doesn't clutter the feed.
          className={`${btn} opacity-0 group-hover:opacity-100 focus-visible:opacity-100`}
        >
          ✎ Редагувати
        </button>
      </div>
    );

  const save = () => {
    const t = draft.trim();
    if (!t) return;
    setDraft(null);
    if (t !== text) onSubmit(t);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape") setDraft(null);
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      save();
    }
  };

  return (
    <div className="ml-auto flex w-full max-w-[80%] flex-col gap-2">
      <textarea
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKeyDown}
        aria-label="Редагування повідомлення"
        className="min-h-20 w-full resize-none rounded-xl border border-zinc-300 bg-white p-3 text-sm outline-none [field-sizing:content] focus:border-zinc-500 dark:border-zinc-700 dark:bg-zinc-900"
      />
      <div className="flex items-center justify-end gap-2 text-xs">
        {hasFollowUps && <span className="mr-auto text-zinc-500">Наступні відповіді буде замінено</span>}
        <button type="button" onClick={() => setDraft(null)} className={btn}>
          Скасувати
        </button>
        <button
          type="button"
          onClick={save}
          disabled={disabled || !draft.trim()}
          className="rounded-md bg-zinc-900 px-3 py-1 text-white disabled:opacity-30 dark:bg-zinc-100 dark:text-zinc-900"
        >
          Надіслати
        </button>
      </div>
    </div>
  );
}

/**
 * For screen readers. We do NOT make the message feed itself aria-live: the reader would announce
 * every chunk. We announce only state transitions — "answering", "done", "error".
 */
export function LiveRegion({ status, hasMessages }: { status: ChatStatus; hasMessages: boolean }) {
  const text =
    status === "submitted"
      ? "Запит надіслано"
      : status === "streaming"
        ? "Модель відповідає"
        : status === "error"
          ? "Помилка відповіді"
          : hasMessages
            ? "Відповідь готова"
            : "";
  return (
    <div role="status" aria-live="polite" className="sr-only">
      {text}
    </div>
  );
}

/** Appears only when the user has scrolled up AND something new arrived in the meantime. */
export function NewContentButton({ visible, onClick }: { visible: boolean; onClick: () => void }) {
  if (!visible) return null;
  return (
    <button
      type="button"
      onClick={onClick}
      className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium shadow-md hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:bg-zinc-800"
    >
      ↓ Нове повідомлення
    </button>
  );
}

/** The limit is visible BEFORE you hit a 429. */
export function RemainingBadge({ remaining }: { remaining: number | null }) {
  if (remaining === null) return null;
  const low = remaining <= 2;
  return (
    <span
      className={`rounded-full px-2 py-0.5 font-mono text-[11px] ${
        low ? "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300" : "text-zinc-500"
      }`}
      title="Скільки запитів лишилось у поточній хвилині"
    >
      {remaining} запит. / хв
    </span>
  );
}
