"use client";

// Тема 6 — чат переживає перезавантаження сторінки (localStorage).
//
// Чому не на сервері? Поки немає логіну, немає й «чийого» чату. localStorage — компроміс:
// лише цей браузер, лише цей пристрій, може бути вимкнений (приватний режим) або переповнений.
// Тому все в try/catch, а без сховища чат просто працює як раніше.
//
// Правила, які легко забути:
//   • зберігаємо НЕ на кожен чанк (десятки записів за секунду), а коли status став ready/error;
//   • формат з версією { v, messages } — щоб наступна версія застосунку змогла мігрувати старі дані;
//   • прочитане зі сховища — недовірені дані (їх міг змінити будь-який скрипт або старий формат):
//     перевіряємо форму, а сервер однаково валідує історію (parseUiMessages).
import { useEffect, useLayoutEffect, useRef } from "react";
import type { ChatStatus, UIMessage } from "ai";

const VERSION = 1;
const MAX_STORED = 100; // останні N повідомлень: localStorage має ~5 МБ на домен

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

  // Відновлення — один раз після гідратації. На сервері localStorage немає, тож первинний HTML
  // завжди «порожній чат», а layout-ефект підставляє збережене до першого малювання.
  useLayoutEffect(() => {
    if (restored.current) return;
    restored.current = true;
    const saved = load<M>(key);
    if (saved?.length) setMessages(saved);
  }, [key, setMessages]);

  useEffect(() => {
    if (!restored.current) return;
    if (status === "submitted" || status === "streaming") return; // не пишемо посеред стріму
    save(key, messages);
  }, [key, messages, status]);
}

function load<M extends UIMessage>(key: string): M[] | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return migrate<M>(JSON.parse(raw) as Stored);
  } catch {
    return null; // зіпсований JSON — починаємо з чистого чату, а не падаємо
  }
}

/** Точка розширення: коли зміниться формат, тут перетворюємо v1 → v2 замість того, щоб губити історію. */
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
    // QuotaExceededError або сховище вимкнене — чат працює й без збереження.
  }
}
