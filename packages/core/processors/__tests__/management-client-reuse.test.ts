import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Each ApiGatewayManagementApiClient keeps its own HTTP agent and sockets.
// One per message leaked them until a sandbox couldn't open another socket
// (getaddrinfo EBUSY after ~170 messages), so the handlers share one client
// per endpoint for the sandbox's life.
const constructed = vi.hoisted(() => ({ endpoints: [] as string[] }));

vi.mock('@aws-sdk/client-apigatewaymanagementapi', () => {
  class ApiGatewayManagementApiClient {
    constructor({ endpoint }: { endpoint: string }) {
      constructed.endpoints.push(endpoint);
    }
    send = vi.fn().mockResolvedValue({});
  }
  class PostToConnectionCommand {
    constructor(public input: unknown) {}
  }
  class DeleteConnectionCommand {
    constructor(public input: unknown) {}
  }
  return {
    ApiGatewayManagementApiClient,
    PostToConnectionCommand,
    DeleteConnectionCommand,
  };
});

import { WebSocketService } from '../../services/websocket.service';
import { $default, broadcast } from '../websocket-processor';

const wsRepo = () => ({
  getConnection: vi.fn().mockResolvedValue({ subscriberId: 's1' }),
  createSubscription: vi.fn().mockResolvedValue(undefined),
  deleteSubscription: vi.fn().mockResolvedValue(undefined),
  querySubscriptionsByKey: vi.fn().mockResolvedValue([]),
  queryFeedEntityTypes: vi.fn().mockResolvedValue([]),
  queryMutualConnectionsOfType: vi.fn().mockResolvedValue([]),
  queryFeedSubscriptions: vi.fn().mockResolvedValue([]),
  noteSubscriberClosed: vi.fn().mockResolvedValue(undefined),
  querySubscriberConnections: vi.fn().mockResolvedValue(['conn-1']),
  removeConnection: vi.fn().mockResolvedValue(undefined),
});

const container = (repo: ReturnType<typeof wsRepo>) =>
  ({
    websocketRepository: repo,
    config: { EntityConfig: { student: {} } },
  }) as never;

const ping = {
  requestContext: { connectionId: 'conn-1' },
  body: JSON.stringify({ action: 'ping', id: 'p' }),
} as never;

const record = {
  Records: [
    {
      eventName: 'MODIFY',
      dynamodb: {
        NewImage: { PK: { S: 'student#s1' }, SK: { S: '#METADATA#' } },
      },
    },
  ],
} as never;

describe('the API Gateway management client', () => {
  const previous = process.env.WEBSOCKET_MANAGEMENT_ENDPOINT;
  beforeEach(() => {
    process.env.WEBSOCKET_MANAGEMENT_ENDPOINT = 'https://ws.example.test/prod';
    constructed.endpoints.length = 0;
  });
  afterEach(() => {
    process.env.WEBSOCKET_MANAGEMENT_ENDPOINT = previous;
  });

  it('is created once for many messages, broadcasts and closes', async () => {
    const repo = wsRepo();
    const handle = $default(container(repo));
    const onRecords = broadcast(container(repo));
    const service = new WebSocketService(repo as never);

    for (let i = 0; i < 5; i++) {
      await handle(ping);
      await onRecords(record);
      await service.closeSubscriberConnections('s1');
    }

    // Vitest gives each test file its own modules, so the cache starts empty.
    expect(constructed.endpoints).toEqual(['https://ws.example.test/prod']);
  });

  it('is created again for a different endpoint', async () => {
    const repo = wsRepo();
    const handle = $default(container(repo));
    await handle(ping);
    process.env.WEBSOCKET_MANAGEMENT_ENDPOINT =
      'https://other.example.test/prod';
    await handle(ping);
    await handle(ping);

    expect(constructed.endpoints).toContain('https://other.example.test/prod');
    expect(
      constructed.endpoints.filter(
        (e) => e === 'https://other.example.test/prod',
      ),
    ).toHaveLength(1);
  });
});
