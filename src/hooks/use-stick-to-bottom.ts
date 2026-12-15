"use client";

// Topic 6 — "smart" chat scrolling.
//
// Before: scrollIntoView on every chunk. The user scrolled up to reread an answer —
// and the stream yanks them down every second. Impossible to read.
//
// Now: stick to the bottom ONLY if the user is already at the bottom. Scrolled up — we leave them
// alone and show a "↓ New" button if new content appeared in the meantime.
import { useCallback, useLayoutEffect, useRef, useState, type UIEvent } from "react";

const THRESHOLD_PX = 64; // "almost at the bottom" counts as the bottom: inertial scrolling rarely reaches 0

/** @param version — any value that changes when the content grows (message count + length of the last one). */
export function useStickToBottom(version: string | number) {
  const ref = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  // Content version at the moment the user scrolled up. Changed since then → "there's something new".
  const [leftAt, setLeftAt] = useState<string | number | null>(null);

  const onScroll = useCallback(
    (e: UIEvent<HTMLElement>) => {
      const el = e.currentTarget;
      const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < THRESHOLD_PX;
      if (bottom === atBottomRef.current) return;
      atBottomRef.current = bottom;
      setAtBottom(bottom);
      setLeftAt(bottom ? null : version);
    },
    [version],
  );

  // useLayoutEffect, not useEffect: scroll BEFORE the browser paints the frame — no "jitter".
  useLayoutEffect(() => {
    const el = ref.current;
    // behavior "auto" (instant): smooth on every chunk stacks animations on top of each other.
    if (el && atBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [version]);

  const scrollToBottom = useCallback((smooth = true) => {
    const el = ref.current;
    if (!el) return;
    atBottomRef.current = true; // subsequent chunks will stick again
    setAtBottom(true);
    setLeftAt(null);
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  }, []);

  return { scrollRef: ref, onScroll, atBottom, hasNew: !atBottom && leftAt !== version, scrollToBottom };
}
