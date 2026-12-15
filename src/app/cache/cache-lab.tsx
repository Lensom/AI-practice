"use client";
// Topic 8 — a lab page: send requests with a stable/broken prefix and watch
// how many input tokens are read from cache and how TTFT changes.
//
// We take only TYPES from prompt-cache.ts: the module itself is server-side (pulls in @google/genai).
import { useEffect, useState } from "react";
import type { CacheRunResult } from "@/lib/prompt-cache";

type Mode = "stable" | "broken" | "explicit";

type Row = CacheRunResult & { id: number; mode: Mode; question: string; model: string };

type ExplicitCache = { name: string; model: string; expiresAt: number; cachedTokens: number | null };

const QUESTIONS = [
  "Скільки коштує T-042 і чи є він у наявності?",
  "Порадь зелений чай з Японії, який є на складі.",
  "Яка температура заварювання для T-017?",
  "Чи можна повернути відкритий пуер?",
  "Що дешевше: T-003 чи T-120?",
];

const MODE_LABEL: Record<Mode, string> = {
  stable: "implicit · стабільний",
  broken: "implicit · зламаний",
  explicit: "explicit",
};

let nextId = 1;

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${res.status}: ${(data as { error?: string }).error ?? res.statusText}`);
  return data as T;
}

export default function CacheLab() {
  const [question, setQuestion] = useState(QUESTIONS[0]);
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cache, setCache] = useState<ExplicitCache | null>(null);
  const now = useNow(cache ? 1000 : null);

  const expired = cache !== null && cache.expiresAt <= now;

  async function run(label: string, fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  const addRow = (mode: Mode, q: string, r: CacheRunResult & { model: string }) =>
    setRows((prev) => [...prev, { ...r, id: nextId++, mode, question: q }]);

  const askImplicit = async (mode: "stable" | "broken", q: string) =>
    addRow(mode, q, await postJson<CacheRunResult & { model: string }>("/api/cache/implicit", { question: q, mode }));

  /** Series: 3 DIFFERENT questions in a row. Same prefix → from the 2nd request we expect cacheRead > 0. */
  const series = (mode: "stable" | "broken") =>
    run(`Серія ${mode}`, async () => {
      for (const q of QUESTIONS.slice(0, 3)) await askImplicit(mode, q);
    });

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6 p-6">
      <header>
        <h1 className="text-2xl font-semibold">Prompt caching</h1>
        <p className="text-sm text-zinc-500">
          Тема 8 · system prompt = довідник чайного магазину (~кілька тисяч токенів), питання — в кінці.
        </p>
      </header>

      <Panel title="Питання">
        <div className="flex flex-col gap-2 sm:flex-row">
          <input
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            maxLength={500}
            className="flex-1 rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
          />
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {QUESTIONS.map((q) => (
            <button
              key={q}
              onClick={() => setQuestion(q)}
              className="rounded-full border border-zinc-200 px-2.5 py-1 text-xs text-zinc-600 hover:bg-zinc-100 dark:border-zinc-800 dark:text-zinc-400 dark:hover:bg-zinc-900"
            >
              {q}
            </button>
          ))}
        </div>
      </Panel>

      <div className="grid gap-6 md:grid-cols-2">
        <Panel title="1 · Implicit (автоматичний)">
          <p className="mb-3 text-xs text-zinc-500">
            Коду для кешу немає. <b>Стабільний</b>: system однаковий щоразу. <b>Зламаний</b>: на початку system —
            поточний час, тож префікс щоразу інший.
          </p>
          <div className="flex flex-wrap gap-2">
            <Btn disabled={busy} onClick={() => run("stable", () => askImplicit("stable", question))}>
              Стабільний ×1
            </Btn>
            <Btn disabled={busy} onClick={() => run("broken", () => askImplicit("broken", question))} tone="warn">
              Зламаний ×1
            </Btn>
            <Btn disabled={busy} onClick={() => series("stable")}>
              Серія стабільний ×3
            </Btn>
            <Btn disabled={busy} onClick={() => series("broken")} tone="warn">
              Серія зламаний ×3
            </Btn>
          </div>
        </Panel>

        <Panel title="2 · Explicit (caches.create)">
          <p className="mb-3 text-xs text-zinc-500">
            Довідник кладемо в окремий об&apos;єкт кешу з TTL. Знижка гарантована, але зберігання платне — видаляйте,
            коли не потрібен.
          </p>
          {!cache || expired ? (
            <div className="space-y-2">
              {expired && <p className="text-xs text-amber-600">Кеш {cache?.name} прострочено (TTL).</p>}
              <Btn
                disabled={busy}
                onClick={() =>
                  run("create", async () => setCache(await postJson<ExplicitCache>("/api/cache/explicit", { action: "create" })))
                }
              >
                Створити кеш
              </Btn>
            </div>
          ) : (
            <div className="space-y-2 text-xs">
              <div className="font-mono break-all">{cache.name}</div>
              <div className="text-zinc-500">
                {cache.model} · {cache.cachedTokens ?? "?"} токенів у кеші · живе ще{" "}
                <span className="font-mono">{Math.max(0, Math.round((cache.expiresAt - now) / 1000))} с</span>
              </div>
              <div className="flex flex-wrap gap-2">
                <Btn
                  disabled={busy}
                  onClick={() =>
                    run("ask", async () =>
                      addRow(
                        "explicit",
                        question,
                        await postJson<CacheRunResult & { model: string }>("/api/cache/explicit", {
                          action: "ask",
                          name: cache.name,
                          question,
                        }),
                      ),
                    )
                  }
                >
                  Запитати з кешем
                </Btn>
                <Btn
                  disabled={busy}
                  tone="warn"
                  onClick={() =>
                    run("delete", async () => {
                      await postJson("/api/cache/explicit", { action: "delete", name: cache.name });
                      setCache(null);
                    })
                  }
                >
                  Видалити кеш
                </Btn>
              </div>
            </div>
          )}
        </Panel>
      </div>

      {error && (
        <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
          {error}
        </p>
      )}
      <p aria-live="polite" className="sr-only">
        {busy ? "Виконується запит" : ""}
      </p>

      <Panel title={`Результати${busy ? " · виконується…" : ""}`}>
        {rows.length === 0 ? (
          <p className="text-xs text-zinc-500">
            Почніть із «Серія стабільний ×3»: перший запит заповнює кеш, наступні мають показати cacheRead &gt; 0.
            Implicit-кеш не гарантований — інколи попадання немає навіть зі стабільним префіксом.
          </p>
        ) : (
          <ResultsTable rows={rows} onClear={() => setRows([])} />
        )}
      </Panel>
    </div>
  );
}

function ResultsTable({ rows, onClear }: { rows: Row[]; onClear: () => void }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-xs">
        <thead className="text-zinc-500">
          <tr>
            <th className="py-1 pr-2">#</th>
            <th className="pr-2">Режим</th>
            <th className="pr-2">Питання</th>
            <th className="pr-2 text-right">input</th>
            <th className="pr-2 text-right">з кешу</th>
            <th className="pr-2">hit rate</th>
            <th className="pr-2 text-right">TTFT</th>
            <th className="text-right">усього</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-t border-zinc-100 align-top dark:border-zinc-900">
              <td className="py-1.5 pr-2 text-zinc-500">{r.id}</td>
              <td className="pr-2 whitespace-nowrap">
                {MODE_LABEL[r.mode]}
                <div className="text-[10px] text-zinc-400">{r.model}</div>
              </td>
              <td className="pr-2">
                <details>
                  <summary className="cursor-pointer">{r.question}</summary>
                  <p className="mt-1 whitespace-pre-wrap text-zinc-600 dark:text-zinc-400">{r.answer}</p>
                </details>
              </td>
              <td className="pr-2 text-right font-mono">{r.inputTokens}</td>
              <td className="pr-2 text-right font-mono">{r.cacheReadTokens}</td>
              <td className="pr-2">
                <div className="flex items-center gap-1.5">
                  <div className="h-2 w-16 rounded bg-zinc-100 dark:bg-zinc-900">
                    <div className="h-2 rounded bg-emerald-500" style={{ width: `${r.hitRate * 100}%` }} />
                  </div>
                  <span className="font-mono">{Math.round(r.hitRate * 100)}%</span>
                </div>
              </td>
              <td className="pr-2 text-right font-mono">{r.ttftMs >= 0 ? `${r.ttftMs} мс` : "—"}</td>
              <td className="text-right font-mono">{r.totalMs} мс</td>
            </tr>
          ))}
        </tbody>
      </table>
      <button onClick={onClear} className="mt-3 text-xs text-zinc-500 underline">
        Очистити
      </button>
    </div>
  );
}

/** Current time, refreshed on an interval (for the TTL countdown); null — don't tick. */
function useNow(intervalMs: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (intervalMs === null) return;
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

function Btn({
  children,
  onClick,
  disabled,
  tone = "primary",
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  tone?: "primary" | "warn";
}) {
  const color =
    tone === "warn"
      ? "border-amber-300 text-amber-800 hover:bg-amber-50 dark:border-amber-800 dark:text-amber-300 dark:hover:bg-amber-950"
      : "border-sky-300 text-sky-800 hover:bg-sky-50 dark:border-sky-800 dark:text-sky-300 dark:hover:bg-sky-950";
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={`rounded-lg border px-3 py-1.5 text-xs font-medium disabled:opacity-50 ${color}`}
    >
      {children}
    </button>
  );
}

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-2xl border border-zinc-200 bg-white p-4 text-sm shadow-sm dark:border-zinc-800 dark:bg-zinc-950">
      <h2 className="mb-3 text-xs font-semibold uppercase tracking-wide text-zinc-500">{title}</h2>
      {children}
    </section>
  );
}
