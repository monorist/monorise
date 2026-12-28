// The WebSocket functions' entry: imports only what they need, so their
// bundles leave out the processors. See CoreFactory for all.
import type { CoreConfig } from '../core-config';
import {
  $default,
  BROADCAST_DYNAMODB_RETRIES,
  broadcast,
  connect,
  disconnect,
} from '../processors/websocket-processor';
import { DependencyContainer } from '../services/DependencyContainer';

export const createWsConnect = (config: CoreConfig) =>
  connect(new DependencyContainer(config));
export const createWsDisconnect = (config: CoreConfig) =>
  disconnect(new DependencyContainer(config));
export const createWsDefault = (config: CoreConfig) =>
  $default(new DependencyContainer(config));
export const createWsBroadcast = (config: CoreConfig) =>
  broadcast(
    new DependencyContainer(config, { dynamodb: BROADCAST_DYNAMODB_RETRIES }),
  );
