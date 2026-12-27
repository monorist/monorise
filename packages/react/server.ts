import type { CreatedEntity, Entity } from '@monorise/base';
import { detailsOf } from './lib/error-details';
import type { ListEntitiesByTagParams } from './services/core.service';
import type { ApplicationRequestError } from './types/api.type';
import type { Mutual } from './types/mutual.type';
import type {
  ServerData,
  ServerEntitiesParams,
  ServerMutualsOptions,
  ServerRead,
} from './types/server-data.type';

// Runs on the server, React Server Components included: nothing here may
// import React, the store or anything that does (types are fine).

export type ServerReaderOptions = {
  /**
   * Your proxy, from `createProxyHandler`, called directly rather than over
   * the network. Its `authenticate` and rules then apply to these reads as
   * they do to the browser's. For a `handle` of your own around it, pass
   * `{ ...proxy, handle }`.
   */
  proxy: {
    handle: (request: Request) => Response | Promise<Response>;
    basePath: string;
  };
  /**
   * The visitor's request headers, which `authenticate` reads the session
   * from: `request.headers` in a loader, `await headers()` in Next.js.
   */
  headers?: HeadersInit;
  /**
   * The page's URL, such as `request.url`, for an `authenticate`, `caller` or
   * rule that reads the request's host or protocol. Without it, they come from
   * the `host` and `x-forwarded-proto` headers.
   */
  url?: string | URL;
  /**
   * The longest to wait for each read, your rules' own reads included. One
   * that takes longer resolves with a `TIMEOUT` error and is left to the
   * browser, so a slow Core can't hold up the page. No limit by default.
   */
  timeoutMs?: number;
};

export type ServerReadResult<T> =
  | { data: T; error?: undefined }
  | { data?: undefined; error: ApplicationRequestError };

type Query = Record<string, string | number | boolean | undefined>;

// These describe the page's own request, not the reads made for it.
const DROPPED_HEADERS = [
  'accept-encoding',
  'connection',
  'content-encoding',
  'content-length',
  'content-type',
  'if-match',
  'if-modified-since',
  'if-none-match',
  'if-unmodified-since',
  'range',
  'transfer-encoding',
];

