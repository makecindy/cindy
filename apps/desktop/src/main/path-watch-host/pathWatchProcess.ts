import { PathWatchServer } from './PathWatchServer.js';
import type { PathWatchRequest } from './protocol.js';

const { parentPort } = process as unknown as {
  parentPort: { postMessage(message: unknown): void; on(event: 'message', listener: (event: { data: unknown }) => void): void };
};

const server = new PathWatchServer(process.argv[2]!, message => parentPort.postMessage(message));
parentPort.on('message', event => server.receive(event.data as PathWatchRequest));
server.start();
