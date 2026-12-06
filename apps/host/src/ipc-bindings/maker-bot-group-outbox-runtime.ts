import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createBotGroupOutboxStorage, retainBotGroupOutboxMedia } from '../../../desktop/src/main/maker-ipc/botGroupOutboxCore.js';
import type { BotGroupOutboxOwner, BotGroupOutboxStoredEntry } from '../../../desktop/src/shared/botGroupOutboxStorage.js';
import * as ledger from '../../../desktop/src/main/cindy-media/ledger.js';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { MakerBotGroupOutboxDeps } from './maker-bot-group-outbox.js';
import type { createHostGroupEntry } from '../agent/group-entry.js';
import { onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';

interface DbPorts { drizzle: NonNullable<Parameters<typeof ledger.hasRef>[1]> }
const DOCUMENT_LEASE_MS = 60_000;
const mediaRefKind = 'bot-group-attachment';
const refIdOf = (groupId: string, clientId: string) =>
  `outbox:${createHash('sha256').update(JSON.stringify([groupId, clientId])).digest('hex')}`;

class HostOutboxSender extends EventEmitter {
  private destroyed = false;
  expiresAt = 0;
  isDestroyed(): boolean { return this.destroyed; }
  dispose(): void {
    this.destroyed = true;
    this.emit('destroyed');
    this.removeAllListeners();
  }
}

export interface HostBotGroupOutboxRuntimeDeps {
  currentOwner: () => BotGroupOutboxOwner;
  boundaryPending: () => boolean;
  holdGeneration: () => number;
  isProfileHeld: () => boolean;
  assertWritable: () => void;
  now?: () => number;
  ownerRoot: () => string;
  db: () => DbPorts;
  parseBlobUrl: (url: string) => { hash: string; ext: string } | null;
  groupEntry: () => Pick<ReturnType<typeof createHostGroupEntry>, 'sendOutboxMessage' | 'readOutboxReceipt'> | null;
  publish: (event: unknown) => void;
}

export function createHostBotGroupOutboxRuntime(deps: HostBotGroupOutboxRuntimeDeps): {
  botGroupOutbox: NonNullable<MakerBotGroupOutboxDeps['botGroupOutbox']>;
  recoverReceipts(): Promise<void>;
  dispose(): void;
} {
  const senders = new Map<string, HostOutboxSender>();
  const delivery = new AbortController();
  const passive = new HostOutboxSender();
  const revoke = (id: string, sender: HostOutboxSender) => {
    senders.delete(id);
    sender.dispose();
  };
  const senderFor = (ctx: HostIpcHandlerContext, action: string): HostOutboxSender => {
    const now = deps.now?.() ?? performance.now();
    // Existing outbox snapshots renew a live document. Expiration also covers
    // loss of the whole Desktop process, when no close IPC can be issued.
    for (const [id, sender] of senders) if (sender.expiresAt <= now) revoke(id, sender);
    const id = ctx.callerDocument;
    if (action === 'claim' && !id) throwIpcError('PRECONDITION_FAILED', 'Outbox claim requires a window document');
    if (!id) return passive;
    let sender = senders.get(id);
    if (action === 'release') {
      if (sender) revoke(id, sender);
      return passive;
    }
    if (!sender && action === 'claim') {
      sender = new HostOutboxSender();
      senders.set(id, sender);
    }
    if (sender) sender.expiresAt = now + DOCUMENT_LEASE_MS;
    return sender ?? passive;
  };
  const mediaHashes = (entry: BotGroupOutboxStoredEntry): string[] => [...entry.files as Array<{ url?: string; annotationSourceUrl?: string }>,
    ...(entry.prepared as Array<{ url?: string; annotationSourceUrl?: string }> | undefined ?? [])]
    .flatMap(file => [file.url, file.annotationSourceUrl].flatMap(url => {
      const blob = url && deps.parseBlobUrl(url);
      return blob ? [blob.hash] : [];
    }));
  const storage = createBotGroupOutboxStorage({
    currentOwner: deps.currentOwner,
    boundaryPending: deps.boundaryPending,
    holdGeneration: () => deps.holdGeneration() * 2 - Number(deps.isProfileHeld()),
    assertWritable: deps.assertWritable,
    ownerRoot: deps.ownerRoot,
    legacyPolicy: 'preserve',
    readReceipt: (input, assertCurrent) => deps.groupEntry()?.readOutboxReceipt(input, assertCurrent),
    retain: async (entry: BotGroupOutboxStoredEntry, check: () => void) => {
      const db = deps.db().drizzle;
      return retainBotGroupOutboxMedia(entry, check, {
        hasRef: args => ledger.hasRef({ ...args, refKind: mediaRefKind }, db),
        pinBlob: hash => ledger.pinBlob(hash, db),
        addRef: args => ledger.addRef({ ...args, refKind: mediaRefKind, originKind: 'user' }, db),
        removeRefById: id => ledger.removeRefById(id, db),
        parseBlobUrl: deps.parseBlobUrl,
      });
    },
    release: async (groupId, clientId) => {
      await ledger.removeRefs({ refKind: mediaRefKind, refId: refIdOf(groupId, clientId) }, deps.db().drizzle);
    },
    releaseReplaced: async replacement => {
      const { groupId, clientId } = replacement.input;
      await ledger.removeRefsExceptHashes({
        refKind: mediaRefKind,
        refId: refIdOf(groupId, clientId),
        keepHashes: mediaHashes(replacement),
      }, deps.db().drizzle);
    },
    publish: deps.publish,
  });
  const offOwner = onAppSessionInvalidated(() => queueMicrotask(storage.observeOwner));
  return {
    botGroupOutbox: {
      access: (input: unknown, ctx: HostIpcHandlerContext) => storage.access(input, ctx.signal),
      command: (input: unknown, ctx: HostIpcHandlerContext) =>
        storage.command(senderFor(ctx, (input as { action: string }).action), input, ctx.signal),
      send: (input: unknown, execution: unknown, ctx: HostIpcHandlerContext) => {
        if (execution === undefined || execution === null) throwIpcError('PRECONDITION_FAILED', 'Explicit outbox execution is required');
        return storage.send(senderFor(ctx, 'send'), input, execution, {
          send: (saved, authority) => deps.groupEntry()?.sendOutboxMessage(saved, authority)
            ?? Promise.resolve({ ok: false, errorCode: 'HOST_NOT_READY', message: 'Host group service unavailable' }),
        }, ctx.signal, delivery.signal);
      },
    },
    async recoverReceipts() {
      if (!deps.groupEntry()) return;
      try { await storage.recoverReceipts(); } catch { /* Retry on release or the next writable command. */ }
    },
    dispose() {
      delivery.abort();
      offOwner();
      for (const sender of senders.values()) sender.dispose();
      senders.clear();
    },
  };
}
