// Тема 8 — Prompt caching: спільна логіка для /api/cache/* і сторінки /cache.
//
// Ідея кешу: провайдер зберігає обчислені стани (KV) для ПРЕФІКСА промпту. Наступний запит
// з тим самим префіксом токен у токен їх не перераховує → дешевші вхідні токени й менший TTFT.
//
//   [system: довідник ~6k токенів]  [питання користувача]
//    ─────── стабільний префікс ───  ── змінний хвіст ──
//
// Gemini має два режими:
//   • implicit — увімкнений завжди, від ~4096 токенів префікса (Gemini 3), без гарантій;
//   • explicit — ми самі створюємо об'єкт кешу з TTL (caches.create) і платимо за зберігання.
import type { GoogleLanguageModelOptions } from "@ai-sdk/google";
import { streamText, type LanguageModel, type LanguageModelUsage } from "ai";

/**
 * Модель для демо кешу — окремо від GEMINI_MODEL чату. Підтримка кешу залежить від моделі:
 *   • explicit — лише моделі з supportedActions ∋ "createCachedContent" (models.list);
 *   • implicit — у нашому замірі gemini-3.5-flash давав ~90% cacheRead з другого запиту,
 *     а gemini-3.5-flash-lite — 0 на ідентичних запитах.
 * Explicit-кеш прив'язаний до моделі: створений для A не працює з B.
 */
export const CACHE_MODEL = process.env.CACHE_MODEL ?? "gemini-3.5-flash";

// ─── 1. Великий СТАТИЧНИЙ контекст ───────────────────────────────────────────
//
// Implicit-кеш вмикається лише на довгому префіксі, тож нам потрібен «документ» на кілька
// тисяч токенів. Генеруємо його кодом, але ДЕТЕРМІНОВАНО: жодних Math.random() чи дат.
// Якби рядок відрізнявся між запитами хоча б одним символом — кеш не спрацював би ніколи.

const ORIGINS = ["Китай", "Індія", "Японія", "Шрі-Ланка", "Кенія", "Тайвань", "Непал", "В'єтнам"];
const KINDS = ["зелений", "чорний", "улун", "білий", "пуер", "жовтий"];
const NAMES = [
  "Ранкова роса", "Гірський туман", "Срібна голка", "Червоний халат", "Жасминова перлина",
  "Золотий равлик", "Димний сосновий", "Мідний лист", "Нічний сад", "Весняний шовк",
  "Старий ліс", "Тихий берег", "Медова хмара", "Кам'яна стежка", "Вишневий вітер",
  "Річковий пісок", "Бамбукова тінь", "Сонячний схил", "Бурштинова чаша", "Морозна квітка",
];

/** Детермінований «псевдовипадок»: однаковий вхід → однаковий результат при кожному запуску. */
const pick = <T,>(arr: readonly T[], i: number, salt: number) => arr[(i * 7 + salt * 13) % arr.length];

