import {
  ApiGatewayManagementApiClient,
  DeleteConnectionCommand,
} from '@aws-sdk/client-apigatewaymanagementapi';
import type { WebSocketRepository } from '../data/WebSocket';

/** How long a WebSocket ticket can wait to be used. */
export const TICKET_TTL_SECONDS = 30 * 60;

const isGone = (error: unknown) =>
  (error as { name?: string })?.name === 'GoneException' ||
  (error as { $metadata?: { httpStatusCode?: number } })?.$metadata
    ?.httpStatusCode === 410;

export class WebSocketService {
  constructor(private websocketRepository: WebSocketRepository) {}

  /**
   * Close every open WebSocket connection of `subscriberId`, the subscriber a
   * ticket named, and retire the tickets issued to them until now. For cutting
   * off a user's live updates at once, for example when they're deactivated.
   *
   * Each connection's records go first, so it gets no further broadcast and
   * may subscribe to nothing, then API Gateway closes it. Stop issuing the
   * subscriber tickets too, or their client reconnects with a new one.
   */
  async closeSubscriberConnections(
    subscriberId: string,
  ): Promise<{ closed: number }> {
    const closedAt = Date.now();
    await this.websocketRepository.noteSubscriberClosed(
      subscriberId,
      closedAt,
      Math.floor(closedAt / 1000) + TICKET_TTL_SECONDS + 60,
    );

    const connectionIds =
      await this.websocketRepository.querySubscriberConnections(subscriberId);
    if (!connectionIds.length) return { closed: 0 };

    const endpoint = process.env.WEBSOCKET_MANAGEMENT_ENDPOINT;
    const managementApi = endpoint
      ? new ApiGatewayManagementApiClient({ endpoint })
      : undefined;

    const failures: unknown[] = [];
    await Promise.all(
      connectionIds.map(async (connectionId) => {
        await this.websocketRepository.removeConnection(connectionId);
        if (!managementApi) return;
        try {
          await managementApi.send(
            new DeleteConnectionCommand({ ConnectionId: connectionId }),
          );
        } catch (error) {
          if (!isGone(error)) failures.push(error);
        }
      }),
    );

    if (!managementApi) {
      throw new Error(
        'WEBSOCKET_MANAGEMENT_ENDPOINT is not set, so the connections lost their subscriptions but stay open',
      );
    }
    if (failures.length) throw failures[0];
    return { closed: connectionIds.length };
  }
}
