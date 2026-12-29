import type { Context } from 'hono';
import type { WriteAccess } from '../services/write-body';

/**
 * Who a request writes for: `client` with a scoped API key. A `full` key is
 * the server's own, as is a request no key was asked of: the app that mounts
 * the routes authenticates it.
 */
export const writeAccessOf = (c: Context): WriteAccess => {
  const key = c.get('apiKey');
  return key && !key.access.full ? 'client' : 'server';
};
