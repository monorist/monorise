import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { StandardError, StandardErrorCode } from '../../errors/standard-error';

/**
 * An entity's main item stamps `updatedAt` in commit order.
 *
 * A write takes its stamp from its own clock when it starts, so a write that
 * started earlier can commit later: after a slower path (a strongly
 * consistent read, a transaction moving unique values) or on a Lambda whose
 * clock runs behind. Storing its older stamp would put the item's
 * `updatedAt` backwards, and everything that keeps only the newer stamp
 * would keep the version before it: the replicator's copies, the
 * relationship processor (its events carry `updatedAt` as their version),
 * and the clients' newer-copy checks.
 *
 * So a write may only raise the stored stamp. It adds this condition, using
 * the `#updatedAt` and `:updatedAt` it sets, and asks for the item as it was
 * when a condition fails. When it lost only on the stamp, it stamps past the
 * stored one and writes again. Stored stamps then rise in commit order, and
 * every comparison of them agrees with it.
 */
export const STAMP_CONDITION =
  '(attribute_not_exists(#updatedAt) OR #updatedAt < :updatedAt)';

/**
 * The stamp for a write: now, or 1ms past the stored stamp when that's later,
 * since another Lambda's clock can run ahead of this one.
 */
export const stampAfter = (stored?: string): string => {
  const now = Date.now();
  const after = stored ? Date.parse(stored) + 1 : Number.NEGATIVE_INFINITY;
  return new Date(Math.max(now, after)).toISOString();
};

/**
 * Whether a write lost on its stamp: the stored stamp is the same or later.
 * Stamps are ISO strings of one format, which order as their times do.
 */
export const stampLost = (stored: string | undefined, stamp: string) =>
  stored !== undefined && stored >= stamp;

/** The stamp of an item a failed condition returned. */
export const storedStamp = (item?: Record<string, AttributeValue>) =>
  item?.updatedAt?.S;

/**
 * Thrown by a write that lost on its stamp: the caller stamps past `stored`
 * and writes again.
 */
export class StampLost extends Error {
  constructor(
    readonly stored: string,
    readonly failure: unknown,
  ) {
    super('A write that started later committed first');
    this.name = 'StampLost';
  }
}

// Losing again after this many new stamps means writes keep landing in
// between: answered as the conflict it is, which callers retry.
const MAX_RESTAMPS = 3;

/**
 * Runs a write with a commit-ordered stamp: `firstStamp` (now, by default),
 * then past the stored stamp each time the write lost on it.
 */
export async function withCommitOrderedStamp<R>(
  write: (stamp: string) => Promise<R>,
  firstStamp: string = new Date().toISOString(),
): Promise<R> {
  let stamp = firstStamp;
  for (let attempt = 1; ; attempt++) {
    try {
      return await write(stamp);
    } catch (err) {
      if (!(err instanceof StampLost)) throw err;
      if (attempt > MAX_RESTAMPS) {
        throw new StandardError(
          StandardErrorCode.TRANSACTION_CONFLICT,
          'Another request wrote the same data at the same time; retry',
          err.failure,
        );
      }
      stamp = stampAfter(err.stored);
    }
  }
}
