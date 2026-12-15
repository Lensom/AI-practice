// Pure tool logic — with NO dependency on "ai", zod or Next.js.
//
// Why a separate file (Topic 7): the same logic is now used by TWO "adapters":
//   • src/lib/tools.ts  — a tool() wrapper from the AI SDK (tools inside our app);
//   • mcp/server.ts     — a registerTool() wrapper from the MCP SDK (tools for any MCP client).
// The protocol is just a delivery mechanism. Business logic is written once.
//
// Hence: no imports here, only plain functions that throw an Error with human-readable text.

export const DEFAULT_TIMEZONE = "Europe/Kyiv";

// ─── Descriptions for the model ──────────────────────────────────────────────
// description is a PROMPT: the model picks a tool by it. Shared by both adapters,
// so the AI SDK and MCP don't diverge.
//
// Lesson from step 5: the old time description said "use it when asked about 'now'", and for
// "What's the weather in Lviv NOW?" the model called get_current_time. So now every description
// says not only "when yes" but also "when NOT", and the boundary between tools is named explicitly.
export const TOOL_DESCRIPTIONS = {
  currentTime:
    "Повертає поточні дату й час у вказаному часовому поясі. " +
    "Використовуй для питань «котра година», «яка сьогодні дата», «який день тижня», час в іншому місті. " +
    "НЕ використовуй для погоди: погода вже поточна, для неї є інструмент погоди.",
  calculate:
    "Точно обчислює арифметичний вираз. Підтримує + - * / % ^ і дужки. " +
    "Використовуй для будь-яких обчислень замість підрахунку «в голові».",
  weather:
    "Поточна (саме зараз) погода в місті: температура, відчувається як, вологість, вітер, опис. " +
    "Використовуй для БУДЬ-ЯКИХ питань про погоду, температуру, опади, вітер — зокрема «яка зараз погода». " +
    "Окремо дізнаватися час перед цим не потрібно.",
} as const;

// ─── 1. Current time ─────────────────────────────────────────────────────────

export type CurrentTime = { timezone: string; formatted: string; iso: string };

export function currentTime(timezone: string = DEFAULT_TIMEZONE): CurrentTime {
  const now = new Date();
  let formatted: string;
  try {
    formatted = new Intl.DateTimeFormat("uk-UA", {
      timeZone: timezone,
      dateStyle: "full",
      timeStyle: "short",
    }).format(now);
  } catch {
    throw new Error(`Unknown timezone "${timezone}". Use an IANA name like "Europe/Kyiv".`);
  }
  return { timezone, formatted, iso: now.toISOString() };
}

// ─── 2. Calculator ───────────────────────────────────────────────────────────
// ⚠️ Never eval(): the expression was written by the model, and the user influences the model.

/** Recursive descent: expr → term → unary → power → primary. Numbers and operators only. */
export function evaluate(source: string): number {
  const s = source.replace(/\s+/g, "");
  let i = 0;

  const fail = (msg: string): never => {
    throw new Error(`Invalid expression: ${msg}`);
  };

  function expr(): number {
    let v = term();
    while (s[i] === "+" || s[i] === "-") v = s[i++] === "+" ? v + term() : v - term();
    return v;
  }
  function term(): number {
    let v = unary();
    while (s[i] === "*" || s[i] === "/" || s[i] === "%") {
      const op = s[i++];
      const r = unary();
      if ((op === "/" || op === "%") && r === 0) fail("division by zero");
      v = op === "*" ? v * r : op === "/" ? v / r : v % r;
    }
    return v;
  }
  function unary(): number {
    if (s[i] === "-") {
      i++;
      return -unary();
    }
    if (s[i] === "+") {
      i++;
      return unary();
    }
    return power();
  }
  function power(): number {
    const base = primary();
    if (s[i] !== "^") return base;
    i++;
    return base ** unary(); // right-associative: 2^3^2 = 2^9
  }
  function primary(): number {
    if (s[i] === "(") {
      i++;
      const v = expr();
      if (s[i++] !== ")") fail("missing ')'");
      return v;
    }
    const m = /^\d+(\.\d+)?/.exec(s.slice(i));
    if (!m) fail(`unexpected "${s[i] ?? "end"}" at position ${i}`);
    i += m![0].length;
    return Number(m![0]);
  }

  const value = expr();
  if (i < s.length) fail(`unexpected "${s[i]}" at position ${i}`);
  if (!Number.isFinite(value)) fail("result is not a finite number");
  return value;
}

