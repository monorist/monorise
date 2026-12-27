import { ApiGatewayManagementApiClient } from '@aws-sdk/client-apigatewaymanagementapi';

/**
 * One API Gateway management client per endpoint, for the sandbox's life.
 *
 * Each client keeps its own HTTP agent and sockets. Creating one per message
 * and never destroying it leaked them, until a long-lived sandbox couldn't
 * open another socket (getaddrinfo EBUSY after ~170 messages) and failed
 * most messages until AWS recycled it.
 */
const clients = new Map<string, ApiGatewayManagementApiClient>();

export const getManagementApi = (
  endpoint: string,
): ApiGatewayManagementApiClient => {
  let client = clients.get(endpoint);
  if (!client) {
    client = new ApiGatewayManagementApiClient({ endpoint });
    clients.set(endpoint, client);
  }
  return client;
};
