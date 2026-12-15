"use client";

// Тема 6 — «розумна» прокрутка чату.
//
// Було: scrollIntoView на кожен чанк. Користувач прокрутив угору, щоб перечитати відповідь, —
// а стрім щосекунди смикає його вниз. Читати неможливо.
//
// Стало: прилипаємо до низу, ЛИШЕ якщо користувач уже внизу. Відійшов угору — лишаємо його
// в спокої й показуємо кнопку «↓ Нове», якщо за цей час з'явився новий вміст.
import { useCallback, useLayoutEffect, useRef, useState, type UIEvent } from "react";

const THRESHOLD_PX = 64; // «майже внизу» — теж внизу: інерційна прокрутка рідко доходить до 0

/** @param version — будь-яке значення, що змінюється, коли росте вміст (кількість повідомлень + довжина останнього). */
export function useStickToBottom(version: string | number) {
  const ref = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  // Версія вмісту в момент, коли користувач пішов угору. Змінилась відтоді → «є нове».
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

  // useLayoutEffect, а не useEffect: прокручуємо ДО того, як браузер намалює кадр, — без «смикання».
  useLayoutEffect(() => {
    const el = ref.current;
    // behavior "auto" (миттєво): smooth на кожен чанк стрімить анімації одна поверх одної.
    if (el && atBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [version]);

  const scrollToBottom = useCallback((smooth = true) => {
    const el = ref.current;
    if (!el) return;
    atBottomRef.current = true; // наступні чанки знову прилипатимуть
    setAtBottom(true);
    setLeftAt(null);
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  }, []);

  return { scrollRef: ref, onScroll, atBottom, hasNew: !atBottom && leftAt !== version, scrollToBottom };
}
