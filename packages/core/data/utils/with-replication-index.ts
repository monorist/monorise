import { EARLIER_INDEX_NAMES } from '../../constants/table';

// A missing index, or one still being built. DynamoDB answers with a
// ValidationException, LocalStack with a ResourceNotFoundException.
const isIndexUnavailable = (err: unknown) => {
  const { name, message } = (err ?? {}) as { name?: string; message?: string };
  return (
    (name === 'ValidationException' || name === 'ResourceNotFoundException') &&
    /index/i.test(message ?? '')
  );
};

/**
 * Runs a query on a replication index, or on the index of its earlier name if
 * the table has none of the current one: a table imported with
 * `fromTableName`, or one an earlier @monorise/sst made.
 *
 * While a deploy is replacing the indexes there may be neither. It then throws,
 * so the caller fails and is retried, rather than taking it for no rows.
 */
export const withReplicationIndex = async <T>(
  indexName: string,
  query: (indexName: string) => Promise<T>,
): Promise<T> => {
  try {
    return await query(indexName);
  } catch (err) {
    const earlierName = EARLIER_INDEX_NAMES[indexName];
    if (!earlierName || !isIndexUnavailable(err)) throw err;
    try {
      return await query(earlierName);
    } catch (earlierErr) {
      // Neither: the first error names the index the table should have.
      throw isIndexUnavailable(earlierErr) ? err : earlierErr;
    }
  }
};
