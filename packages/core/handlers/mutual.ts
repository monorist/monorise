// One function's entry: imports only what the relationship processor needs, so the function's
// bundle leaves out the other handlers. See CoreFactory for all.
import type { CoreConfig } from '../core-config';
import { handler } from '../processors/mutual-processor';
import { DependencyContainer } from '../services/DependencyContainer';

export const createMutualHandler = (config: CoreConfig) =>
  handler(new DependencyContainer(config));
