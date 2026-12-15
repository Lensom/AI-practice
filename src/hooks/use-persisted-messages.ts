"use client";

// Topic 6 — the chat survives a page reload (localStorage).
//
// Why not on the server? Without login there is no "whose" chat. localStorage is a compromise:
// only this browser, only this device, may be disabled (private mode) or full.
// So everything is in try/catch, and without storage the chat just works as before.
//
// Rules that are easy to forget:
//   • save NOT on every chunk (dozens of writes per second), but when status becomes ready/error;
//   • a versioned format { v, messages } — so the next app version can migrate old data;
//   • what's read from storage is untrusted data (any script or an old format could have changed it):
//     we check the shape, and the server validates the history anyway (parseUiMessages).
import { useEffect, useLayoutEffect, useRef } from "react";
import type { ChatStatus, UIMessage } from "ai";

const VERSION = 1;
const MAX_STORED = 100; // the last N messages: localStorage has ~5 MB per domain

type Stored = { v: number; savedAt: string; messages: unknown };

export function usePersistedMessages<M extends UIMessage>({
  key,
  messages,
  setMessages,
  status,
}: {
  key: string;
  messages: M[];
  setMessages: (messages: M[]) => void;
  status: ChatStatus;
}) {
  const restored = useRef(false);

  // Restore — once after hydration. There's no localStorage on the server, so the initial HTML
  // is always an "empty chat", and a layout effect fills in the saved one before the first paint.
  useLayoutEffect(() => {
    if (restored.current) return;
    restored.current = true;
    const saved = load<M>(key);
    if (saved?.length) setMessages(saved);
  }, [key, setMessages]);

  useEffect(() => {
    if (!restored.current) return;
    if (status === "submitted" || status === "streaming") return; // don't write mid-stream
    save(key, messages);
  }, [key, messages, status]);
}

function load<M extends UIMessage>(key: string): M[] | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return migrate<M>(JSON.parse(raw) as Stored);
  } catch {
    return null; // corrupted JSON — start with a clean chat instead of crashing
  }
}

/** Extension point: when the format changes, convert v1 → v2 here instead of losing history. */
function migrate<M extends UIMessage>(data: Stored): M[] | null {
  if (data?.v !== VERSION || !Array.isArray(data.messages)) return null;
  return data.messages.filter(isMessageShape) as M[];
}

function isMessageShape(m: unknown): boolean {
  const x = m as Partial<UIMessage> | null;
  return (
    typeof x === "object" &&
    x !== null &&
    typeof x.id === "string" &&
    (x.role === "user" || x.role === "assistant") &&
    Array.isArray(x.parts)
  );
}

function save(key: string, messages: UIMessage[]) {
  try {
    if (messages.length === 0) {
      localStorage.removeItem(key);
      return;
    }
    const data: Stored = {
      v: VERSION,
      savedAt: new Date().toISOString(),
      messages: messages.slice(-MAX_STORED),
    };
    localStorage.setItem(key, JSON.stringify(data));
  } catch {
    // QuotaExceededError or storage disabled — the chat works without persistence.
  }
}
