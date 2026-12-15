// GET /api/health — the simplest route handler: checks that the backend is alive.
export async function GET() {
  return Response.json({ status: "ok", time: new Date().toISOString() });
}
