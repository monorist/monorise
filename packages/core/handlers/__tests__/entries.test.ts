import { describe, expect, it } from 'vitest';
import { createAnalyticsHandler } from '../analytics';
import { createAnalyticsBackfillHandler } from '../analytics-backfill';
import { createAnalyticsMaterializationHandler } from '../analytics-materialization';
import { analyticsModelHandler } from '../analytics-model';
import { createAnalyticsQueryHandler } from '../analytics-query';
import { analyticsViewHandler } from '../analytics-view';
import { createAppHandler } from '../app';
import { createMutualHandler } from '../mutual';
import { createReplicationHandler } from '../replication';
import { createSearchReindexHandler } from '../search-reindex';
import { createTagHandler } from '../tag';
import { createTreeHandler } from '../tree';
import {
  createWsBroadcast,
  createWsConnect,
  createWsDefault,
  createWsDisconnect,
} from '../websocket';

// Each function's entry builds the same handler CoreFactory does, from the
// same config, without importing the others.
const config = {
  EntityConfig: {},
  AllowedEntityTypes: [],
  EmailAuthEnabledEntities: [],
} as never;

describe('function entries', () => {
  it('build a handler for each function', () => {
    const handlers = [
      createAppHandler(config),
      createMutualHandler(config),
      createTagHandler(config),
      createTreeHandler(config),
      createReplicationHandler(config),
      createSearchReindexHandler(config),
      createWsConnect(config),
      createWsDisconnect(config),
      createWsDefault(config),
      createWsBroadcast(config),
      createAnalyticsHandler(config),
      createAnalyticsBackfillHandler(config),
      createAnalyticsMaterializationHandler(),
      createAnalyticsQueryHandler(),
      analyticsModelHandler,
      analyticsViewHandler,
    ];
    for (const handler of handlers) expect(typeof handler).toBe('function');
  });
});
