import { verify } from 'node:crypto';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { drainReceiptBytes, type DrainRequest } from '../../../desktop/src/main/device-link/mediaWindowDrainCore.js';
import { captureMediaWindow } from '../ipc/document-lifetime.js';
import type { createPlatformClientBridge } from '../platform/client-bridge.js';
import type { DocumentRegistration } from './request-document.js';

export async function drainMediaDesktop(ctx: HostIpcHandlerContext, documents: ReadonlySet<DocumentRegistration>,
  operation: string, cancelled: AbortSignal) {
  const window = captureMediaWindow(ctx);
  const bridge = (ctx as HostIpcHandlerContext & { platformClient?: ReturnType<typeof createPlatformClientBridge> }).platformClient;
  if (!bridge || window.documentId !== ctx.callerDocument) throw Error('MEDIA_WINDOW_UNAVAILABLE');
  const client = bridge.captureMediaClient();
  const signal = AbortSignal.any([cancelled, window.signal]);
  const request: DrainRequest = {
    method: 'media.drain', phase: 'drain', instanceId: window.instanceId, streamId: window.streamId, documentId: window.documentId,
    connectionGeneration: window.connectionGeneration, owner: ctx.owner, documents: [...documents].map(d => d.document).sort(),
    channel: client.channel, sequence: client.sequence, operation,
  };
  const check = () => { signal.throwIfAborted(); client.check(); window.check(); };
  async function exchange(input: DrainRequest) {
    check();
    const proof = await bridge!.call(input, { signal });
    check();
    if (typeof proof !== 'string' || !/^[a-zA-Z0-9_-]{86}$/.test(proof) ||
        Buffer.from(proof, 'base64url').toString('base64url') !== proof ||
        !verify(null, drainReceiptBytes(input), window.key, Buffer.from(proof, 'base64url')))
      throw Error('MEDIA_DRAIN_UNCONFIRMED');
  }
  await exchange(request);
  return { check, confirm: () => exchange({ ...request, phase: 'confirm' }) };
}
