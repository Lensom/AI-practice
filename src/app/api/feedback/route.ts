// POST /api/feedback — Topic 6: 👍/👎 from the user.
//
// Feedback is not politeness but DATA: 👎 answers are collected into a set of "bad" examples for evals
// (checking that a new prompt/model version is not worse). That's why the rating comes with
// prompt and response: we don't store history on the server, and without them "👎 on msg_123" means nothing.
//
// Here it's just a validated log line. In production: a feedback table (userId, messageId, rating,
// prompt, response, model, traceId) — and privacy must be considered: these are users' texts.
import { checkLimits, getClientId } from "@/lib/rate-limit";
import { limitExceededResponse } from "@/lib/rate-limit-response";

const MAX_TEXT = 8_000;

export async function POST(request: Request) {
  // A limit is needed (otherwise it's a free way to flood the logs), but a SEPARATE counter:
  // a 👍 click must not eat model requests within the same minute.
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

  // One JSON per line — such a log is easy to turn into a dataset (jq, BigQuery, anything).
  console.log(
    "[feedback]",
    JSON.stringify({ at: new Date().toISOString(), messageId, rating, source, model, prompt, response }),
  );
  return new Response(null, { status: 204 });
}
