import {
  type ProxyEntityConfig,
  type ProxyOperation,
  parseOperations,
} from './operations';
import {
  type CoreClient,
  type ProxyRules,
  type RouteRules,
  type RuleContext,
  allow,
  checkOperations,
  proxyError,
} from './rules';

/** One kind of caller: the key it calls Core with, and the rules for its users. */
export type ProxyCaller<Session = unknown> = {
  /** A key in `API_KEYS`, usually mapped to a policy for this kind of caller. */
  apiKey: string | undefined;
  rules?: ProxyRules<Session>;
  routes?: RouteRules<Session>;
};

type AuthenticateResult<Session> = Session | null | undefined | Response;

type SharedOptions<Session> = {
  /** The generated config, which says which payload fields are relationships. */
  config: { EntityConfig: ProxyEntityConfig };
  /**
   * Reads the session. `undefined` or `null` is an anonymous visitor; a
   * `Response`, such as a 401 that clears an expired cookie, is sent back as is.
   */
  authenticate?: (
    request: Request,
  ) => AuthenticateResult<Session> | Promise<AuthenticateResult<Session>>;
  /** The prefix stripped before forwarding. Defaults to `/api/core`. */
  basePath?: string;
  /** Core's URL. Defaults to `process.env.API_BASE_URL`. */
  apiBaseUrl?: string;
  /** Logs the rule to add when none matches. Defaults to on outside production. */
  logMissingRules?: boolean;
};

export type ProxyHandlerOptions<Session = unknown> = SharedOptions<Session> &
  (
    | {
        /** Names the kind of caller for this request; `undefined` answers 401. */
        caller: (args: {
          session: Session | undefined;
          request: Request;
        }) => string | undefined | Promise<string | undefined>;
        callers: Record<string, ProxyCaller<Session>>;
        apiKey?: never;
        rules?: never;
        routes?: never;
      }
    | ({ caller?: never; callers?: never } & ProxyCaller<Session>)
  );

export type CheckResult<Session = unknown> =
  | {
      allowed: true;
      /** The kind of caller, or `undefined` for an app with one kind. */
      caller: string | undefined;
      session: Session | undefined;
      operations: ProxyOperation[];
    }
  | { allowed: false; response: Response };

type RequestHandler = (request: Request) => Promise<Response>;

export type ProxyHandler<Session = unknown> = {
  /** Checks a request to Core and forwards it, or answers with the refusal. */
  handle: RequestHandler;
  /** The prefix it serves, such as `/api/core`, for code that calls it directly. */
  basePath: string;
  /** Runs every step but forwarding, so rules can be unit-tested. */
  checkRequest: (request: Request) => Promise<CheckResult<Session>>;
  GET: RequestHandler;
  POST: RequestHandler;
  PUT: RequestHandler;
  PATCH: RequestHandler;
  DELETE: RequestHandler;
};

const FORWARDED_HEADERS = [
  'content-type',
  'accept',
  'accept-language',
  'x-request-id',
];

// fetch has already decoded the body and framed it for this hop.
const DROPPED_RESPONSE_HEADERS = [
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
];

const hasOwn = (object: object, key: string) =>
  Object.prototype.hasOwnProperty.call(object, key);

const env = (name: string) =>
  typeof process === 'undefined' ? undefined : process.env?.[name];

const json = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

// Responses depend on who is asking, so no shared cache, such as a CDN in
// front of the app, may keep one for the next user of the same URL.
const NO_STORE = 'private, no-store';

