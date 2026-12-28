import net from 'node:net';
import type { TunnelConnection, TunnelConnectionEvents } from './tunnelStreams.js';

const CONNECT_TIMEOUT_MS = 5_000;

export type LoopbackAddress = '127.0.0.1' | '::1';

export type ConnectLoopback = (host: LoopbackAddress, port: number, events: TunnelConnectionEvents) => Promise<TunnelConnection>;

export const connectLoopback: ConnectLoopback = (host, port, events) => new Promise((resolve, reject) => {
  const socket = net.connect({ host, port });
  let connected = false;
  let ended = false;
  const end = () => {
    if (!connected || ended) return;
    ended = true;
    events.end();
  };
  const timer = setTimeout(() => {
    socket.destroy();
    reject(new Error('connect timed out'));
  }, CONNECT_TIMEOUT_MS);
  timer.unref?.();
  const connection: TunnelConnection = {
    write: (data) => new Promise((done, failed) => {
      if (socket.destroyed) {
        failed(new Error('socket closed'));
        return;
      }
      socket.write(data, (error) => (error ? failed(error) : done()));
    }),
    pause: () => socket.pause(),
    resume: () => socket.resume(),
    destroy: () => socket.destroy(),
  };
  socket.setNoDelay(true);
  socket.on('data', (chunk: Buffer) => events.data(chunk));
  socket.on('end', end);
  socket.on('close', end);
  socket.on('error', (error) => {
    if (connected) return;
    clearTimeout(timer);
    reject(error);
  });
  socket.once('connect', () => {
    connected = true;
    clearTimeout(timer);
    resolve(connection);
  });
});
