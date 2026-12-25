import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import httpStatus from 'http-status';

const invalidBody = (message: string) =>
  new HTTPException(httpStatus.BAD_REQUEST, {
    res: Response.json(
      { code: 'API_VALIDATION_ERROR', message },
      { status: httpStatus.BAD_REQUEST },
    ),
  });

/** A request's JSON body. Anything but a JSON object is answered with a 400. */
// biome-ignore lint/suspicious/noExplicitAny: each controller validates its own body
export const jsonBody = async (c: Context): Promise<any> => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    throw invalidBody('Request body must be valid JSON');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw invalidBody('Request body must be a JSON object');
  }
  return body;
};