const withNoStore = (response: Response) => {
  if (response.headers.has('cache-control')) return response;
  const headers = new Headers(response.headers);
  headers.set('cache-control', NO_STORE);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

// A callback of the app's threw before anything was checked or forwarded.
const callbackThrew = (what: string, error: unknown) => {
  console.error(`[monorise/proxy] ${what} threw`, error);
  return proxyError(`${what} threw`);
};

/**
 * True for a write another site may have made with the visitor's cookies, with
 * no say from this app. Before most cross-site writes a browser asks first (a
 * CORS preflight), but not before a POST of a form, of plain text or of nothing.
 */
const isUnaskedCrossSiteWrite = (request: Request, url: URL): boolean => {
  if (request.method !== 'POST') return false;
  const { headers } = request;
  const type = headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (type === 'application/json') return false;

  const site = headers.get('sec-fetch-site');
  if (site) return site !== 'same-origin' && site !== 'none';
  // Older browsers send only the origin. Servers send neither.
  const origin = headers.get('origin');
  if (!origin) return false;
  // Each proxy on the way appends its own; the first is what the browser asked.
  const forwardedHost = headers.get('x-forwarded-host')?.split(',')[0].trim();
  const hosts = [url.host, headers.get('host'), forwardedHost];
  return !hosts.some((host) => host && origin.endsWith(`://${host}`));
};

const unauthorized = () =>
  json(401, { code: 'UNAUTHORIZED', message: 'Unauthorized' });

const misconfigured = (message: string) => {
  console.error(`[monorise/proxy] ${message}`);
  return json(500, { code: 'PROXY_MISCONFIGURED', message });
};

type Prepared<Session> = {
  caller: string | undefined;
  session: Session | undefined;
  apiKey: string;
  apiBaseUrl: string;
  /** The path under `/core`, as the client encoded it, with the query the rules saw. */
  target: string;
  body: ArrayBuffer | undefined;
  operations: ProxyOperation[];
};

/**
 * Puts Monorise Core behind your app's own route. Each request is checked
 * against the rules for its kind of caller, then forwarded with that
 * caller's key: the key decides what the caller can reach, and the rules
 * decide whose records.
 *
 * @example
 * ```ts
 * const proxy = createProxyHandler({
 *   config,
 *   authenticate: (request) => readSession(request),
 *   caller: ({ session }) => session?.type ?? 'public',
 *   callers: {
 *     seller: { apiKey: process.env.SELLER_API_KEY, rules: sellerRules },
 *     public: { apiKey: process.env.PUBLIC_API_KEY, rules: publicRules },
 *   },
 * });
 *
 * export const { GET, POST, PUT, PATCH, DELETE } = proxy;
 * ```
 */
export const createProxyHandler = <Session = unknown>(
  options: ProxyHandlerOptions<Session>,
): ProxyHandler<Session> => {
  const multiple =
    options.callers !== undefined || options.caller !== undefined;
  if (
    multiple &&
    (typeof options.caller !== 'function' ||
      typeof options.callers !== 'object' ||
      options.apiKey !== undefined ||
      options.rules !== undefined ||
      options.routes !== undefined)
  ) {
    throw new Error(
      'createProxyHandler takes either caller and callers, or apiKey and rules',
    );
  }

  const basePath = `/${(options.basePath ?? '/api/core').replace(/^\/+|\/+$/g, '')}`;
  const entityConfig = options.config?.EntityConfig;
  const logMissingRules =
    options.logMissingRules ?? env('NODE_ENV') !== 'production';

  if (
    env('NODE_ENV') === 'production' &&
    !multiple &&
    !options.authenticate &&
    options.rules?.['*'] === allow
  ) {
    console.warn(
      "[monorise/proxy] This proxy allows every request without signing anyone in: it has no authenticate, and its rules are { '*': allow }. Anyone who can reach it can do whatever its API key can. See https://monorise.dev/proxy",
    );
  }

  const coreClient = (apiBaseUrl: string, apiKey: string): CoreClient => {
    const coreFetch = (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set('x-api-key', apiKey);
      return fetch(`${apiBaseUrl}/core${path}`, {
        cache: 'no-store',
        ...init,
        headers,
      });
    };
    return { get: (path) => coreFetch(path), fetch: coreFetch };
  };

  const prepare = async (
    request: Request,
  ): Promise<Prepared<Session> | Response> => {
    // Read from a copy, so authenticate and rules can still read the request.
    const body =
      request.method === 'GET' || request.method === 'HEAD'
        ? undefined
        : await request.clone().arrayBuffer();

    // 1. Authenticate
    let authenticated: Session | null | undefined | Response;
    try {
      authenticated = options.authenticate
        ? await options.authenticate(request)
        : undefined;
    } catch (error) {
      return callbackThrew('authenticate', error);
    }
    if (authenticated instanceof Response) return authenticated;
    const session = authenticated ?? undefined;

    // 2. Choose the caller
    let caller: string | undefined;
    let entry: ProxyCaller<Session> | undefined;
    if (multiple) {
      try {
        caller = await options.caller?.({ session, request });
      } catch (error) {
        return callbackThrew('caller', error);
      }
      const callers = options.callers ?? {};
      entry =
        caller !== undefined && hasOwn(callers, caller)
          ? callers[caller]
          : undefined;
    } else if (!options.authenticate || session !== undefined) {
      entry = options;
    }
    if (!entry) return unauthorized();
    if (!entry.apiKey) {
      return misconfigured(
        caller === undefined
          ? 'No apiKey is set'
          : `No apiKey is set for caller '${caller}'`,
      );
    }
    const apiBaseUrl = (options.apiBaseUrl ?? env('API_BASE_URL'))?.replace(
      /\/+$/,
      '',
    );
    if (!apiBaseUrl) {
      return misconfigured('No apiBaseUrl is set, and API_BASE_URL is empty');
    }

    // 3. Parse into operations
    const url = new URL(request.url);
    if (url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) {
      return json(404, {
        code: 'NOT_FOUND',
        message: `The proxy serves paths under ${basePath}`,
      });
    }
    const path = url.pathname.slice(basePath.length) || '/';
    // A custom route may take a cross-site form, such as a payment callback.
    if (!path.startsWith('/app/') && isUnaskedCrossSiteWrite(request, url)) {
      return json(403, {
        code: 'CROSS_SITE_REQUEST',
        message:
          'A POST from another origin must send content-type: application/json',
      });
    }
    const text = body ? new TextDecoder().decode(body) : '';
    let parsed: unknown;
    if (text.trim()) {
      try {
        parsed = JSON.parse(text);
      } catch {
        // Custom routes may take other bodies; their rules see none.
        if (!path.startsWith('/app/')) {
          return json(400, {
            code: 'BAD_REQUEST',
            message: 'Request body must be JSON',
          });
        }
      }
    }
    const result = parseOperations({
      method: request.method,
      path,
      searchParams: url.searchParams,
      body: parsed,
      entityConfig,
    });
    if (!result.ok) {
      return json(result.status, {
        code: result.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST',
        message: result.message,
      });
    }

    // 4. Check rules
    const context: RuleContext<Session> = {
      session,
      request,
      core: coreClient(apiBaseUrl, entry.apiKey),
    };
    const refusal = await checkOperations({
      operations: result.operations,
      rules: entry.rules,
      routes: entry.routes,
      context,
      logMissingRules,
    });
    if (refusal) return refusal;

    // The rules read decoded parameters. Re-encoding them spells every name
    // plainly, so Core can't read a different one of two spellings. A custom
    // route's rule reads no parameters, and the route may want its query
    // string as sent, say to verify a signature.
    const query = url.searchParams.toString();
    const isRoute = result.operations.some(({ kind }) => kind === 'route');
    const search = isRoute ? url.search : query && `?${query}`;

    return {
      caller,
      session,
      apiKey: entry.apiKey,
      apiBaseUrl,
      target: `${path}${search}`,
      body: body && body.byteLength > 0 ? body : undefined,
      operations: result.operations,
    };
  };

  const checkRequest = async (
    request: Request,
  ): Promise<CheckResult<Session>> => {
    const prepared = await prepare(request);
    if (prepared instanceof Response) {
      return { allowed: false, response: withNoStore(prepared) };
    }
    const { caller, session, operations } = prepared;
    return { allowed: true, caller, session, operations };
  };

  const handle = async (request: Request): Promise<Response> =>
    withNoStore(await forward(request));

  const forward = async (request: Request): Promise<Response> => {
    const prepared = await prepare(request);
    if (prepared instanceof Response) return prepared;

    // 5. Forward, with only the headers Core needs and the caller's key
    const headers = new Headers();
    for (const name of FORWARDED_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    headers.set('x-api-key', prepared.apiKey);

    let response: Response;
    try {
      response = await fetch(`${prepared.apiBaseUrl}/core${prepared.target}`, {
        method: request.method,
        headers,
        body: prepared.body,
        cache: 'no-store',
        // A read nobody waits for any more stops. A write is left to finish.
        ...(request.method === 'GET' && { signal: request.signal }),
      });
    } catch (error) {
      if (request.method !== 'GET' || !request.signal?.aborted) {
        console.error('[monorise/proxy] Monorise Core is unreachable', error);
      }
      return json(502, {
        code: 'BAD_GATEWAY',
        message: 'Monorise Core is unreachable',
      });
    }

    // 6. Respond with Core's status and body
    const responseHeaders = new Headers(response.headers);
    for (const name of DROPPED_RESPONSE_HEADERS) responseHeaders.delete(name);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
    });
  };

  const alias: RequestHandler = (request) => handle(request);
  return {
    handle,
    basePath,
    checkRequest,
    GET: alias,
    POST: alias,
    PUT: alias,
    PATCH: alias,
    DELETE: alias,
  };
};
