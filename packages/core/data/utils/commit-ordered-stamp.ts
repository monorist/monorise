import type { AttributeValue } from '@aws-sdk/client-dynamodb';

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
  '(attribute_not_exists(#updatedAt) OR NOT attribute_type(#updatedAt, :stampType) OR #updatedAt < :updatedAt)';

/**
 * A write's condition with the stamp's added, when the write is ordered.
 * A stamp stored as something other than a string never blocks a write.
 */
export const stampedCondition = (base: string, ordered: boolean) =>
  ordered ? `(${base}) AND ${STAMP_CONDITION}` : base;

/** The values the stamp's condition uses, when the write is ordered. */
export const stampValues = (
  ordered: boolean,
): Record<string, AttributeValue> =>
  ordered ? { ':stampType': { S: 'S' } } : {};

/**
 * The stamp for a write: now, or 1ms past the stored stamp when that's later,
 * since another Lambda's clock can run ahead of this one. A stored stamp
 * that isn't a time is ignored.
 */
export const stampAfter = (stored?: string): string => {
  const now = Date.now();
  const parsed = stored ? Date.parse(stored) : Number.NaN;
  const after = Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed + 1;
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

// New stamps before a write gives up on ordering. Each waits a moment, at
// random, so writers racing for one item spread out and commit in order.
const MAX_RESTAMPS = 5;
const restampDelayMs = (attempt: number) => Math.random() * 10 * attempt;

/**
 * Runs a write with a commit-ordered stamp: `firstStamp` (now, by default),
 * then past the stored stamp each time the write lost on it.
 *
 * A write that still loses after MAX_RESTAMPS new stamps, such as one of
 * many concurrent adjustments to a counter, is written unordered: without
 * the stamp's condition, as before commit-ordered stamps, rather than
 * failing. Its stamp is still past the last one it saw.
 */
export async function withCommitOrderedStamp<R>(
  write: (stamp: string, ordered: boolean) => Promise<R>,
  firstStamp: string = new Date().toISOString(),
): Promise<R> {
  let stamp = firstStamp;
  for (let attempt = 1; ; attempt++) {
    const ordered = attempt <= MAX_RESTAMPS + 1;
    try {
      return await write(stamp, ordered);
    } catch (err) {
      if (!(err instanceof StampLost) || !ordered) throw err;
      if (attempt > MAX_RESTAMPS) {
        console.warn(
          'Writing unordered: lost on updatedAt',
          attempt,
          'times; another write keeps committing first',
        );
      }
      await new Promise((resolve) =>
        setTimeout(resolve, restampDelayMs(attempt)),
      );
      stamp = stampAfter(err.stored);
    }
  }
}
