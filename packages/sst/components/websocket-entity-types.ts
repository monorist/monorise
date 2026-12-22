/**
 * Checks `webSocket.entityTypes` when MonoriseCore turns WebSocket on.
 *
 * - An empty list would broadcast nothing, so it's refused.
 * - No list broadcasts every entity type, and every write in the table
 *   invokes the broadcast function. That works, but it's rarely what an app
 *   wants, so `warning` says so, for the deploy to print.
 */
export function checkWebSocketEntityTypes(
  id: string,
  entityTypes: string[] | undefined,
): { warning?: string } {
  if (entityTypes && !entityTypes.length) {
    throw new Error(
      'webSocket.entityTypes is empty, so nothing would be broadcast. List the entity types to broadcast, or leave it out to broadcast them all.',
    );
  }
  if (!entityTypes) {
    return {
      warning: `[monorise] ${id}: webSocket is on without entityTypes, so every write in the table invokes the broadcast function and every entity type is broadcast. List the entity types to broadcast in webSocket.entityTypes.`,
    };
  }
  return {};
}
