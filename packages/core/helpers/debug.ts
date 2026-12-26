import {
  FRAME_START,
  StandardErrorCode,
  keepErrors,
} from '../errors/standard-error';

// Values that leave tracing off, compared case-insensitively.
const OFF = new Set(['', '0', 'false', 'off', 'no']);

const isDebugOn = () => {
  const flag = process.env.MONORISE_DEBUG?.trim().toLowerCase();
  return flag !== undefined && !OFF.has(flag);
};

/**
 * Logs only when the MONORISE_DEBUG environment variable is set. These
 * traces print request data, such as mutual payloads, so they stay out of
 * logs by default.
 */
export const debugLog = (...args: unknown[]) => {
  if (isDebugOn()) console.log(...args);
};

// What identifies a record, an event or an outcome, kept in logs. Every other
// value may be a user's data.
const LOGGED_KEYS: ReadonlySet<string> = new Set([
  'entityType',
  'entityId',
  'byEntityType',
  'byEntityId',
  'mutualId',
  'mutualIds',
  'existingEntityIds',
  'addedEntityIds',
  'deletedEntityIds',
  'toUpdateEntityIds',
  'field',
  'uniqueField',
  'tagName',
  'publishedAt',
  'createdAt',
  'updatedAt',
  'mutualUpdatedAt',
  // An event's envelope, as EventBridge delivers it or as it's sent.
  'id',
  'source',
  'time',
  'Source',
  'DetailType',
  'detail-type',
  'eventID',
  'eventName',
  'SequenceNumber',
  'Code',
  'status',
  'requestId',
  'httpStatusCode',
  'attempts',
  'operationIndex',
]);

// What holds fields the project or a caller named. A field there can share a
// name with a key above, so nothing in these is kept. `M` is a map in DynamoDB.
const DATA_KEYS = new Set([
  'data',
  'mutualData',
  'byEntityData',
  'entityData',
  'payload',
  'entityPayload',
  'mutualPayload',
  'parsedMutualPayload',
  'adjustments',
  'customContext',
  'req.body',
  'query',
  'M',
]);

const isPrimitive = (value: unknown) =>
  value === null || typeof value !== 'object';

// An ID, a list of them, or either as DynamoDB stores it ({ S: 'id' }).
const isPlainId = (value: unknown): boolean =>
  isPrimitive(value) ||
  (Array.isArray(value)
    ? value.every(isPrimitive)
    : Object.keys(value as object).join() === 'S');

// The row of a lock on an entity's relationships or tags: Core builds its key
// from types and an ID, and its version from a time.
const LOCK_KEYS = new Set(['PK', 'SK', 'version']);

const isLockRow = (value: object) =>
  (value as { SK?: { S?: unknown } }).SK?.S === '#LOCK#';

// A key made of a type and an ID, or a fixed one such as `#METADATA#`. Core's
// other rows start with a word in capitals, and hold values: `UNIQUE#email#...`.
const PLAIN_KEY = /^(#|LIST#|MUTUAL#|CONN#|(?![A-Z_]+#))/;

const keyForLog = (key: string) =>
  PLAIN_KEY.test(key) ? key : `${key.split('#')[0]}#[string]`;

// The keys of a stream record: which row it's about.
const recordKeys = ({ PK, SK }: { PK: { S: string }; SK: { S: string } }) => ({
  PK: { S: keyForLog(PK.S) },
  // On a row of values, this side can be one too: `SEARCH#<type>`, `<word>#...`.
  SK: { S: PLAIN_KEY.test(PK.S) ? keyForLog(SK.S) : '[string]' },
});

const isRecordKeys = (
  key: string,
  value: unknown,
): value is Parameters<typeof recordKeys>[0] => {
  const { PK, SK } = (value ?? {}) as Record<string, { S?: unknown }>;
  return (
    key === 'Keys' && typeof PK?.S === 'string' && typeof SK?.S === 'string'
  );
};

// `$ZodError` is what `zod/v4-mini` and `zod/v4/core` name theirs.
const isZodError = (
  name: unknown,
  issues: unknown,
): issues is { path?: unknown[]; code?: string }[] =>
  (name === 'ZodError' || name === '$ZodError') && Array.isArray(issues);

// An error that went through JSON, as those in a StandardError's context have:
// Core's own keep a code and message, and any other its first stack frames, with
// no message before them, which tells it from a record with a `stack` field.
const isStoredError = (value: object) => {
  const { code, message, name, stack, issues, $fault } = value as Record<
    string,
    unknown
  >;
  return (
    (typeof code === 'string' && typeof message === 'string') ||
    (typeof message === 'string' &&
      typeof stack === 'string' &&
      stack.startsWith(FRAME_START)) ||
    isZodError(name, issues) ||
    typeof $fault === 'string'
  );
};

const fieldsOf = (value: object, seen: object[], isData: boolean) => {
  const isLock = isLockRow(value);
  const isLogged = (key: string) =>
    LOGGED_KEYS.has(key) || (isLock && LOCK_KEYS.has(key));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (!isData && isLogged(key) && isPlainId(item)) return [key, item];
      if (!isData && isRecordKeys(key, item) && !isLockRow(item)) {
        return [key, recordKeys(item)];
      }
      return [key, shapeOf(item, seen, isData || DATA_KEYS.has(key))];
    }),
  );
};

