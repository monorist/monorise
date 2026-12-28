// AWS SDK error names that mean "slow down", whatever their status code.
const THROTTLING = new Set([
  'ProvisionedThroughputExceededException',
  'RequestLimitExceeded',
  'ThrottlingException',
  'Throttling',
  'TooManyRequestsException',
]);
const TIMEOUTS = new Set([
  'TimeoutError',
  'RequestTimeout',
  'RequestTimeoutException',
]);
// Node's codes for a connection that dropped or couldn't be made.
const NETWORK = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'EAI_AGAIN',
]);

type AwsError = {
  name?: string;
  code?: string;
  cause?: unknown;
  $fault?: string;
  $retryable?: unknown;
  $metadata?: { httpStatusCode?: number };
};

/**
 * Whether an error came from AWS or the network failing for a while (a 5xx,
 * throttling, a timeout or a dropped connection), so the same call can
 * succeed later. Any other error, such as a record whose data can't be read
 * or a request DynamoDB refuses, fails the same way every time.
 */
export const isRetryableError = (error: unknown, depth = 0): boolean => {
  if (!error || typeof error !== 'object' || depth > 3) return false;
  const { name, code, cause, $fault, $retryable, $metadata } =
    error as AwsError;
  const status = $metadata?.httpStatusCode;
  return (
    !!$retryable ||
    $fault === 'server' ||
    (status !== undefined && (status >= 500 || status === 429)) ||
    (!!name && (THROTTLING.has(name) || TIMEOUTS.has(name))) ||
    (!!code && NETWORK.has(code)) ||
    isRetryableError(cause, depth + 1)
  );
};
