// One function's entry: imports only what the search reindex needs, so the function's
// bundle leaves out the other handlers. See CoreFactory for all.
import type { CoreConfig } from '../core-config';
import { handler } from '../processors/search-index-processor';
import { DependencyContainer } from '../services/DependencyContainer';

export const createSearchReindexHandler = (config: CoreConfig) =>
  handler(new DependencyContainer(config));
