import type { ClientRequest } from 'node:http';
import type { TLSSocket } from 'node:tls';

export function createWebSocketHandshakeTiming(now: () => number = () => performance.now()) {
  const startedAt = now();
  const elapsed = () => Math.max(0, Math.round(now() - startedAt));
  const timing: {
    socketAssignedMs?: number;
    dnsResolvedMs?: number;
    tcpConnectedMs?: number;
    tlsConnectedMs?: number;
    upgradeResponseMs?: number;
    responseWaitMs?: number;
    reusedSocket?: boolean;
    tlsResumed?: boolean;
  } = {};
  let request: ClientRequest | undefined;

  return {
    finishRequest(req: ClientRequest): void {
      request = req;
      req.once('socket', (socket) => {
        timing.socketAssignedMs = elapsed();
        const tls = socket as TLSSocket;
        if (tls.encrypted) timing.tlsResumed = tls.isSessionReused();
        socket.once('lookup', (error) => {
          if (!error) timing.dnsResolvedMs = elapsed();
        });
        socket.once('connect', () => {
          timing.tcpConnectedMs = elapsed();
        });
        socket.once('secureConnect', () => {
          timing.tlsConnectedMs = elapsed();
          timing.tlsResumed = tls.isSessionReused();
        });
      });
      const responded = () => {
        timing.upgradeResponseMs = elapsed();
        timing.reusedSocket = req.reusedSocket;
        const ready = timing.tlsConnectedMs ?? timing.tcpConnectedMs ?? timing.socketAssignedMs;
        if (ready !== undefined) timing.responseWaitMs = timing.upgradeResponseMs - ready;
      };
      req.prependOnceListener('upgrade', responded);
      req.prependOnceListener('response', responded);
      req.end();
    },
    snapshot() {
      return { ...timing, reusedSocket: request?.reusedSocket };
    },
  };
}