// ─── 3. Weather (Open-Meteo: free and keyless) ───────────────────────────────

const WEATHER_TIMEOUT_MS = 5_000;

const WMO_CODES: Record<number, string> = {
  0: "ясно",
  1: "переважно ясно",
  2: "мінлива хмарність",
  3: "хмарно",
  45: "туман",
  48: "паморозь",
  51: "мряка",
  53: "мряка",
  55: "сильна мряка",
  61: "невеликий дощ",
  63: "дощ",
  65: "сильний дощ",
  71: "невеликий сніг",
  73: "сніг",
  75: "сильний сніг",
  80: "зливи",
  81: "зливи",
  82: "сильні зливи",
  95: "гроза",
};

export type Weather =
  | { found: false; city: string }
  | {
      found: true;
      place: string;
      localTime: string;
      temperatureC: number;
      feelsLikeC: number;
      humidityPct: number;
      windMs: number;
      conditions: string;
    };

/**
 * Two requests: city → coordinates → weather.
 * `abortSignal` comes from the caller: "stop" in the chat (AI SDK) or
 * notifications/cancelled from an MCP client. Both abort the fetch too.
 */
export async function fetchWeather(city: string, abortSignal?: AbortSignal): Promise<Weather> {
  const signal = abortSignal
    ? AbortSignal.any([abortSignal, AbortSignal.timeout(WEATHER_TIMEOUT_MS)])
    : AbortSignal.timeout(WEATHER_TIMEOUT_MS);

  try {
    const geoUrl = new URL("https://geocoding-api.open-meteo.com/v1/search");
    geoUrl.search = new URLSearchParams({ name: city, count: "1", language: "uk" }).toString();
    const geo = await getJson<{
      results?: { name: string; country?: string; latitude: number; longitude: number }[];
    }>(geoUrl, signal);
    const place = geo.results?.[0];
    // "Not found" is not an exception but a normal result: the model will ask the user again.
    if (!place) return { found: false, city };

    const wUrl = new URL("https://api.open-meteo.com/v1/forecast");
    wUrl.search = new URLSearchParams({
      latitude: String(place.latitude),
      longitude: String(place.longitude),
      current: "temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code",
      wind_speed_unit: "ms",
      timezone: "auto",
    }).toString();
    const w = await getJson<{
      current: {
        time: string;
        temperature_2m: number;
        apparent_temperature: number;
        relative_humidity_2m: number;
        wind_speed_10m: number;
        weather_code: number;
      };
    }>(wUrl, signal);
    const c = w.current;

    // Only the needed fields: everything a tool returns goes into the model's context = tokens.
    return {
      found: true,
      place: [place.name, place.country].filter(Boolean).join(", "),
      localTime: c.time,
      temperatureC: c.temperature_2m,
      feelsLikeC: c.apparent_temperature,
      humidityPct: c.relative_humidity_2m,
      windMs: c.wind_speed_10m,
      conditions: WMO_CODES[c.weather_code] ?? `код ${c.weather_code}`,
    };
  } catch (err) {
    // Details (URL, stack) go only to the log. console.error writes to STDERR —
    // this matters for the stdio MCP server, where stdout is taken by the protocol.
    console.error("[tools] fetchWeather failed:", err);
    if (abortSignal?.aborted) throw new Error("Weather request was cancelled.");
    throw new Error("The weather service is unavailable right now.");
  }
}

async function getJson<T>(url: URL, signal: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url.host}`);
  return (await res.json()) as T;
}
