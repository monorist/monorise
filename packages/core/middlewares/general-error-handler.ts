import type { ErrorHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { StandardError, StandardErrorCode } from '../errors/standard-error';
import { forLog, pathForLog } from '../helpers/debug';
import { getDependencies } from '../helpers/dependencies';

/**
 * Hono's error handler: answers an error no controller handled. It logs the
 * error with an ID and answers 500 with that ID, so a client can quote it
 * and the log line can be found.
 */
const generalErrorHandler =
  (dependencies = getDependencies()): ErrorHandler =>
  (err, c) => {
    // Hono's own errors, and a body that isn't JSON, carry their response.
    if (err instanceof HTTPException) return err.getResponse();

    const errorId = dependencies.nanoid();
    // biome-ignore lint/suspicious/noExplicitAny: reads optional fields some errors carry
    const error = err as any;
    // biome-ignore lint/suspicious/noExplicitAny: an error as it may be logged
    const logged = forLog(err) as any;
    console.warn('[MONORISE_DEBUG] INTERNAL_SERVER_EXCEPTION:', {
      errorId,
      method: c.req.method,
      path: pathForLog(
        c.req.path,
        c.req.matchedRoutes.map((route) => route.path),
      ),
      apiKeyPolicy: c.get('apiKey')?.policy,
      errorName: error?.name,
      errorMessage: logged?.message,
      errorCode: error?.code,
      errorStack: logged?.stack,
      errorConstructor: error?.constructor?.name,
      hasLastError: !!error?.lastError,
      lastErrorName: error?.lastError?.constructor?.name,
      lastErrorMessage: logged?.lastError?.message,
      context: logged?.context,
    });

    // The write committed, but an event that follows it was lost, so work
    // that depends on it (relationships, copies, tags) may not run. Its own
    // code tells a client that the write wasn't lost.
    if (
      err instanceof StandardError &&
      err.code === StandardErrorCode.EVENT_NOT_SENT
    ) {
      return c.json(
        {
          code: StandardErrorCode.EVENT_NOT_SENT,
          message:
            "The write was saved, but an event that follows it wasn't sent, so its relationships, copies or tags may not update. Sending an update or upsert again sends its events again.",
          id: errorId,
        },
        500,
      );
    }

    return c.json({ code: 'INTERNAL_SERVER_EXCEPTION', id: errorId }, 500);
  };

export default generalErrorHandler;
