import { createIpcError } from '../../shared/ipc-errors.js';
import {
  DOCUMENT_SCOPED_IM_PUSH_CHANNELS,
  createRegionalPushDelivery,
  type RegionalPushContents,
  type RegionalPushDeliveryPorts,
  type RegionalPushDocumentTarget,
  type RegionalPushFrameTarget,
  type RegionalPushRegistration,
} from './regionalPushDelivery.js';

export interface DocumentScopedImPushStream {
  readonly id: string;
  readonly signal: AbortSignal;
}

export interface FeishuRegistrationInvokeSender extends RegionalPushContents {
  readonly mainFrame?: RegionalPushFrameTarget | null;
}

export interface FeishuRegistrationInvokeEvent {
  readonly sender: FeishuRegistrationInvokeSender;
  readonly senderFrame: RegionalPushFrameTarget | null;
}

export interface FeishuRegistrationInvokeDocument {
  readonly id: string;
  readonly signal: AbortSignal;
}

export interface FeishuRegistrationPushDeliveryPorts extends RegionalPushDeliveryPorts {
  currentStream(): DocumentScopedImPushStream | undefined;
  isTrustedWindow?(contents: RegionalPushContents): boolean;
}

export function isDocumentScopedImPushChannel(channel: string): boolean {
  return DOCUMENT_SCOPED_IM_PUSH_CHANNELS.has(channel);
}