const shapeOf = (value: unknown, seen: object[], isData = false): unknown => {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return `[${typeof value}]`;
  if (seen.includes(value)) return '[circular]';
  const path = [...seen, value];
  if (value instanceof Error || (!isData && isStoredError(value))) {
    return errorForLog(value as Error, path);
  }
  if (Array.isArray(value))
    return value.map((item) => shapeOf(item, path, isData));
  if (value instanceof Date || ArrayBuffer.isView(value)) return '[object]';
  return fieldsOf(value, path, isData);
};

// `context` is what a StandardError was thrown with, as JSON.
const contextShape = (context: unknown, seen: object[]) => {
  if (typeof context !== 'string') return shapeOf(context, seen);
  try {
    return JSON.stringify(shapeOf(JSON.parse(context), seen), null, 2);
  } catch {
    return '[string]';
  }
};

const messageForLog = ({
  name,
  message,
  code,
  issues,
}: Error & Record<string, unknown>) => {
  // Its message quotes the values it refused.
  if (isZodError(name, issues)) {
    return issues
      .map((issue) => `${issue.path?.join('.')}: ${issue.code}`)
      .join('; ');
  }
  // One from JSON.parse quotes the text it couldn't read, such as a body.
  if (name === 'SyntaxError') {
    return /\bJSON\b/.test(message)
      ? message.replace(/"[\s\S]*"/, '"[string]"')
      : '[string]';
  }
  // `email 'ann@example.com' already exists`
  if (code === StandardErrorCode.UNIQUE_VALUE_EXISTS) {
    return message?.replace(/'[\s\S]*'/, "'[string]'");
  }
  return message;
};

const errorForLog = (error: Error, seen: object[]): object => {
  const {
    name,
    message,
    stack,
    code,
    issues,
    context,
    $response,
    // Named, since an error's own aren't enumerable.
    cause,
    errors,
    ...rest
  } = error as Error & Record<string, unknown>;
  return {
    name,
    message: messageForLog(error as Error & Record<string, unknown>),
    ...(code !== undefined && { code }),
    // The frames only: a stack starts with the message.
    stack: stack
      ?.split('\n')
      .filter((line) => /^\s+at /.test(line))
      .join('\n'),
    ...(context !== undefined && { context: contextShape(context, seen) }),
    ...(cause !== undefined && { cause: shapeOf(cause, seen) }),
    // An AggregateError's. A ZodError's repeats its issues.
    ...(errors !== undefined && !issues && { errors: shapeOf(errors, seen) }),
    ...fieldsOf(rest, seen, false),
  };
};

/**
 * `value` as it may be logged: with the IDs, field names, error messages and
 * codes that trace a failure, and the type of every other value in its place.
 * With MONORISE_DEBUG set, `value` as it is.
 */
export const forLog = (value: unknown): unknown =>
  isDebugOn() ? value : shapeOf(value, []);

/** `value` as it may be logged, as JSON that keeps the errors in it. */
export const jsonForLog = (value: unknown) =>
  JSON.stringify(forLog(value), keepErrors, 2);

/**
 * A request's path as it may be logged: its route, with the parameters that
 * identify a record filled in. The rest can be a user's data, such as the value
 * in `/entity/:entityType/unique/:uniqueField/:uniqueFieldValue`.
 *
 * `routes` are those the request matched, middleware included.
 */
export const pathForLog = (path: string, routes: string[]) => {
  if (isDebugOn()) return path;
  // Middleware matches a wildcard; the last without one is the handler's.
  const route =
    routes.filter((matched) => !matched.endsWith('*')).at(-1) ?? routes.at(-1);
  const segments = path.split('/');
  return (route ?? '*')
    .split('/')
    .map((segment, at) =>
      segment.startsWith(':') && LOGGED_KEYS.has(segment.slice(1))
        ? segments[at]
        : segment,
    )
    .join('/');
};
