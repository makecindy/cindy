import { connect } from 'node:net';
import type { Server as HttpServer } from 'node:http';
import { createServer, type SecureContextOptions } from 'node:tls';

export function createTurnIngress(tls: SecureContextOptions, http: HttpServer, turnSocket: string) {
  const pending = new Set<import('node:net').Socket>();
  let mediaStreams = 0;
  const server = createServer({ ...tls, handshakeTimeout: 10_000 }, socket => {
    socket.setTimeout(10_000, abandon);
    socket.once('readable', () => {
      const first: Buffer | null = socket.read(1);
      if (!first) return socket.destroy();
      socket.off('timeout', abandon);
      socket.setTimeout(0);
      socket.unshift(first);
      if (first[0] !== 0) {
        http.emit('connection', socket);
        socket.resume();
        return;
      }
      if (mediaStreams >= 96) return socket.destroy();
      mediaStreams++;
      const backend = connect(turnSocket);
      backend.on('error', () => socket.destroy());
      backend.once('close', () => socket.destroy());
      socket.once('close', () => { mediaStreams--; backend.destroy(); });
      socket.pipe(backend).pipe(socket);
    });
    function abandon() { socket.destroy(); }
    socket.on('error', abandon);
  });
  server.on('connection', socket => {
    pending.add(socket);
    socket.once('close', () => pending.delete(socket));
  });
  server.once('listening', () => http.emit('listening'));
  server.once('close', () => http.close());
  return { server, closeConnections() { for (const socket of pending) socket.destroy(); } };
}
