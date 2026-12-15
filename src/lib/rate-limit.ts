// Обмеження витрат на клієнта: (1) кількість запитів за хвилину, (2) денний бюджет токенів.
//
// ⚠️ Сховище тут — пам'ять процесу. Це працює лише з ОДНИМ інстансом сервера.
// На Vercel / кількох репліках кожен інстанс має свої лічильники, а після рестарту вони
// обнуляються. У продакшні той самий інтерфейс реалізують на Redis (напр. Upstash):
// INCR + EXPIRE для вікна, INCRBY для токенів.

export const REQUESTS_PER_MINUTE = Number(
  process.env.RATE_LIMIT_PER_MINUTE ?? 10,
);
export const DAILY_TOKEN_BUDGET = Number(
  process.env.DAILY_TOKEN_BUDGET ?? 50_000,
);

type Counter = { value: number; resetAt: number };

// globalThis — щоб лічильники пережили hot reload у dev (як і клієнт Gemini)
const g = globalThis as unknown as { rateLimitStore?: Map<string, Counter> };
const store = (g.rateLimitStore ??= new Map());

/** Лічильник із фіксованим вікном: повертає поточне значення після додавання `by`. */
function bump(
  key: string,
  by: number,
  windowEndsAt: number,
  now: number,
): Counter {
  let c = store.get(key);
  if (!c || c.resetAt <= now) {
    c = { value: 0, resetAt: windowEndsAt };
    store.set(key, c);
  }
  c.value += by;
  return c;
}

function nextUtcMidnight(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

// Прибирання протухлих ключів, щоб Map не росла безкінечно
function sweep(now: number) {
  if (store.size < 10_000) return;
  for (const [k, c] of store) if (c.resetAt <= now) store.delete(k);
}

export type LimitResult =
  | { ok: true; remaining: number }
  | { ok: false; reason: "rate" | "budget"; retryAfterSec: number };

/**
 * Викликати ДО звернення до моделі. Сам запит теж рахується (навіть якщо далі буде 422).
 * `perMinute` — для endpoint'ів з іншим профілем навантаження (Тема 7: /api/mcp — один хід чату
 * дає кілька MCP-запитів: initialize + tools/list + tools/call…).
 */
export function checkLimits(
  clientId: string,
  now = Date.now(),
  perMinute = REQUESTS_PER_MINUTE,
): LimitResult {
  sweep(now);

  const minute = bump(`rpm:${clientId}`, 1, now + 60_000, now);
  if (minute.value > perMinute) {
    return {
      ok: false,
      reason: "rate",
      retryAfterSec: Math.ceil((minute.resetAt - now) / 1000),
    };
  }

  const tokens = bump(`tok:${clientId}`, 0, nextUtcMidnight(now), now);
  if (tokens.value >= DAILY_TOKEN_BUDGET) {
    return {
      ok: false,
      reason: "budget",
      retryAfterSec: Math.ceil((tokens.resetAt - now) / 1000),
    };
  }

  return { ok: true, remaining: perMinute - minute.value };
}

/**
 * Викликати ПІСЛЯ успішної відповіді з usageMetadata.totalTokenCount
 * (input + output + thinking — платимо за всі).
 * Бюджет перевіряється до запиту, а списується після, тож один запит може трохи
 * перевищити ліміт — це свідомий компроміс: точну вартість наперед не знаємо.
 */
export function recordTokens(
  clientId: string,
  tokens: number,
  now = Date.now(),
) {
  if (tokens > 0) bump(`tok:${clientId}`, tokens, nextUtcMidnight(now), now);
}

/**
 * Хто робить запит. Поки немає автентифікації — IP.
 * ⚠️ x-forwarded-for легко підробити, якщо перед сервером немає довіреного проксі
 * (Vercel, Nginx), який його перезаписує. Коли з'явиться логін — тут має бути userId.
 */
export function getClientId(request: Request): string {
  const forwarded = request.headers
    .get("x-forwarded-for")
    ?.split(",")[0]
    ?.trim();
  return forwarded || request.headers.get("x-real-ip") || "local";
}