// A segment that would reach another route than the one read, such as an
// empty ID, which would list every entity, or `..`.
const CHANGES_ROUTE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: URL parsing drops them
  /^$|[/\\?#\u0000-\u001f]|%[0-9a-f]{2}|^\s|\s$|^\.\.?$/i;

// Where the visitor asked for the page, as the proxy's own route would see it.
const originOf = (headers: Headers, url?: string | URL) => {
  const protocol = headers.get('x-forwarded-proto')?.split(',')[0].trim();
  let origin = 'http://localhost';
  try {
    origin = new URL(
      `${protocol || 'http'}://${headers.get('host')?.trim() || 'localhost'}`,
    ).origin;
  } catch {
    // Not a host: nothing more is known.
  }
  return url ? new URL(url, origin).origin : origin;
};

const badGateway = (message: string): { error: ApplicationRequestError } => ({
  error: { status: 502, code: 'BAD_GATEWAY', message },
});

/**
 * Reads entities on the server for one page request, and keeps what it read
 * for `ServerDataProvider`, so the page's hooks render with it. Its reads take
 * the arguments of the hooks they fill.
 *
 * Make a new one for each request: it holds what that visitor may see.
 *
 * @example
 * ```ts
 * const reader = createServerReader({
 *   proxy,
 *   headers: request.headers,
 *   url: request.url,
 *   timeoutMs: 1000,
 * });
 * const { data: team, error } = await reader.getEntity(Entity.TEAM, teamId);
 * await reader.listMutuals(Entity.TEAM, Entity.USER, teamId, { limit: 20 });
 *
 * return { title: team?.data.name, serverData: reader.serverData() };
 * ```
 */
export const createServerReader = (options: ServerReaderOptions) => {
  const { proxy, timeoutMs } = options;
  if (typeof proxy?.basePath !== 'string') {
    throw new Error(
      'createServerReader needs a proxy with a basePath: pass what createProxyHandler returns, from this version of monorise or later',
    );
  }
  const base = `/${proxy.basePath.replace(/^\/+|\/+$/g, '')}`;
  const headers = new Headers(options.headers);
  for (const name of DROPPED_HEADERS) headers.delete(name);
  headers.set('accept', 'application/json');
  const origin = originOf(headers, options.url);

  const reads: ServerRead[] = [];

  // The proxy's answer, or `undefined` when it takes too long.
  const ask = async (url: URL) => {
    const controller = new AbortController();
    const answer = async () => {
      const response = await proxy.handle(
        new Request(url, { headers, signal: controller.signal }),
      );
      return { response, text: await response.text() };
    };
    if (timeoutMs === undefined) return answer();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        resolve(undefined);
        controller.abort();
      }, timeoutMs);
    });
    try {
      return await Promise.race([answer(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };

  const get = async <T>(
    segments: unknown[],
    query: Query = {},
  ): Promise<ServerReadResult<T>> => {
    const invalid = segments.find(
      (segment) => typeof segment !== 'string' || CHANGES_ROUTE.test(segment),
    );
    if (invalid !== undefined || segments.includes(undefined)) {
      return {
        error: {
          status: 400,
          code: 'INVALID_PATH_SEGMENT',
          message: `Not a valid name or ID: ${JSON.stringify(invalid)}`,
        },
      };
    }

    // The proxy is called directly: nothing is sent to this address.
    const url = new URL(
      `${origin}${base}/${segments.map((s) => encodeURIComponent(s as string)).join('/')}`,
    );
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    let answer: Awaited<ReturnType<typeof ask>>;
    try {
      answer = await ask(url);
    } catch (error) {
      // The answer broke off, or a `handle` of the app's own threw.
      console.error('[monorise/react/server] A read failed', error);
      return badGateway('The read failed');
    }
    if (!answer) {
      return {
        error: {
          status: 504,
          code: 'TIMEOUT',
          message: `No answer within ${timeoutMs} ms`,
        },
      };
    }

    const { response, text } = answer;
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    if (response.ok && body && typeof body === 'object') {
      return { data: body as T };
    }
    if (response.ok) return badGateway('The answer is not JSON');
    const { code, message } = (
      body && typeof body === 'object' ? body : {}
    ) as { code?: unknown; message?: unknown };
    const details = detailsOf(body);
    return {
      error: {
        status: response.status,
        code: typeof code === 'string' ? code : response.statusText,
        message: typeof message === 'string' ? message : response.statusText,
        ...(details && { details }),
        data: body,
      },
    };
  };

  /** Fills `useEntity`. `latest` reads the latest write, at twice the cost. */
  const getEntity = async <T extends Entity>(
    entityType: T,
    id: string,
    { latest }: { latest?: boolean } = {},
  ) => {
    const result = await get<CreatedEntity<T>>(
      ['entity', entityType, id],
      latest ? { latest } : {},
    );
    if (result.data) {
      reads.push({
        type: 'entity',
        entityType,
        entity: result.data as CreatedEntity<Entity>,
      });
    }
    return result;
  };

  /** Fills `useEntityByUniqueField`, and `useEntity` for the entity found. */
  const getEntityByUniqueField = async <T extends Entity>(
    entityType: T,
    fieldName: string,
    value: string,
    { latest }: { latest?: boolean } = {},
  ) => {
    const result = await get<CreatedEntity<T>>(
      ['entity', entityType, 'unique', fieldName, value],
      latest ? { latest } : {},
    );
    if (result.data) {
      reads.push({
        type: 'uniqueField',
        entityType,
        fieldName,
        value,
        entity: result.data as CreatedEntity<Entity>,
      });
    }
    return result;
  };

  /** Fills `useEntities`, and `useEntity` for each entity listed. */
  const listEntities = async <T extends Entity>(
    entityType: T,
    { skRange, all, limit }: ServerEntitiesParams = { limit: 20 },
  ): Promise<
    ServerReadResult<{ entities: CreatedEntity<T>[]; lastKey?: string }>
  > => {
    const result = await get<{ data: CreatedEntity<T>[]; lastKey?: string }>(
      ['entity', entityType],
      {
        ...(all ? {} : { limit }),
        start: skRange?.start,
        end: skRange?.end,
      },
    );
    if (result.error) return result;
    const { data: entities, lastKey } = result.data;
    reads.push({
      type: 'entities',
      entityType,
      isRange: !!skRange,
      ...(skRange && { skRange }),
      entities: entities as CreatedEntity<Entity>[],
      lastKey,
    });
    return { data: { entities, lastKey } };
  };

  /** Fills `useMutual`. */
  const getMutual = async <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    entityId: string,
  ) => {
    const result = await get<Mutual<B, T>>([
      'mutual',
      byEntityType,
      byEntityId,
      entityType,
      entityId,
    ]);
    if (result.data) {
      reads.push({
        type: 'mutual',
        byEntityType,
        byEntityId,
        entityType,
        mutual: result.data as unknown as Mutual,
      });
    }
    return result;
  };

  /** Fills `useMutuals`. */
  const listMutuals = async <B extends Entity, T extends Entity>(
    byEntityType: B,
    entityType: T,
    byEntityId: string,
    options: ServerMutualsOptions = {},
    chainEntityQuery?: string,
  ): Promise<
    ServerReadResult<{ mutuals: Mutual<B, T>[]; lastKey?: string }>
  > => {
    const { limit, params, noData } = options;
    const result = await get<{ entities: Mutual<B, T>[]; lastKey?: string }>(
      ['mutual', byEntityType, byEntityId, entityType],
      {
        chainEntityQuery,
        limit,
        ...params,
        ...(noData && { projection: 'no-data' }),
      },
    );
    if (result.error) return result;
    const { entities: mutuals, lastKey } = result.data;
    reads.push({
      type: 'mutuals',
      byEntityType,
      byEntityId,
      entityType,
      chainEntityQuery,
      options: { limit, params, noData },
      mutuals: mutuals as unknown as Mutual[],
      lastKey,
    });
    return { data: { mutuals, lastKey } };
  };

  /** Fills `useTaggedEntities` that is given the same `params`. */
  const listTaggedEntities = async <T extends Entity>(
    entityType: T,
    tagName: string,
    { params = {} }: { params?: ListEntitiesByTagParams } = {},
  ): Promise<
    ServerReadResult<{ entities: CreatedEntity<T>[]; lastKey?: string }>
  > => {
    const result = await get<{
      entities: CreatedEntity<T>[];
      lastKey?: string;
    }>(['tag', entityType, tagName], params);
    if (result.error) return result;
    const { entities, lastKey } = result.data;
    reads.push({
      type: 'taggedEntities',
      entityType,
      tagName,
      params,
      entities: entities as CreatedEntity<Entity>[],
      lastKey,
    });
    return { data: { entities, lastKey } };
  };

  /**
   * What has been read so far, for `ServerDataProvider`'s `data`. Failed reads
   * are left out, so their hooks fetch in the browser as usual. It's sent to
   * the browser with the page.
   */
  const serverData = (): ServerData =>
    // Through JSON, as some frameworks refuse to send an `undefined`.
    JSON.parse(JSON.stringify({ reads, readAt: Date.now() }));

  return {
    getEntity,
    getEntityByUniqueField,
    listEntities,
    getMutual,
    listMutuals,
    listTaggedEntities,
    serverData,
  };
};

export type ServerReader = ReturnType<typeof createServerReader>;
export type { ServerData } from './types/server-data.type';
