import { describe, expect, it, vi } from 'vitest';
import { ENTITY_REPLICATION_INDEX } from '../../constants/table';
import { withReplicationIndex } from './with-replication-index';

const failure = (name: string, message: string) =>
  Object.assign(new Error(message), { name });
// As DynamoDB words them.
const missing = (index: string) =>
  failure(
    'ValidationException',
    `The table does not have the specified index: ${index}`,
  );

describe('withReplicationIndex', () => {
  it('asks only for the current index when the table has it', async () => {
    const query = vi.fn().mockResolvedValue('rows');
    expect(await withReplicationIndex(ENTITY_REPLICATION_INDEX, query)).toBe(
      'rows',
    );
    expect(query.mock.calls).toEqual([[ENTITY_REPLICATION_INDEX]]);
  });

  it.each([
    missing(ENTITY_REPLICATION_INDEX),
    failure(
      'ValidationException',
      `Cannot read from backfilling global secondary index: ${ENTITY_REPLICATION_INDEX}`,
    ),
  ])('falls back to the earlier name: $message', async (error) => {
    const query = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValue('rows');
    expect(await withReplicationIndex(ENTITY_REPLICATION_INDEX, query)).toBe(
      'rows',
    );
    expect(query).toHaveBeenLastCalledWith('ENTITY_REPLICATION_INDEX');
  });

  it('throws when the table has neither, naming the current one', async () => {
    const query = vi.fn(async (index: string) => {
      throw missing(index);
    });
    await expect(
      withReplicationIndex(ENTITY_REPLICATION_INDEX, query),
    ).rejects.toThrow(ENTITY_REPLICATION_INDEX);
  });

  it("doesn't fall back on any other failure", async () => {
    const query = vi
      .fn()
      .mockRejectedValue(
        failure('ProvisionedThroughputExceededException', 'Slow down'),
      );
    await expect(
      withReplicationIndex(ENTITY_REPLICATION_INDEX, query),
    ).rejects.toThrow('Slow down');
    expect(query).toHaveBeenCalledTimes(1);
  });
});
