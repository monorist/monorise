import { createMiddleware } from 'hono/factory';
import type { WebSocketService } from '../../services/websocket.service';

/**
 * `DELETE /ws/subscriber/:subscriberId/connections`: close every WebSocket
 * connection of a subscriber and retire the tickets issued to them so far.
 * Answers `{ closed }`, the number of connections it closed.
 */
export class CloseSubscriberConnectionsController {
  constructor(private websocketService: WebSocketService) {}

  controller = createMiddleware(async (c) => {
    const { subscriberId } = c.req.param() as { subscriberId: string };
    const result =
      await this.websocketService.closeSubscriberConnections(subscriberId);
    return c.json(result);
  });
}
