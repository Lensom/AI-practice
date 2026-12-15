// Topic 8 — Prompt caching: shared logic for /api/cache/* and the /cache page.
//
// The idea of the cache: the provider stores computed states (KV) for the prompt PREFIX. The next request
// with the same prefix, token for token, doesn't recompute them → cheaper input tokens and lower TTFT.
//
//   [system: handbook ~6k tokens]  [user question]
//    ──────── stable prefix ─────  ─ variable tail ─
//
// Gemini has two modes:
//   • implicit — always on, from ~4096 prefix tokens (Gemini 3), no guarantees;
//   • explicit — we create a cache object with a TTL ourselves (caches.create) and pay for storage.
import type { GoogleLanguageModelOptions } from "@ai-sdk/google";
import { streamText, type LanguageModel, type LanguageModelUsage } from "ai";

/**
 * Model for the cache demo — separate from the chat's GEMINI_MODEL. Cache support depends on the model:
 *   • explicit — only models with supportedActions ∋ "createCachedContent" (models.list);
 *   • implicit — in our measurement gemini-3.5-flash gave ~90% cacheRead from the second request,
 *     and gemini-3.5-flash-lite gave 0 on identical requests.
 * An explicit cache is bound to the model: one created for A doesn't work with B.
 */
export const CACHE_MODEL = process.env.CACHE_MODEL ?? "gemini-3.5-flash";

// ─── 1. A large STATIC context ───────────────────────────────────────────────
//
// The implicit cache kicks in only on a long prefix, so we need a "document" of several
// thousand tokens. We generate it in code, but DETERMINISTICALLY: no Math.random() or dates.
// If the string differed between requests by even one character, the cache would never hit.

const ORIGINS = ["Китай", "Індія", "Японія", "Шрі-Ланка", "Кенія", "Тайвань", "Непал", "В'єтнам"];
const KINDS = ["зелений", "чорний", "улун", "білий", "пуер", "жовтий"];
const NAMES = [
  "Ранкова роса", "Гірський туман", "Срібна голка", "Червоний халат", "Жасминова перлина",
  "Золотий равлик", "Димний сосновий", "Мідний лист", "Нічний сад", "Весняний шовк",
  "Старий ліс", "Тихий берег", "Медова хмара", "Кам'яна стежка", "Вишневий вітер",
  "Річковий пісок", "Бамбукова тінь", "Сонячний схил", "Бурштинова чаша", "Морозна квітка",
];

/** Deterministic "pseudo-randomness": the same input → the same result on every run. */
const pick = <T,>(arr: readonly T[], i: number, salt: number) => arr[(i * 7 + salt * 13) % arr.length];

function catalogRow(i: number): string {
  const sku = `T-${String(i + 1).padStart(3, "0")}`;
  const name = `${pick(NAMES, i, 1)} ${Math.floor(i / NAMES.length) + 1}`;
  const kind = pick(KINDS, i, 2);
  const origin = pick(ORIGINS, i, 3);
  const price = 120 + ((i * 37) % 900); // UAH per 100 g
  const stock = (i * 53) % 41; // packs in stock; 0 = out of stock
  const temp = kind === "чорний" || kind === "пуер" ? 95 : kind === "улун" ? 90 : 80;
  const steep = 2 + (i % 4); // minutes
  return `| ${sku} | ${name} | ${kind} | ${origin} | ${price} | ${stock} | ${temp}°C, ${steep} хв |`;
}

export const CATALOG_SIZE = 160;

const CATALOG = Array.from({ length: CATALOG_SIZE }, (_, i) => catalogRow(i)).join("\n");

const POLICIES = `## Правила магазину «Листок»
1. Доставка Україною — 2–4 робочі дні. Безкоштовна від 1500 грн, інакше 80 грн.
2. Повернення — 14 днів, лише в закритій упаковці. Відкритий чай не повертається (харчовий продукт).
3. Знижка 10% на замовлення від 5 різних SKU. Знижки не сумуються з промокодами.
4. Якщо залишок = 0 — товару немає; пропонуй найближчий за видом і походженням, що є в наявності.
5. Ціни в каталозі — за 100 г. Мінімальне замовлення — 50 г (половина ціни).
6. Не вигадуй товарів, яких немає в каталозі. Якщо відповіді в довіднику немає — так і скажи.`;

/**
 * The system prompt is COMPLETELY static. The order is deliberate:
 * role → rules → catalog. Nothing variable (date, user name) goes in here.
 */
export const HANDBOOK_SYSTEM = `Ти — консультант чайного магазину «Листок». Відповідай українською, коротко, посилайся на SKU.
Використовуй ЛИШЕ дані з довідника нижче.

${POLICIES}

## Каталог (${CATALOG_SIZE} позицій)
| SKU | Назва | Вид | Походження | Ціна, грн/100 г | Залишок, уп. | Заварювання |
|---|---|---|---|---|---|---|
${CATALOG}`;

/**
 * ANTI-PATTERN for the demo: a variable value at the START of the system prompt.
 * The prefix diverges on the very first line → nothing can be cached, not even the 6k identical tokens after it.
 */
