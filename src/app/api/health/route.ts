// GET /api/health — найпростіший route handler: перевірка, що бекенд живий.
export async function GET() {
  return Response.json({ status: "ok", time: new Date().toISOString() });
}
