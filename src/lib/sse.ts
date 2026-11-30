// Мінімальний протокол Server-Sent Events поверх fetch-стріму.
// Чистий модуль без залежностей: працює і на сервері (кодування), і в браузері (парсинг).
//
// Формат однієї події:
//   event: delta
//   data: {"text":"При"}
//   <порожній рядок>

/** Події, які /api/chat/stream шле клієнту. */
export type StreamEvent =
  | { event: "delta"; data: { text: string } }
  | {
      event: "done";
      data: {
        finishReason?: string;
        model: string;
        historyTrimmed: number;
        usage: {
          inputTokens?: number;
          outputTokens?: number;
          thinkingTokens?: number;
        };
      };
    }
  // Помилка ПОСЕРЕД стріму: HTTP-статус уже 200, тож передаємо її всередині потоку.
  | { event: "error"; data: { error: string; finishReason?: string } };

export function encodeSse(e: StreamEvent): string {
  // JSON.stringify екранує переноси рядків, тож `data:` завжди один рядок.
  return `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`;
}

export type RawSseEvent = { event: string; data: string };

/**
 * Розбирає накопичений буфер на завершені події.
 * Мережеві чанки не збігаються з межами подій: подія може прийти шматками,
 * тож незавершений хвіст повертаємо як `rest` — він дочекається наступного чанка.
 */
export function parseSse(buffer: string): {
  events: RawSseEvent[];
  rest: string;
} {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const rest = blocks.pop() ?? ""; // останній блок ще не закритий порожнім рядком
  const events: RawSseEvent[] = [];

  for (const block of blocks) {
    let event = "message"; // значення за замовчуванням за специфікацією SSE
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue; // коментар (часто — keep-alive)
      const i = line.indexOf(":");
      const field = i === -1 ? line : line.slice(0, i);
      let value = i === -1 ? "" : line.slice(i + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") event = value;
      else if (field === "data") data.push(value);
    }
    if (data.length > 0) events.push({ event, data: data.join("\n") });
  }
  return { events, rest };
}

/**
 * Читає Response-стрім і віддає типізовані події по одній.
 * TextDecoder з { stream: true } — бо чанк може розрізати багатобайтний UTF-8 символ
 * (кожна кирилична літера — 2 байти).
 */
export async function* readSseStream(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<StreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += done
        ? decoder.decode()
        : decoder.decode(value, { stream: true });
      const { events, rest } = parseSse(done ? buffer + "\n\n" : buffer);
      buffer = rest;
      for (const e of events) {
        yield { event: e.event, data: JSON.parse(e.data) } as StreamEvent;
      }
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}
