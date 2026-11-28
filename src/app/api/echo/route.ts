// POST /api/echo — шаблон для майбутніх AI-ендпоінтів:
// читаємо JSON, валідуємо, повертаємо відповідь або помилку з правильним статусом.

type EchoBody = { message: string };

function isEchoBody(value: unknown): value is EchoBody {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as EchoBody).message === "string" &&
    (value as EchoBody).message.trim().length > 0
  );
}

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (!isEchoBody(body)) {
    return Response.json(
      { error: "Field `message` (non-empty string) is required" },
      { status: 422 },
    );
  }

  return Response.json({ echo: body.message, length: body.message.length });
}
