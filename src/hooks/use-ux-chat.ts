"use client";

// Topic 6 — useChat + everything that makes an AI chat pleasant. Shared by /ai-sdk, /tools and /agent.
//
//   useChat (Topics 3–5)                  + useUxChat (Topic 6)
//   ─────────────────────────────────     ──────────────────────────────────────────────────
//   messages, status, sendMessage, stop    persistence in localStorage (usePersistedMessages)
//                                          stop() remembers that the USER stopped it → "stopped by you" badge
//                                          broken off (timeout/network/error) → "interrupted" badge
//                                          RateLimit-Remaining from the response header
//                                          feedback 👍/👎 → metadata + POST /api/feedback
//                                          editMessage → sendMessage({ messageId }) cuts off the tail
//                                          version — for "smart" scrolling
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type ChatOnFinishCallback, type UIMessage } from "ai";
import { useRef, useState } from "react";
import type { ChatMetadata } from "@/lib/ai-sdk";
import { usePersistedMessages } from "./use-persisted-messages";

type Options<M extends UIMessage> = {
  api: string;
  /** Message text for copying and feedback. By default — all text parts. */
  toText?: (message: M) => string;
  onFinish?: ChatOnFinishCallback<M>;
  onError?: (error: Error) => void;
};

export type Rating = NonNullable<ChatMetadata["feedback"]>;

export function useUxChat<M extends UIMessage>({ api, toText = textOf, onFinish, onError }: Options<M>) {
  const [remaining, setRemaining] = useState<number | null>(null);
  const stoppedByUser = useRef(false);

  // The transport is created ONCE: a custom fetch to read the limit header.
  // useChat doesn't expose headers itself — but it's useful for the user to know "2 requests left".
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
      // A partial answer has value. We don't throw it away, we honestly mark why it's incomplete.
      const state: ChatMetadata["clientState"] = isAbort
        ? stoppedByUser.current
          ? "stopped"
          : "interrupted" // abort without a click = our firstChunkMs/chunkMs timeout on the client or server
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

  /** metadata is set both by the server (model, usage) and the client (clientState, feedback) — merge, don't overwrite. */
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

  /** Clicking the same rating again removes it. Only a new rating goes to the server. */
  function setFeedback(message: M, rating: Rating) {
    const current = (message.metadata as ChatMetadata | undefined)?.feedback;
    const next = current === rating ? undefined : rating;
    patchMeta(message.id, { feedback: next });
    if (!next) return;

    // The server doesn't store history, so we send the context with the rating: otherwise a 👎 says nothing.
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
    }).catch(() => {}); // feedback is not a critical path: silently, without an error in the UI
  }

  /** Replaces the user message and everything AFTER it, then runs generation again. */
  function editMessage(id: string, text: string) {
    void chat.sendMessage({ text, messageId: id });
  }

  // Changes when the content grows: a new message, a new chunk, a status change.
  const last = messages.at(-1);
  const version = `${messages.length}:${last ? JSON.stringify(last.parts).length : 0}:${status}`;

  return { ...chat, stop, remaining, setFeedback, editMessage, version, toText };
}

export function textOf(message: UIMessage): string {
  return message.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
}
