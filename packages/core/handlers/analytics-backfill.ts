// One function's entry: only the analytics backfill and its clients.
import type { CoreConfig } from '../core-config';
import { handler } from '../processors/analytics-backfill-processor';

export const createAnalyticsBackfillHandler = (config: CoreConfig) =>
  handler(config.EntityConfig);
