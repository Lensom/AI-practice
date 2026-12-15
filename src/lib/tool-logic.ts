// Чиста логіка інструментів — БЕЗ залежності від "ai", zod чи Next.js.
//
// Навіщо окремий файл (Тема 7): ту саму логіку тепер використовують ДВА «адаптери»:
//   • src/lib/tools.ts  — обгортка tool() з AI SDK (інструменти всередині нашого застосунку);
//   • mcp/server.ts     — обгортка registerTool() з MCP SDK (інструменти для будь-якого MCP-клієнта).
// Протокол — це лише спосіб доставки. Бізнес-логіка пишеться один раз.
//
// Тому тут: жодних імпортів, лише звичайні функції, які кидають Error з людським текстом.

export const DEFAULT_TIMEZONE = "Europe/Kyiv";

// ─── Описи для моделі ────────────────────────────────────────────────────────
// description — це ПРОМПТ: за ним модель обирає інструмент. Спільні для обох адаптерів,
// щоб AI SDK і MCP не розходились.
//
// Урок кроку 5: старий опис часу казав «використовуй, коли питають про «зараз»», і на
// «Яка ЗАРАЗ погода у Львові?» модель кликала get_current_time. Тому тепер кожен опис
// каже не лише «коли так», а й «коли НІ», і межа між інструментами названа явно.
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

// ─── 1. Поточний час ─────────────────────────────────────────────────────────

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

// ─── 2. Калькулятор ──────────────────────────────────────────────────────────
// ⚠️ Ніколи не eval(): вираз написала модель, а на неї впливає користувач.

/** Рекурсивний спуск: expr → term → unary → power → primary. Лише числа й оператори. */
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
    return base ** unary(); // правоасоціативний: 2^3^2 = 2^9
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

// ─── 3. Погода (Open-Meteo: безкоштовно і без ключа) ─────────────────────────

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
 * Два запити: місто → координати → погода.
 * `abortSignal` — від того, хто викликає: «стоп» у чаті (AI SDK) або
 * notifications/cancelled від MCP-клієнта. Обидва обривають і fetch.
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
    // «Не знайдено» — не виняток, а нормальний результат: модель перепитає користувача.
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

    // Лише потрібні поля: усе, що повернув tool, піде в контекст моделі = токени.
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
    // Деталі (URL, стек) — лише в лог. console.error пише в STDERR —
    // це важливо для stdio-MCP-сервера, де stdout зайнятий протоколом.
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