export function brokenHandbookSystem(now = new Date()): string {
  return `Поточний час сервера: ${now.toISOString()}\n${HANDBOOK_SYSTEM}`;
}

// ─── 2. Metrics ──────────────────────────────────────────────────────────────

export type CacheStats = {
  inputTokens: number;
  /** Read from cache (in Gemini — usageMetadata.cachedContentTokenCount). */
  cacheReadTokens: number;
  /** Processed "from scratch". */
  noCacheTokens: number;
  outputTokens: number;
  /** cacheRead / input, 0…1. The key cache metric. */
  hitRate: number;
};

/**
 * AI SDK v7 normalizes cache metrics of all providers into usage.inputTokenDetails.
 * cacheWriteTokens is always undefined for Google: writing to the implicit cache is free and invisible,
 * and an explicit cache is created by a separate call (caches.create), not in this request.
 */
export function cacheStats(usage: LanguageModelUsage): CacheStats {
  const inputTokens = usage.inputTokens ?? 0;
  const cacheReadTokens = usage.inputTokenDetails.cacheReadTokens ?? 0;
  return {
    inputTokens,
    cacheReadTokens,
    noCacheTokens: usage.inputTokenDetails.noCacheTokens ?? inputTokens - cacheReadTokens,
    outputTokens: usage.outputTokens ?? 0,
    hitRate: inputTokens > 0 ? cacheReadTokens / inputTokens : 0,
  };
}

// ─── 3. Explicit cache registry ──────────────────────────────────────────────
//
// A cache is a server-side RESOURCE on our API key: it costs money every hour while it lives,
// and it contains our data. So the client does NOT pass an arbitrary cache name and does NOT set the TTL:
//   • the server remembers which caches it created itself (the registry below) and accepts only those;
//   • the TTL is fixed by the server;
//   • the number of concurrent caches is limited — otherwise anyone could "run up" our storage bill.
// (An in-process registry is a learning simplification; in production — a DB/Redis.)

export const EXPLICIT_TTL_SECONDS = 300;
export const MAX_ACTIVE_CACHES = 3;

type CacheEntry = { name: string; model: string; expiresAt: number };

const g = globalThis as unknown as { explicitCaches?: Map<string, CacheEntry> };
const registry = (g.explicitCaches ??= new Map());

export function activeCaches(now = Date.now()): CacheEntry[] {
  for (const [name, e] of registry) if (e.expiresAt <= now) registry.delete(name);
  return [...registry.values()];
}

export function registerCache(entry: CacheEntry): void {
  registry.set(entry.name, entry);
}

/** Only a cache that WE created and that is still alive. */
export function findCache(name: unknown): CacheEntry | null {
  if (typeof name !== "string") return null;
  return activeCaches().find((e) => e.name === name) ?? null;
}

export function forgetCache(name: string): void {
  registry.delete(name);
}

// ─── 4. Question validation ──────────────────────────────────────────────────

export const MAX_QUESTION_CHARS = 500;

export function parseQuestion(body: unknown): { ok: true; question: string } | { ok: false; error: string } {
  const q = (body as { question?: unknown } | null)?.question;
  if (typeof q !== "string" || !q.trim()) return { ok: false, error: "`question` must be a non-empty string" };
  if (q.length > MAX_QUESTION_CHARS)
    return { ok: false, error: `\`question\` is longer than ${MAX_QUESTION_CHARS} chars` };
  return { ok: true, question: q.trim() };
}

// ─── 5. One request with measurement ─────────────────────────────────────────

export type CacheRunResult = CacheStats & {
  answer: string;
  /** Time to first token: prefill of the long prefix — exactly what the cache shortens. */
  ttftMs: number;
  totalMs: number;
};

/**
 * We stream (rather than generateText) to measure TTFT: the moment of the first text chunk.
 * The client gets JSON — here we care about the metrics, not "typing out" the answer.
 */
export async function runCacheRequest(options: {
  model: LanguageModel;
  instructions?: string;
  prompt: string;
  providerOptions?: { google: GoogleLanguageModelOptions };
  abortSignal?: AbortSignal;
}): Promise<CacheRunResult> {
  const started = Date.now();
  let ttftMs = -1;
  const result = streamText({
    ...options,
    maxOutputTokens: 512,
    temperature: 0, // the cache doesn't affect the answer; 0 — so answers are easier to compare
    // Minimal "thinking": otherwise TTFT would measure thinking time, not the prefill the cache shortens.
    reasoning: "minimal",
  });
  let answer = "";
  // fullStream, not textStream: streamText "swallows" errors into the stream (error parts),
  // and we need to rethrow them — the route turns them into a status via classifyAiError.
  for await (const part of result.fullStream) {
    if (part.type === "error") throw part.error;
    if (part.type !== "text-delta") continue;
    if (ttftMs < 0) ttftMs = Date.now() - started;
    answer += part.text;
  }
  const usage = await result.usage;
  return { ...cacheStats(usage), answer, ttftMs, totalMs: Date.now() - started };
}
