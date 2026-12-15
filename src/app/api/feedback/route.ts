// POST /api/feedback — Тема 6: 👍/👎 від користувача.
//
// Відгук — не ввічливість, а ДАНІ: з 👎 збирають набір «поганих» прикладів для evals
// (перевіряти, що нова версія промпту/моделі не гірша). Тому разом з оцінкою приходять
// prompt і response: історію ми на сервері не зберігаємо, і без них «👎 на msg_123» — порожній звук.
//
// Тут — лише валідований рядок у лог. У продакшні: таблиця feedback (userId, messageId, rating,
// prompt, response, model, traceId) — і обов'язково з урахуванням приватності: це тексти користувачів.
import { checkLimits, getClientId } from "@/lib/rate-limit";
import { limitExceededResponse } from "@/lib/rate-limit-response";

const MAX_TEXT = 8_000;

export async function POST(request: Request) {
  // Ліміт потрібен (інакше це безкоштовний спосіб засмітити логи), але ОКРЕМИЙ лічильник:
  // клік 👍 не має з'їдати запити до моделі в тій самій хвилині.
  const limit = checkLimits(`feedback:${getClientId(request)}`);
  if (!limit.ok) return limitExceededResponse(limit);

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const { messageId, rating, source, model, prompt, response } = body;
  const str = (v: unknown, max: number) => typeof v === "string" && v.length <= max;
  if (
    !str(messageId, 100) ||
    (rating !== "up" && rating !== "down") ||
    !str(source, 100) ||
    (model !== undefined && !str(model, 100)) ||
    !str(prompt, MAX_TEXT) ||
    !str(response, MAX_TEXT)
  )
    return Response.json({ error: "Invalid feedback" }, { status: 422 });

  // Один JSON на рядок — такий лог легко зібрати в датасет (jq, BigQuery, будь-що).
  console.log(
    "[feedback]",
    JSON.stringify({ at: new Date().toISOString(), messageId, rating, source, model, prompt, response }),
  );
  return new Response(null, { status: 204 });
}
