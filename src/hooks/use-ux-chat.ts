"use client";

// Тема 6 — useChat + усе, що робить AI-чат зручним. Спільне для /ai-sdk, /tools і /agent.
//
//   useChat (Теми 3–5)                    + useUxChat (Тема 6)
//   ─────────────────────────────────     ──────────────────────────────────────────────────
//   messages, status, sendMessage, stop    збереження в localStorage (usePersistedMessages)
//                                          stop() пам'ятає, що зупинив КОРИСТУВАЧ → бейдж «зупинено вами»
//                                          обрив (таймаут/мережа/помилка) → бейдж «обірвалось»
//                                          RateLimit-Remaining із заголовка відповіді
//                                          feedback 👍/👎 → metadata + POST /api/feedback
//                                          editMessage → sendMessage({ messageId }) обрізає хвіст
//                                          version — для «розумної» прокрутки
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type ChatOnFinishCallback, type UIMessage } from "ai";
import { useRef, useState } from "react";
import type { ChatMetadata } from "@/lib/ai-sdk";
import { usePersistedMessages } from "./use-persisted-messages";

type Options<M extends UIMessage> = {
  api: string;
  /** Текст повідомлення для копіювання й відгуку. За замовчуванням — усі text-частини. */
  toText?: (message: M) => string;
  onFinish?: ChatOnFinishCallback<M>;
  onError?: (error: Error) => void;
};

export type Rating = NonNullable<ChatMetadata["feedback"]>;

export function useUxChat<M extends UIMessage>({ api, toText = textOf, onFinish, onError }: Options<M>) {
  const [remaining, setRemaining] = useState<number | null>(null);
  const stoppedByUser = useRef(false);

  // Транспорт створюємо ОДИН раз: власний fetch, щоб прочитати заголовок ліміту.
  // useChat сам заголовків не показує — а користувачу корисно знати «лишилось 2 запити».
  const [transport] = useState(
    () =>
      new DefaultChatTransport<M>({
        api,
        fetch: async (input, init) => {
          const res = await fetch(input, init);
          const left = res.headers.get("RateLimit-Remaining");
          if (left !== null) setRemaining(Number(left));
          else if (res.status === 429) setRemaining(0);
          return res;
        },
      }),
  );

  const chat = useChat<M>({
    transport,
    throttle: 50,
    onFinish(event) {
      const { message, isAbort, isError } = event;
      // Часткова відповідь — цінність. Не викидаємо її, а чесно позначаємо, чому вона неповна.
      const state: ChatMetadata["clientState"] = isAbort
        ? stoppedByUser.current
          ? "stopped"
          : "interrupted" // abort без кліку = наш firstChunkMs/chunkMs таймаут на клієнті чи сервері
        : isError
          ? "interrupted"
          : undefined;
      if (state && message.parts.length > 0) patchMeta(message.id, { clientState: state });
      stoppedByUser.current = false;
      onFinish?.(event);
    },
    onError,
  });

  const { messages, setMessages, status } = chat;
  usePersistedMessages({ key: `chat:${api}`, messages, setMessages, status });

  /** metadata ставить і сервер (model, usage), і клієнт (clientState, feedback) — зливаємо, не перезаписуємо. */
  function patchMeta(id: string, patch: Partial<ChatMetadata>) {
    setMessages((all) =>
      all.map((m) =>
        m.id === id ? ({ ...m, metadata: { ...(m.metadata as ChatMetadata | undefined), ...patch } } as M) : m,
      ),
    );
  }

  function stop() {
    stoppedByUser.current = true;
    void chat.stop();
  }

  /** Повторний клік по тій самій оцінці знімає її. На сервер іде лише нова оцінка. */
  function setFeedback(message: M, rating: Rating) {
    const current = (message.metadata as ChatMetadata | undefined)?.feedback;
    const next = current === rating ? undefined : rating;
    patchMeta(message.id, { feedback: next });
    if (!next) return;

    // Сервер історію не зберігає, тож надсилаємо контекст разом з оцінкою: інакше 👎 нічого не скаже.
    const index = messages.findIndex((m) => m.id === message.id);
    const prompt = messages.slice(0, index).findLast((m) => m.role === "user");
    void fetch("/api/feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messageId: message.id,
        rating: next,
        source: api,
        model: (message.metadata as ChatMetadata | undefined)?.model,
        prompt: prompt ? toText(prompt) : "",
        response: toText(message),
      }),
    }).catch(() => {}); // відгук — не критичний шлях: мовчки, без помилки в UI
  }

  /** Замінює повідомлення користувача і все ПІСЛЯ нього, потім запускає генерацію заново. */
  function editMessage(id: string, text: string) {
    void chat.sendMessage({ text, messageId: id });
  }

  // Змінюється, коли росте вміст: нове повідомлення, новий чанк, зміна статусу.
  const last = messages.at(-1);
  const version = `${messages.length}:${last ? JSON.stringify(last.parts).length : 0}:${status}`;

  return { ...chat, stop, remaining, setFeedback, editMessage, version, toText };
}

export function textOf(message: UIMessage): string {
  return message.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
}
