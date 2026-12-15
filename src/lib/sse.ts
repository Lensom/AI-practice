// A minimal Server-Sent Events protocol on top of a fetch stream.
// A pure module with no dependencies: works both on the server (encoding) and in the browser (parsing).
//
// Format of a single event:
//   event: delta
//   data: {"text":"Hel"}
//   <empty line>

/** Events that /api/chat/stream sends to the client. */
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
  // An error IN THE MIDDLE of the stream: the HTTP status is already 200, so we pass it inside the stream.
  | { event: "error"; data: { error: string; finishReason?: string } };

export function encodeSse(e: StreamEvent): string {
  // JSON.stringify escapes line breaks, so `data:` is always a single line.
  return `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`;
}

export type RawSseEvent = { event: string; data: string };

/**
 * Splits the accumulated buffer into complete events.
 * Network chunks don't align with event boundaries: an event may arrive in pieces,
 * so the incomplete tail is returned as `rest` — it waits for the next chunk.
 */
export function parseSse(buffer: string): {
  events: RawSseEvent[];
  rest: string;
} {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const rest = blocks.pop() ?? ""; // the last block isn't terminated by an empty line yet
  const events: RawSseEvent[] = [];

  for (const block of blocks) {
    let event = "message"; // the default value per the SSE spec
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue; // a comment (often a keep-alive)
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
 * Reads a Response stream and yields typed events one by one.
 * TextDecoder with { stream: true } — because a chunk may split a multi-byte UTF-8 character
 * (every Cyrillic letter is 2 bytes).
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
