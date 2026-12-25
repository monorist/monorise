/**
 * A `JSON.stringify` replacer that keeps an error's name, message and stack,
 * which aren't enumerable, so JSON would leave them out: `{}` for a plain
 * error. One with a `toJSON`, as Core's own, has gone through it already.
 */
export const keepErrors = (_key: string, value: unknown) =>
  value instanceof Error
    ? {
        ...value,
        name: value.name,
        message: value.message,
        stack: value.stack,
      }
    : value;

export class StandardError extends Error {
  public code: string;
  public lastError?: object | null;
  public context?: string | null;

  constructor(
    errorCode: string,
    message: string,
    lastError?: any,
    context?: object | string | null,
  ) {
    super(message);

    // So you can do typeof CustomError
    Object.setPrototypeOf(this, new.target.prototype);

    this.name = this.constructor.name;
    this.code = errorCode;
    this.lastError = lastError;
    this.context = JSON.stringify(context, keepErrors, 2);
  }

  public toJSON() {
    return {
      code: this.code,
      message: this.message,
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

export type StandardErrorCode = typeof StandardErrorCode[keyof typeof StandardErrorCode];