function catalogRow(i: number): string {
  const sku = `T-${String(i + 1).padStart(3, "0")}`;
  const name = `${pick(NAMES, i, 1)} ${Math.floor(i / NAMES.length) + 1}`;
  const kind = pick(KINDS, i, 2);
  const origin = pick(ORIGINS, i, 3);
  const price = 120 + ((i * 37) % 900); // грн за 100 г
  const stock = (i * 53) % 41; // упаковок на складі; 0 = немає
  const temp = kind === "чорний" || kind === "пуер" ? 95 : kind === "улун" ? 90 : 80;
  const steep = 2 + (i % 4); // хвилин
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
 * System prompt — ПОВНІСТЮ статичний. Порядок навмисний:
 * роль → правила → каталог. Нічого змінного (дата, ім'я користувача) сюди не потрапляє.
 */
export const HANDBOOK_SYSTEM = `Ти — консультант чайного магазину «Листок». Відповідай українською, коротко, посилайся на SKU.
Використовуй ЛИШЕ дані з довідника нижче.

${POLICIES}

## Каталог (${CATALOG_SIZE} позицій)
| SKU | Назва | Вид | Походження | Ціна, грн/100 г | Залишок, уп. | Заварювання |
|---|---|---|---|---|---|---|
${CATALOG}`;

/**
 * АНТИ-ПАТЕРН для демонстрації: змінне значення на ПОЧАТКУ system prompt.
 * Префікс розходиться вже на першому рядку → кешувати нічого, навіть 6k ідентичних токенів після нього.
 */
export function brokenHandbookSystem(now = new Date()): string {
  return `Поточний час сервера: ${now.toISOString()}\n${HANDBOOK_SYSTEM}`;
}

// ─── 2. Метрики ──────────────────────────────────────────────────────────────

export type CacheStats = {
  inputTokens: number;
  /** Прочитано з кешу (у Gemini — usageMetadata.cachedContentTokenCount). */
  cacheReadTokens: number;
  /** Оброблено «з нуля». */
  noCacheTokens: number;
  outputTokens: number;
  /** cacheRead / input, 0…1. Головна метрика кешу. */
  hitRate: number;
};

/**
 * AI SDK v7 нормалізує кеш-метрики всіх провайдерів у usage.inputTokenDetails.
 * cacheWriteTokens у Google завжди undefined: запис у implicit-кеш безкоштовний і невидимий,
 * а explicit-кеш створюється окремим викликом (caches.create), не в цьому запиті.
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

// ─── 3. Реєстр explicit-кешів ────────────────────────────────────────────────
//
// Кеш — це серверний РЕСУРС на нашому API-ключі: він коштує грошей щогодини, поки живий,
// і містить наші дані. Тому клієнт НЕ передає довільне ім'я кешу й НЕ задає TTL:
//   • сервер пам'ятає, які кеші створив сам (реєстр нижче), і приймає лише їх;
//   • TTL фіксований сервером;
//   • кількість одночасних кешів обмежена — інакше будь-хто «назбирає» нам рахунок за storage.
// (Реєстр у пам'яті процесу — навчальне спрощення; у продакшні — БД/Redis.)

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

/** Лише кеш, який створили МИ і який ще живий. */
export function findCache(name: unknown): CacheEntry | null {
  if (typeof name !== "string") return null;
  return activeCaches().find((e) => e.name === name) ?? null;
}

export function forgetCache(name: string): void {
  registry.delete(name);
}

// ─── 4. Валідація питання ────────────────────────────────────────────────────

export const MAX_QUESTION_CHARS = 500;

export function parseQuestion(body: unknown): { ok: true; question: string } | { ok: false; error: string } {
  const q = (body as { question?: unknown } | null)?.question;
  if (typeof q !== "string" || !q.trim()) return { ok: false, error: "`question` must be a non-empty string" };
  if (q.length > MAX_QUESTION_CHARS)
    return { ok: false, error: `\`question\` is longer than ${MAX_QUESTION_CHARS} chars` };
  return { ok: true, question: q.trim() };
}

// ─── 5. Один запит із заміром ────────────────────────────────────────────────

export type CacheRunResult = CacheStats & {
  answer: string;
  /** Time to first token: prefill довгого префікса — саме те, що кеш скорочує. */
  ttftMs: number;
  totalMs: number;
};

/**
 * Стрімимо (а не generateText), щоб виміряти TTFT: момент першого текстового чанка.
 * Клієнту віддаємо JSON — тут нас цікавлять метрики, а не «друкування» відповіді.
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
    temperature: 0, // кеш на відповідь не впливає; 0 — щоб відповіді було легше порівнювати
    // Мінімум «роздумів»: інакше TTFT міряв би час thinking, а не prefill, який скорочує кеш.
    reasoning: "minimal",
  });
  let answer = "";
  // fullStream, а не textStream: streamText «ковтає» помилки в потік (error-частини),
  // а нам треба кинути їх далі — роут перетворить на статус через classifyAiError.
  for await (const part of result.fullStream) {
    if (part.type === "error") throw part.error;
    if (part.type !== "text-delta") continue;
    if (ttftMs < 0) ttftMs = Date.now() - started;
    answer += part.text;
  }
  const usage = await result.usage;
  return { ...cacheStats(usage), answer, ttftMs, totalMs: Date.now() - started };
}
