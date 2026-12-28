import { describe, expect, it, vi } from 'vitest';
import type { DependencyContainer as Container } from '../../services/DependencyContainer';

// The containers each entry builds, to read their DynamoDB clients.
const built = vi.hoisted(() => [] as Container[]);
vi.mock('../../services/DependencyContainer', async (importOriginal) => {
  const { DependencyContainer } =
    await importOriginal<typeof import('../../services/DependencyContainer')>();
  class Recorded extends DependencyContainer {
    constructor(...args: ConstructorParameters<typeof DependencyContainer>) {
      super(...args);
      built.push(this);
    }
  }
  return { DependencyContainer: Recorded };
});

import CoreFactory from '../../index';
import { createAppHandler } from '../app';
import {
  createWsBroadcast,
  createWsConnect,
  createWsDefault,
  createWsDisconnect,
} from '../websocket';

const config = {
  EntityConfig: {},
  AllowedEntityTypes: [],
  EmailAuthEnabledEntities: [],
} as never;

const maxAttemptsOf = (create: () => unknown) => {
  built.length = 0;
  create();
  expect(built).toHaveLength(1);
  return built[0].dynamodbClient.config.maxAttempts();
};

// A brief DynamoDB error shouldn't fail a stream batch. Only the broadcast
// function retries more: the API and the WebSocket routes answer someone
// waiting, so they keep the SDK's default.
describe("each function's DynamoDB client", () => {
  it('retries more in the broadcast function', async () => {
    expect(await maxAttemptsOf(() => createWsBroadcast(config))).toBe(6);
    const [container] = built;
    const strategy = await container.dynamodbClient.config.retryStrategy();
    expect(strategy.mode).toBe('standard');
  });

  it("retries more in CoreFactory's broadcast handler, and only there", async () => {
    built.length = 0;
    new CoreFactory(config);
    const attempts = await Promise.all(
      built.map((container) => container.dynamodbClient.config.maxAttempts()),
    );
    // The container the other handlers share, then the broadcast's own.
    expect(attempts).toEqual([3, 6]);
  });

  it.each([
    ['the API', () => createAppHandler(config)],
    ['$connect', () => createWsConnect(config)],
    ['$disconnect', () => createWsDisconnect(config)],
    ['$default', () => createWsDefault(config)],
  ])('keeps the default in %s', async (_, create) => {
    expect(await maxAttemptsOf(create)).toBe(3);
  });
});
