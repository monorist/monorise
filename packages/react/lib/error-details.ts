import type { RequestErrorDetails } from '../types/api.type';

// Imports nothing at runtime, so server.ts can use it.

/** The `details` of an error's response body, when the server sent them. */
export const detailsOf = (body: unknown): RequestErrorDetails | undefined => {
  const details =
    body && typeof body === 'object'
      ? (body as { details?: unknown }).details
      : undefined;
  return details && typeof details === 'object' && !Array.isArray(details)
    ? (details as RequestErrorDetails)
    : undefined;
};
