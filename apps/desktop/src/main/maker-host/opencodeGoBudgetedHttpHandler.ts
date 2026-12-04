import { randomUUID } from 'node:crypto';
import type { LocalRequestHandler } from '@cindy/anthropic-compat-proxy';
import type { OrcaBoundedModelRequest, OrcaBudgetStore } from '../maker-ipc/orcaBudgetedRequest.js';
import { createOpenCodeGoBudgetedSender } from './opencodeGoBudgetedSender.js';
import { createOpenCodeGoSpendObserver } from './opencodeGoSpendObserver.js';
import type { OpenCodeGoSpendReceipt } from './opencodeGoSpendReceipt.js';

type Inbound = Parameters<LocalRequestHandler>[0];
type BoundedUpstream = {
  ceilingMicrousd: number;
  allowanceReservation?: OrcaBoundedModelRequest['allowanceReservation'];
  upstreamBase: string;
  // Host supplies this only after proving the exact outgoing request is bounded.
  // No hidden retry, redirect, or fallback is permitted inside this operation.
  send: () => Promise<Response>;
};

export function createOpenCodeGoBudgetedHttpHandler(options: {
  scopeId: string;
  workerId: string;
  route: string;
  store: OrcaBudgetStore;
  prepare: (inbound: Inbound) => BoundedUpstream | null;
}): LocalRequestHandler {
  return async (inbound) => {
    const prepared = options.prepare(inbound);
    const send = createOpenCodeGoBudgetedSender(options.store, () => prepared && ({
      ceilingMicrousd: prepared.ceilingMicrousd,
      allowanceReservation: prepared.allowanceReservation,
      send: async () => {
        const response = await prepared.send();
        let receipt: OpenCodeGoSpendReceipt | null = null;
        // Fetch exposes decoded bytes. Do not forward the upstream compression header.
        const mediaType = response.headers.get('content-type') ?? 'application/octet-stream';
        const observe = createOpenCodeGoSpendObserver(() => options.workerId, (_worker, value) => { receipt = value; });
        const observer = observe({
          reqId: inbound.ctx.reqId,
          method: inbound.ctx.method,
          url: inbound.ctx.url,
          upstreamBase: prepared.upstreamBase,
          status: response.status,
          requestHeaders: inbound.ctx.headers,
          requestBody: inbound.rawBody,
          responseHeaders: { 'content-type': mediaType },
        });
        const reader = response.body?.getReader();
        if (!reader) return null;
        try {
          inbound.res.writeHead(response.status, { 'content-type': mediaType, 'cache-control': 'no-store' });
          while (true) {
            const next = await reader.read();
            if (next.done) break;
            const chunk = Buffer.from(next.value);
            observer?.onData?.(chunk);
            if (inbound.res.destroyed) throw new Error('Client closed before settlement');
            if (!inbound.res.write(chunk)) {
              await new Promise<void>((resolve, reject) => {
                const cleanup = () => {
                  inbound.res.off('drain', drain);
                  inbound.res.off('close', close);
                  inbound.res.off('error', fail);
                };
                const drain = () => { cleanup(); resolve(); };
                const fail = (error: Error) => { cleanup(); reject(error); };
                const close = () => fail(new Error('Client closed before settlement'));
                inbound.res.once('drain', drain);
                inbound.res.once('close', close);
                inbound.res.once('error', fail);
              });
            }
          }
          observer?.onEnd?.();
          return receipt;
        } catch (error) {
          observer?.onError?.(error instanceof Error ? error : new Error('Response stream interrupted'));
          await reader.cancel().catch(() => undefined);
          throw error;
        } finally {
          reader.releaseLock();
        }
      },
    }));
    const result = await send({
      scopeId: options.scopeId, workerId: options.workerId, route: options.route, requestId: randomUUID(),
    });
    if (inbound.res.destroyed) return;
    if (!inbound.res.headersSent) {
      const reason = result.status === 'blocked' ? result.reason : 'usage_not_confirmed';
      inbound.res.writeHead(result.status === 'blocked' ? 429 : 502, {
        'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
      });
      inbound.res.end(JSON.stringify({ error: { code: reason } }));
      return;
    }
    inbound.res.end();
  };
}
