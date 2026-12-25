// One function's entry: only the analytics processor and its Firehose client.
import type { CoreConfig } from '../core-config';
import { handler } from '../processors/analytics-processor';

export const createAnalyticsHandler = (config: CoreConfig) =>
  handler(config.EntityConfig);
