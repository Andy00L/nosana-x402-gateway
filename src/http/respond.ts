export const respondWithJson = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  Response.json(body, { status, headers });

export const respondWithError = (status: number, message: string, headers: Record<string, string> = {}): Response => {
  console.warn(`[respondWithError] ${status}: ${message}`);
  return Response.json({ error: message }, { status, headers });
};

export const readJsonObject = async (request: Request): Promise<Record<string, unknown> | Response> => {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return respondWithError(400, "request body is not valid JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return respondWithError(400, "request body must be a JSON object");
  }
  return Object.fromEntries(Object.entries(body));
};
