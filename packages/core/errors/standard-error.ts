// What's kept of an error stored in JSON: enough of its stack to find where it
// was thrown, and of a chain of causes. A log line holds many of these.
const STORED_FRAMES = 3;
const STORED_CAUSES = 3;

// How V8 starts each frame, and so an error stored here starts its stack.
export const FRAME_START = '    at ';

const framesOf = ({ stack }: Error) =>
  stack
    ?.split('\n')
    .filter((line) => line.startsWith(FRAME_START))
    .slice(0, STORED_FRAMES)
    .join('\n');

// The fields of an error that JSON leaves out, since they aren't enumerable.
// Only these are taken of its causes: one can hold anything, itself included.
const hiddenFields = (error: Error, depth = 0): Record<string, unknown> => {
  const { name, message, code, issues, cause, errors } = error as Error &
    Record<string, unknown>;
  const nested = (value: unknown) =>
    value instanceof Error && depth < STORED_CAUSES
      ? hiddenFields(value, depth + 1)
      : undefined;
  return {
    name,
    message,
    ...(typeof code === 'string' && { code }),
    // A ZodError's, which say what it refused without quoting it.
    ...(Array.isArray(issues) && {
      issues: issues.map((issue) => ({
        path: issue?.path,
        code: issue?.code,
        message: issue?.message,
      })),
    }),
    stack: framesOf(error),
    cause: nested(cause),
    // An AggregateError's.
    ...(Array.isArray(errors) && !issues && { errors: errors.map(nested) }),
  };
};

/**
 * A `JSON.stringify` replacer that keeps an error's name, message, first stack
 * frames and causes. JSON would leave them out: `{}` for a plain error.
 */
export function keepErrors(this: unknown, key: string, value: unknown) {
  if (value instanceof Error) return { ...value, ...hiddenFields(value) };
  // One of Core's own is its toJSON's result by now: its code and message.
  const original = (this as Record<string, unknown>)[key];
  if (original instanceof StandardError) {
    const { lastError, cause } = original as StandardError & {
      cause?: unknown;
    };
    return {
      ...(value as object),
      ...(lastError instanceof Error && { lastError: hiddenFields(lastError) }),
      ...(cause instanceof Error && { cause: hiddenFields(cause) }),
    };
  }
  return value;
}

/**
 * What a client may need of an error beyond its code, answered with it as
 * `details`. Names and indexes only, never a record's values: it's answered
 * and logged as it is.
 */
export type StandardErrorDetails = {
  /** The field it's about, such as the unique field whose value is taken. */
  field?: string;
  /** Which of a transaction's operations it refused, counted from 0. */
  operationIndex?: number;
};

export class StandardError extends Error {
  public code: string;
  public lastError?: object | null;
  public context?: string | null;
  /** Which of a transaction's operations it refused, counted from 0. */
  public operationIndex?: number;
  public details?: StandardErrorDetails;

  constructor(
    errorCode: string,
    message: string,
    lastError?: any,
    context?: object | string | null,
    details?: StandardErrorDetails,
  ) {
    super(message);

    // So you can do typeof CustomError
    Object.setPrototypeOf(this, new.target.prototype);

    this.name = this.constructor.name;
    this.code = errorCode;
    this.lastError = lastError;
    this.context = JSON.stringify(context, keepErrors, 2);
    if (details) this.details = details;
  }

  public toJSON() {
    // Only the keys StandardErrorDetails names: a subclass can add its own,
    // such as a value, which mustn't reach a response.
    const { field, operationIndex } = this.details ?? {};
    const details = {
      ...(field !== undefined && { field }),
      ...(operationIndex !== undefined && { operationIndex }),
    };
    return {
      code: this.code,
      message: this.message,
      ...(this.operationIndex !== undefined && {
        operationIndex: this.operationIndex,
      }),
      ...(Object.keys(details).length > 0 && { details }),
    };
  }
}

export const StandardErrorCode = {
  CONDITIONAL_CHECK_FAILED: 'CONDITIONAL_CHECK_FAILED',
  EMAIL_EXISTS: 'EMAIL_EXISTS',
  ENTITY_ID_IS_UNDEFINED: 'ENTITY_ID_IS_UNDEFINED',
  ENTITY_IS_UNDEFINED: 'ENTITY_IS_UNDEFINED',
  ENTITY_NOT_FOUND: 'ENTITY_NOT_FOUND',
  EVENT_NOT_SENT: 'EVENT_NOT_SENT',
  INVALID_ADJUSTMENT: 'INVALID_ADJUSTMENT',
  INVALID_CONDITION: 'INVALID_CONDITION',
  INVALID_ENTITY_ID: 'INVALID_ENTITY_ID',
  INVALID_ENTITY_TYPE: 'INVALID_ENTITY_TYPE',
  INVALID_MUTUAL: 'INVALID_MUTUAL',
  INVALID_QUERY: 'INVALID_QUERY',
  INVALID_UNIQUE_VALUE_TYPE: 'INVALID_UNIQUE_VALUE_TYPE',
  MUTUAL_EXISTS: 'MUTUAL_EXISTS',
  MUTUAL_IS_UNDEFINED: 'MUTUAL_IS_UNDEFINED',
  MUTUAL_LOCK_CONFLICT: 'MUTUAL_LOCK_CONFLICT',
  MUTUAL_NOT_FOUND: 'MUTUAL_NOT_FOUND',
  MUTUAL_PROCESSOR_ERROR: 'MUTUAL_PROCESSOR_ERROR',
  REPLICATION_ERROR: 'REPLICATION_ERROR',
  RETRYABLE_MUTUAL_LOCK_CONFLICT: 'RETRYABLE_MUTUAL_LOCK_CONFLICT',
  TAG_IS_UNDEFINED: 'TAG_IS_UNDEFINED',
  TRANSACTION_CONFLICT: 'TRANSACTION_CONFLICT',
  TRANSACTION_EMPTY: 'TRANSACTION_EMPTY',
  TRANSACTION_FAILED: 'TRANSACTION_FAILED',
  TRANSACTION_INVALID_OPERATION: 'TRANSACTION_INVALID_OPERATION',
  TRANSACTION_ITEM_LIMIT_EXCEEDED: 'TRANSACTION_ITEM_LIMIT_EXCEEDED',
  TRANSACTION_UNIQUE_FIELD_UPDATE: 'TRANSACTION_UNIQUE_FIELD_UPDATE',
  TRANSACTION_VALIDATION_ERROR: 'TRANSACTION_VALIDATION_ERROR',
  UNIQUE_VALUE_EXISTS: 'UNIQUE_VALUE_EXISTS',
} as const;

export type StandardErrorCode =
  (typeof StandardErrorCode)[keyof typeof StandardErrorCode];
