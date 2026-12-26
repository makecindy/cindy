import { createIpcError } from '../../shared/ipc-errors.js';
import type { HostWechatAuthorizationDelivery } from './hostWechatAuthorization.js';
import type { RegionalDocument, RegionalProxy } from './regionalClientHandoff.js';
import type { RegionalPushFrameTarget } from './regionalPushDelivery.js';

export interface RegionalClientDocumentRef {
  readonly id: string;
  readonly signal: AbortSignal;
}

export interface RegionalClientProxyPorts {
  captureDocument(document: RegionalDocument): RegionalClientDocumentRef | null;
  openWindow(document: RegionalDocument): Promise<{ control: { assertCurrent(): void } }>;
  isTrusted(document: RegionalDocument): boolean;
  frameOf(document: RegionalDocument): RegionalPushFrameTarget | null;
  wechatAuthorization: Pick<HostWechatAuthorizationDelivery, 'invokeAuthorize' | 'invokeCancel'>;
  invokeHost(
    channel: 'wechatBot:authorize' | 'wechatBot:cancel-authorization' | 'wechatBot:set-working-directory',
    args: readonly unknown[],
    document: RegionalClientDocumentRef,
  ): Promise<unknown>;
}

function unavailable(): never {
  throw createIpcError('PERMISSION_DENIED', 'Regional IM window unavailable');
}

export function createRegionalClientProxy(ports: RegionalClientProxyPorts): RegionalProxy {
  async function prepare(document: RegionalDocument) {
    if (!document || document.isDestroyed() || !ports.isTrusted(document)) unavailable();
    const captured = ports.captureDocument(document);
    if (!captured || captured.signal.aborted) unavailable();
    const origin = await ports.openWindow(document);
    if (document.isDestroyed() || captured.signal.aborted || !ports.isTrusted(document)) unavailable();
    origin.control.assertCurrent();
    return captured;
  }

  function buildEvent(document: RegionalDocument) {
    const frame = ports.frameOf(document);
    if (!frame || frame.isDestroyed() || frame.detached === true) unavailable();
    return {
      sender: document,
      senderFrame: frame,
    };
  }

  return {
    async authorize(document) {
      const captured = await prepare(document);
      const event = buildEvent(document);
      return ports.wechatAuthorization.invokeAuthorize(
        event,
        captured,
        () => ports.invokeHost('wechatBot:authorize', [], captured),
      );
    },
    async cancelAuthorization(document) {
      const captured = await prepare(document);
      const event = buildEvent(document);
      return ports.wechatAuthorization.invokeCancel(
        event,
        captured,
        () => ports.invokeHost('wechatBot:cancel-authorization', [], captured),
      );
    },
    async chooseDirectory(document, selected) {
      const captured = await prepare(document);
      return ports.invokeHost('wechatBot:set-working-directory', [selected], captured);
    },
  };
}
