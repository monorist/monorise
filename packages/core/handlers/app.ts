// One function's entry: imports only what the app handler needs, so the
// function's bundle leaves out the processors. See CoreFactory for all.
import type { CoreConfig } from '../core-config';
import { type AppHandleArgs, appHandler } from '../handles/app';
import { DependencyContainer } from '../services/DependencyContainer';

export const createAppHandler = (
  config: CoreConfig,
  args: AppHandleArgs = {},
) => appHandler(new DependencyContainer(config))(args);
