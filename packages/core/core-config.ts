import type { DependencyContainer } from './services/DependencyContainer';

/** The configuration Core's handlers are built from, as `CoreFactory` takes it. */
export type CoreConfig = ConstructorParameters<typeof DependencyContainer>[0];
