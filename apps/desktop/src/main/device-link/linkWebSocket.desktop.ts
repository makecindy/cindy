import WebSocket from 'ws';
import type { TransportCloseReceipt } from '@cindy/device-link';
import type { LinkTrafficTotals } from '../../shared/deviceLinkIpc';
import { createOutboundHttpAgent } from '../maker-host/outbound-fetch.desktop';
import { currentLinkTraffic } from './linkTraffic.desktop';

export async function openLinkWebSocket(
  protocol: keyof LinkTrafficTotals,
  url: string,
  options: WebSocket.ClientOptions,
): Promise<WebSocket & TransportCloseReceipt> {
  const meter = currentLinkTraffic();
  const ws = new WebSocket(url, {
    ...options,
    agent: await createOutboundHttpAgent(url),
    finishRequest(request, ws) {
      request.once('socket', socket => {
        const sent = socket.bytesWritten, received = socket.bytesRead;
        const stop = meter.track(protocol, () => ({ sent: socket.bytesWritten - sent, received: socket.bytesRead - received }));
        let upgraded = false;
        request.once('upgrade', () => { upgraded = true; });
        ws.once('close', stop);
        request.once('close', () => {
          if (upgraded) return;
          ws.off('close', stop);
          stop();
        });
      });
      if (options.finishRequest) options.finishRequest(request, ws);
      else request.end();
    },
  });
  const executorClosed = new Promise<void>((resolve, reject) => {
    ws.once('close', () => {
      if (ws.readyState !== WebSocket.CLOSED) reject(new Error('DISCONNECT_UNVERIFIED'));
      else resolve();
    });
  });
  void executorClosed.catch(() => {});
  return Object.assign(ws, { executorClosed });
}
