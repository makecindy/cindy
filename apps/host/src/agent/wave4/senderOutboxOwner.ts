import { constants, lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { createBlobStore } from '../../../../desktop/src/main/cindy-media/blobStore.js';
import { createMediaPublicationLock } from '../../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { isDeviceLinkInvoke } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { createScopedOutbox } from '../../../../desktop/src/main/maker-host/outboxOperationScopeCore.js';
import { serializeOutboxOperation } from '../../../../desktop/src/main/maker-host/remoteOutboxStoreCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration, createRequestDocumentRegistry } from '../../assembly/request-document.js';
import type { HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';

const queue = 'desktop-remote-outbox.json';
const fence = '.sender-outbox.lock';

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original outbox writer unavailable');
}

function identity(file: string, directory = true) {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.ino || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) ||
      !path.isAbsolute(file) || path.relative(realpathSync.native(file), file)) unavailable();
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}

export interface SenderOutboxProof {
  readonly accountDirectory: string;
  readonly rootIdentity: string;
  readonly lockIdentity: string;
  assertStoppedAndDrained(): void;
}

interface Target {
  location: 'local' | 'remote';
  profile: string;
  ownerId: string;
}

interface SenderWriter {
  submit<T>(work: () => Promise<T>): Promise<T>;
  stopAndDrain(target: Target): Promise<void>;
  readonly proof: SenderOutboxProof;
}

export async function withSenderOutboxWriter<T>(accountDirectory: string, use: (writer: SenderWriter) => Promise<T>) {
  const rootIdentity = identity(accountDirectory);
  const lock = path.join(accountDirectory, fence);
  const file = path.join(accountDirectory, queue);
  const checkRoot = () => {
    if (identity(accountDirectory) !== rootIdentity) unavailable();
  };
  return withCrossProcessLock(lock, { label: 'sender-outbox', waitMs: 0, beforeAttempt: checkRoot }, async status => {
    if (!status.held) unavailable();
    const lockIdentity = identity(lock, false);
    const pending = new Set<Promise<void>>();
    let closed = false, stopped = false, drained = false;
    let draining: Promise<void> | undefined;
    const current = () => {
      checkRoot();
      if (closed || identity(lock, false) !== lockIdentity) unavailable();
    };
    async function submit<R>(work: () => Promise<R>) {
      current();
      if (stopped) unavailable();
      const done = Promise.withResolvers<void>();
      pending.add(done.promise);
      try { return await work(); }
      finally { pending.delete(done.promise); done.resolve(); }
    }
    async function drain() {
      await Promise.all(pending);
      await serializeOutboxOperation(file, async () => current());
      current();
      drained = true;
    }
    async function stopAndDrain(target: Target) {
      current();
      if (target.location !== 'local' || !target.ownerId) unavailable();
      const directory = ownerScopedPath(target.profile, target.ownerId);
      if (directory !== accountDirectory || identity(directory) !== rootIdentity) unavailable();
      stopped = true;
      return draining ??= drain();
    }
    const proof = Object.freeze({
      accountDirectory, rootIdentity, lockIdentity,
      assertStoppedAndDrained() {
        current();
        if (!stopped || !drained || pending.size) unavailable();
      },
    });
    try { return await use({ submit, stopAndDrain, proof }); }
    finally {
      closed = true;
      await Promise.all(pending);
      await serializeOutboxOperation(file, async () => checkRoot());
    }
  });
}

export interface SenderOutboxPorts {
  readonly authority: HostTaskWriteAdmissionDeps;
  admission(): (AdmissionLease & { assertDeliveryCurrent?(): void }) | null;
  captureDocument: ReturnType<typeof createRequestDocumentRegistry>['capture'];
  readonly registration: DocumentRegistration;
  sender(): { location: 'local' | 'remote'; proof: SenderOutboxProof } | null;
}

type Removal = Parameters<ReturnType<typeof createScopedOutbox>['remove']>[1];

export function createSenderOutboxOwner(ports: SenderOutboxPorts) {
  const { authority, registration } = ports;
  const lease = ports.admission() ?? unavailable();
  const owner = { ...authority.readOwnerStamp() };
  const database = getCurrentDbClientSnapshot();
  const sender = ports.sender();
  if (!owner.dataOwnerId || !database || database.userId !== owner.dataOwnerId ||
      !sender || sender.location !== 'local' || !registration) unavailable();
  const { proof } = sender;
  const profile = lease.profile;
  const accountDirectory = ownerScopedPath(profile, owner.dataOwnerId);
  const root = identity(profile);
  const directory = identity(accountDirectory);
  const lock = path.join(accountDirectory, fence);
  const { lockIdentity } = proof;
  const checkLease = (lease.assertDeliveryCurrent ?? lease.assertCurrent).bind(lease);
  function delivery() {
    const source = ports.sender();
    if (!source || source.location !== 'local' || source.proof !== proof ||
        proof.accountDirectory !== accountDirectory || proof.rootIdentity !== directory ||
        identity(profile) !== root || identity(accountDirectory) !== directory ||
        identity(lock, false) !== lockIdentity) unavailable();
    proof.assertStoppedAndDrained();
    if (ports.admission() !== lease || getCurrentDbClientSnapshot() !== database) unavailable();
    if (authority.isOwnerBoundaryPending() || !matchesHostIpcOwnerStamp(owner, authority.readOwnerStamp())) unavailable();
  }
  checkLease();
  delivery();
  const media = createMediaPublicationLock(() => profile);
  const blobs = createBlobStore({ getUserDataDir: () => profile });
  const store = createScopedOutbox({
    accountDirectory,
    withMediaLock: media.withMediaLock,
    assertMediaAvailable(url) {
      const blob = blobs.parseBlobUrl(url);
      if (!blob || !blobs.hasContainedBlobSync(blob.hash, blob.ext)) unavailable();
    },
  });

  function capture(ctx: HostIpcHandlerContext, origin: 'document' | 'device') {
    if (origin !== 'document' || isDeviceLinkInvoke() || ctx.caller !== 'local' || !ctx.registerReplyCheck)
      throwIpcError('PERMISSION_DENIED', 'Native outbox document required');
    const generation = authority.profileHoldGeneration();
    const document = ports.captureDocument(ctx, () => authority.readOwnerStamp(), { assertCurrent: checkLease });
    if (!document || document.registration !== registration)
      throwIpcError('PERMISSION_DENIED', 'Original outbox document required');
    const read = () => { document.assertCurrent(); delivery(); };
    const write = () => {
      read();
      authority.assertWritable();
      lease.assertCurrent();
      if (generation !== authority.profileHoldGeneration()) unavailable();
      if (!constants.O_NOFOLLOW) throwIpcError('UNSUPPORTED_CAPABILITY', 'No-follow outbox open unavailable');
    };
    ctx.registerReplyCheck(() => {
      try { read(); return true; } catch { return false; }
    });
    const scope = { origin, document: registration, read, write };
    return {
      list: () => store.list(scope),
      upsert(input: unknown) {
        const record = input && typeof input === 'object' ? { ...input, localSeq: 0 } : input;
        return store.upsert(scope, record);
      },
      remove(input: Removal) {
        if (!input || (input.kind !== undefined && input.kind !== 'message' && input.kind !== 'creation'))
          throwIpcError('INVALID_PARAMS', 'Invalid outbox removal');
        const { sessionId, clientId, kind } = input;
        return store.remove(scope, { sessionId, clientId, kind });
      },
      removeSession: (sessionId: string) => store.removeSession(scope, sessionId),
    };
  }
  return { capture };
}
