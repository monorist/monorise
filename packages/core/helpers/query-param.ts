import type { Context } from 'hono';

/**
 * A query parameter, as `c.req.query()` reads it: the first whose decoded name
 * matches. `c.req.query(name)` can return a different one, since it looks for
 * the name as spelled before any percent-encoded spelling of it. A guard and
 * the controller behind it have to act on the same value, so both read
 * parameters through this, or from the whole `c.req.query()`.
 */
export const queryParam = (c: Context, name: string): string | undefined =>
  c.req.query()[name];
