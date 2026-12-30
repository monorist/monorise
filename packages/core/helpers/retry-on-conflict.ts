import { TransactionConflictException } from '@aws-sdk/client-dynamodb';
import { StandardError, StandardErrorCode } from '../errors/standard-error';

// Attempts in all for a write cancelled by a conflicting write.
export const CONFLICT_ATTEMPTS = 3;

const isConflict = (err: unknown) =>
  err instanceof TransactionConflictException ||
  (err instanceof StandardError &&
    err.code === StandardErrorCode.TRANSACTION_CONFLICT);

// About 50 ms, then 100 ms, each with jitter.
const conflictDelayMs = (retry: number) =>
  50 * 2 ** (retry - 1) * (0.5 + Math.random() / 2);

/**
 * Runs a write again, up to twice with jittered backoff, when it throws
 * TRANSACTION_CONFLICT, or DynamoDB's own error for it: it met another write
 * to the same item at the same moment, so DynamoDB cancelled it and nothing
 * was written. The whole write runs again, reads included, so a retry builds
 * on what that other write left. A write still in conflict after that throws
 * the same error.
 */
export async function retryOnConflict<R>(write: () => Promise<R>): Promise<R> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write();
    } catch (err) {
      if (attempt >= CONFLICT_ATTEMPTS || !isConflict(err)) throw err;
      await new Promise((resolve) =>
        setTimeout(resolve, conflictDelayMs(attempt)),
      );
    }
  }
}
