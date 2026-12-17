import { createBlobStore } from '../../../../desktop/src/main/cindy-media/blobStore.js';
import { createMediaPublicationLock } from '../../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { assembleAccountRecordOperations, type RecordCaller, type RecordOwner } from '../../assembly/account-record-operations-stage5.js';

export const REMOTE_OUTBOX_CHANNELS = [
  'desktop:remote-outbox:list',
  'desktop:remote-outbox:remove',
  'desktop:remote-outbox:remove-session',
  'desktop:remote-outbox:upsert',
] as const;

export type RemoteOutboxChannel = typeof REMOTE_OUTBOX_CHANNELS[number];

export function isRemoteOutboxChannel(name: string): name is RemoteOutboxChannel {
  return (REMOTE_OUTBOX_CHANNELS as readonly string[]).includes(name);
}

type Lock = ReturnType<typeof createMediaPublicationLock>;
type RecordPorts = ReturnType<Parameters<typeof assembleAccountRecordOperations>[1]>['records'];
type Blobs = ReturnType<typeof createBlobStore>;

export interface RemoteOutboxMedia {
  withMediaLock<T>(run: (beforePublish: () => void) => Promise<T>): Promise<T>;
  assertMediaAvailable(url: string): void;
}

export interface RemoteOutboxPorts {
  readonly profile: string;
  current(): RecordOwner | null;
  /** Test seam only. Production shares one publication lock per profile with every Host outbox writer. */
  readonly media?: RemoteOutboxMedia;
  now?(): number;
}

export interface RemoteOutboxCall {
  readonly document: object;
  readonly signal: AbortSignal;
  registerReplyCheck?(check: () => boolean): void;
  assertCurrent(): void;
}

const locks = new Map<string, { lock: Lock; blobs: Blobs }>();

/**
 * One publication lock per profile inside the Host process. The same `.outbox-media.lock` file also excludes the
 * Desktop store and the media recycler in other processes, so the four outbox writes and the expiry prune that
 * runs inside each of them share a single writer.
 */
function profileMedia(profile: string): RemoteOutboxMedia {
  let entry = locks.get(profile);
  if (!entry) {
    entry = { lock: createMediaPublicationLock(() => profile), blobs: createBlobStore({ getUserDataDir: () => profile }) };
    locks.set(profile, entry);
  }
  const { lock, blobs } = entry;
  return {
    withMediaLock: work => lock.withMediaLock(work),
    assertMediaAvailable(url) {
      const blob = blobs.parseBlobUrl(url);
      if (blob && !blobs.hasContainedBlobSync(blob.hash, blob.ext)) throwIpcError('NOT_FOUND', 'Outbox attachment is unavailable');
    },
  };
}

function retired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original outbox writer retired');
}

function unsupported(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Operation unavailable in the outbox writer');
}

function readRemove(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throwIpcError('INVALID_PARAMS', 'Outbox removal required');
  const { sessionId, clientId, kind } = value as Record<string, unknown>;
  if (typeof sessionId !== 'string' || typeof clientId !== 'string') throwIpcError('INVALID_PARAMS', 'Outbox removal required');
  if (kind !== undefined && kind !== 'message' && kind !== 'creation') throwIpcError('INVALID_PARAMS', 'Unknown outbox kind');
  const removal: { sessionId: string; clientId: string; kind?: 'message' | 'creation' } = { sessionId, clientId };
  if (kind === 'message' || kind === 'creation') removal.kind = kind;
  return removal;
}

export function createRemoteOutboxRuntime(ports: RemoteOutboxPorts) {
  const media = ports.media ?? profileMedia(ports.profile);
  return async function execute(channel: RemoteOutboxChannel, args: readonly unknown[], call: RemoteOutboxCall): Promise<unknown> {
    if (!isRemoteOutboxChannel(channel)) unsupported();
    const owner = ports.current();
    if (!owner || owner.profile !== ports.profile) retired();
    call.assertCurrent();
    const caller: RecordCaller = {
      document: call.document,
      origin: 'document',
      sharedTask: false,
      assertAuthorized(name) {
        if (name !== channel) retired();
        call.signal.throwIfAborted();
        call.assertCurrent();
      },
    };
    const actions = assembleAccountRecordOperations(() => {
      const next = ports.current();
      return next && next.profile === ports.profile ? next : null;
    }, () => ({
      // Outbox calls never reach record ports; an empty table keeps every record action fail-closed.
      records: {} as RecordPorts,
      shares: { prepareUnlock: unsupported, cancel: unsupported, commit: unsupported, observeCommitted: unsupported },
      outbox: { now: ports.now ?? Date.now, withMediaLock: media.withMediaLock, assertMediaAvailable: media.assertMediaAvailable },
    })).attach(caller);
    call.registerReplyCheck?.(() => {
      try { call.assertCurrent(); caller.assertAuthorized(channel); return true; } catch { return false; }
    });
    switch (channel) {
      case 'desktop:remote-outbox:list': return actions[channel]();
      case 'desktop:remote-outbox:upsert': return actions[channel](args[0]);
      case 'desktop:remote-outbox:remove': return actions[channel](readRemove(args[0]));
      case 'desktop:remote-outbox:remove-session': {
        if (typeof args[0] !== 'string') throwIpcError('INVALID_PARAMS', 'sessionId required');
        return actions[channel](args[0]);
      }
    }
  };
}
