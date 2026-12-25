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

// What identifies a record or an event, kept in logs. Every other value may be
// a user's data.
const LOGGED_KEYS = new Set([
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
  'tagName',
  'publishedAt',
  'createdAt',
  'updatedAt',
  'mutualUpdatedAt',
  'Source',
  'DetailType',
  'detail-type',
  'eventID',
  'eventName',
  'SequenceNumber',
  'Code',
  'requestId',
  'httpStatusCode',
]);

const isPrimitive = (value: unknown) =>
  value === null || typeof value !== 'object';

// An ID, a list of them, or either as DynamoDB stores it ({ S: 'id' }).
const isPlainId = (value: unknown): boolean =>
  isPrimitive(value) ||
  (Array.isArray(value)
    ? value.every(isPrimitive)
    : Object.keys(value as object).join() === 'S');

const shapeOf = (value: unknown, seen: object[]): unknown => {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return `[${typeof value}]`;
  if (seen.includes(value)) return '[circular]';
  const path = [...seen, value];
  if (value instanceof Error) return errorForLog(value, path);
  if (Array.isArray(value)) return value.map((item) => shapeOf(item, path));
  if (value instanceof Date || ArrayBuffer.isView(value)) return '[object]';
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      LOGGED_KEYS.has(key) && isPlainId(item) ? item : shapeOf(item, path),
    ]),
  );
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

const errorForLog = (error: Error, seen: object[]): object => {
  const { name, message, stack, code, issues, context, $response, ...rest } =
    error as Error & Record<string, unknown>;
  return {
    name,
    // A ZodError's message quotes the values it refused.
    message:
      name === 'ZodError' && Array.isArray(issues)
        ? issues
            .map((issue) => `${issue.path?.join('.')}: ${issue.code}`)
            .join('; ')
        : message,
    ...(code !== undefined && { code }),
    // The frames only: a stack starts with the message.
    stack: stack
      ?.split('\n')
      .filter((line) => /^\s+at /.test(line))
      .join('\n'),
    ...(context !== undefined && { context: contextShape(context, seen) }),
    ...(shapeOf(rest, seen) as object),
  };
};

/**
 * `value` as it may be logged: with the IDs, field names, error messages and
 * codes that trace a failure, and the type of every other value in its place.
 * With MONORISE_DEBUG set, `value` as it is.
 */
export const forLog = (value: unknown): unknown =>
  isDebugOn() ? value : shapeOf(value, []);