export function createFeishuRegistrationPushDelivery(ports: FeishuRegistrationPushDeliveryPorts) {
  const delivery = createRegionalPushDelivery(ports, DOCUMENT_SCOPED_IM_PUSH_CHANNELS);
  const trackedStreams = new WeakSet<DocumentScopedImPushStream>();
  interface ActiveRecord {
    readonly contents: RegionalPushDocumentTarget['contents'];
    readonly frame: RegionalPushDocumentTarget['frame'];
    readonly ownerId: string;
    readonly ownerGeneration: number;
    readonly page: number;
    readonly registration: RegionalPushRegistration;
  }
  const activeByStream = new WeakMap<DocumentScopedImPushStream, Map<string, ActiveRecord>>();
  const activeMaps = new Set<Map<string, ActiveRecord>>();

  function removeRecord(stream: DocumentScopedImPushStream, document: string, record: ActiveRecord): void {
    const map = activeByStream.get(stream);
    if (map?.get(document) !== record) return;
    map.delete(document);
    if (!map.size) activeMaps.delete(map);
  }

  function closeConnection(connection: object): void {
    const map = activeByStream.get(connection as DocumentScopedImPushStream);
    if (map) {
      map.clear();
      activeMaps.delete(map);
    }
    delivery.closeConnection(connection);
  }

  function close(): void {
    for (const map of activeMaps) map.clear();
    activeMaps.clear();
    delivery.close();
  }

  function register(
    stream: DocumentScopedImPushStream,
    document: string,
    stamp: unknown,
    target: RegionalPushDocumentTarget,
  ): RegionalPushRegistration | null {
    if (stream.signal.aborted || ports.currentStream() !== stream) return null;
    if (!target || target.contents.isDestroyed() || target.frame.isDestroyed() || target.frame.detached === true) return null;
    if (ports.isTrustedWindow && !ports.isTrustedWindow(target.contents)) return null;
    if (ports.boundaryPending()) return null;
    const owner = ports.owner();
    const candidate = stamp as { dataOwnerId?: unknown; ownerGeneration?: unknown } | null;
    if (
      !owner?.dataOwnerId
      || candidate?.dataOwnerId !== owner.dataOwnerId
      || candidate.ownerGeneration !== owner.ownerGeneration
    ) {
      return null;
    }
    let page: number;
    try {
      page = target.pageGeneration();
    } catch {
      return null;
    }
    const existing = activeByStream.get(stream)?.get(document);
    if (existing) {
      if (
        existing.contents === target.contents
        && existing.frame === target.frame
        && existing.ownerId === owner.dataOwnerId
        && existing.ownerGeneration === owner.ownerGeneration
        && existing.page === page
      ) {
        return existing.registration;
      }
      return null;
    }
    let record: ActiveRecord | undefined;
    const registration = delivery.register(stream, document, stamp, {
      contents: target.contents,
      frame: target.frame,
      pageGeneration: () => target.pageGeneration(),
      watchGone(onGone) {
        return target.watchGone(() => {
          if (record) removeRecord(stream, document, record);
          onGone();
        });
      },
    });
    if (!registration) return null;
    const wrapped: RegionalPushRegistration = {
      retire() {
        if (record) removeRecord(stream, document, record);
        registration.retire();
      },
    };
    record = {
      contents: target.contents,
      frame: target.frame,
      ownerId: owner.dataOwnerId,
      ownerGeneration: owner.ownerGeneration,
      page,
      registration: wrapped,
    };
    let map = activeByStream.get(stream);
    if (!map) {
      map = new Map();
      activeByStream.set(stream, map);
    }
    map.set(document, record);
    activeMaps.add(map);
    if (!trackedStreams.has(stream)) {
      trackedStreams.add(stream);
      stream.signal.addEventListener('abort', () => closeConnection(stream), { once: true });
    }
    return wrapped;
  }

  async function invokeBegin<T>(
    event: FeishuRegistrationInvokeEvent,
    document: FeishuRegistrationInvokeDocument,
    invoke: () => Promise<T>,
  ): Promise<T> {
    const stream = ports.currentStream();
    const owner = ports.boundaryPending() ? null : ports.owner();
    const frame = event.senderFrame;
    const sender = event.sender;
    if (
      !stream
      || stream.signal.aborted
      || !owner?.dataOwnerId
      || !document.id
      || document.signal.aborted
      || !sender
      || !frame
      || sender.isDestroyed()
      || frame.isDestroyed()
      || frame.detached === true
      || (sender.mainFrame !== undefined && frame !== sender.mainFrame)
      || (ports.isTrustedWindow && !ports.isTrustedWindow(sender))
    ) {
      throw createIpcError('PERMISSION_DENIED', 'Feishu registration window unavailable');
    }
    const alreadyRegistered = activeByStream.get(stream)?.has(document.id) === true;
    const registration = register(stream, document.id, owner, {
      contents: sender,
      frame,
      pageGeneration: () => (document.signal.aborted ? 1 : 0),
      watchGone(onGone) {
        if (document.signal.aborted) {
          onGone();
          return () => {};
        }
        const retire = () => onGone();
        document.signal.addEventListener('abort', retire, { once: true });
        return () => document.signal.removeEventListener('abort', retire);
      },
    });
    if (!registration) {
      throw createIpcError('PERMISSION_DENIED', 'Feishu registration window unavailable');
    }
    try {
      return await invoke();
    } catch (error) {
      if (!alreadyRegistered) registration.retire();
      throw error;
    }
  }

  function receive(channel: string, envelope: unknown, ownerStamp: unknown): boolean {
    if (!DOCUMENT_SCOPED_IM_PUSH_CHANNELS.has(channel)) return false;
    const stream = ports.currentStream();
    const value = envelope as { document?: unknown; streamId?: unknown; value?: unknown } | null;
    if (!stream || stream.signal.aborted || value?.streamId !== stream.id || typeof value.document !== 'string') {
      return false;
    }
    const record = activeByStream.get(stream)?.get(value.document);
    if (record && ports.isTrustedWindow && !ports.isTrustedWindow(record.contents)) {
      record.registration.retire();
      return false;
    }
    return delivery.receive(stream, {
      type: 'plugin_push',
      channel,
      document: value.document,
      payload: value.value,
      ownerStamp,
    });
  }

  return {
    register,
    invokeBegin,
    receive,
    closeConnection,
    close,
    size: delivery.size,
  };
}

export type FeishuRegistrationPushDelivery = ReturnType<typeof createFeishuRegistrationPushDelivery>;
