import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import type { Duplex } from 'node:stream';
import WebSocket, { type ClientOptions } from 'ws';

export function openDiscordWebSocket(
  url: string,
  socketOptions: ClientOptions,
  resolveAgent: (url: string) => Promise<HttpAgent | undefined>,
  assertActive: () => void,
): WebSocket {
  const agent = new URL(url).protocol === 'wss:' ? new HttpsAgent() : new HttpAgent();
  const connectDirect = agent.createConnection.bind(agent);
  // The SDK's factory must return synchronously. Resolve the route at each
  // socket dial (including Resume), with the upgrade still owned by ws.
  agent.createConnection = (options, callback) => {
    if (!callback) throw new Error('Discord Gateway socket requires an Agent callback');
    const done = callback as (error: Error | null, socket?: Duplex) => void;
    const finish = (error: Error | null, socket: Duplex) => {
      try {
        assertActive();
      } catch {
        socket?.destroy();
        done(new Error('Discord Gateway connection stopped'));
        return;
      }
      done(error, socket);
    };
    void (async () => {
      assertActive();
      const proxyAgent = await resolveAgent(url);
      assertActive();
      const socket = proxyAgent ? proxyAgent.createConnection(options, finish) : connectDirect(options);
      if (socket) finish(null, socket);
    })().catch(() => done(new Error('Discord Gateway route unavailable')));
    return undefined;
  };
  const socket = new WebSocket(url, { ...socketOptions, agent });
  // SDK teardown can remove its listener before a pending dial reports failure.
  socket.on('error', () => {});
  return socket;
}
