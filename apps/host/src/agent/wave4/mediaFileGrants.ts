import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { createChatAttachmentStageHandler } from '../../../../desktop/src/main/chatAttachmentStage.js';
import { createBlobStore } from '../../../../desktop/src/main/cindy-media/blobStore.js';
import { createChatAttachments } from '../../../../desktop/src/main/cindy-media/chatAttachmentsCore.js';
import type { LedgerDb } from '../../../../desktop/src/main/cindy-media/ledger.js';
import { assertSameMediaDirectory } from '../../../../desktop/src/main/cindy-media/mediaDirectory.js';
import { chatAttachmentOwnerCacheRoot } from '../../../../desktop/src/main/cindy-media/profileCachePaths.js';
import { stagePinnedAttachment } from '../../../../desktop/src/main/cindy-media/stagedAttachmentCore.js';
import { REMOTE_IMAGE_MAX_BYTES } from '../../../../desktop/src/main/lightboxMediaActions.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { pinDirectory } from '../../../../desktop/src/main/utils/pinnedDirectory.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import type { createHostConfirmations } from '../../host-confirmations.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';

import { verifyImageBytes } from './mediaBufferIngress.js';

type Transfer = { name: string; digest: string; mimeType: string };
type Purpose = 'attachment-stage' | 'image-from-path';
type Check = () => void;
interface Ports {
  authority: HostTaskWriteAdmissionDeps;
  admission(): (AdmissionLease & { assertDeliveryCurrent(): void }) | null;
  captureDocument: ReturnType<typeof createHostConfirmations>['captureDocument'];
  published?(file: string, stat: fs.BigIntStats): void;
  takeSelection(registration: DocumentRegistration, purpose: Purpose): { file: string; signal: AbortSignal; transfer?: Transfer } | null;
}
function deny(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original media grant unavailable');
}
function same(a: fs.BigIntStats, b: fs.BigIntStats) {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

function sourceSnapshot(file: string, purpose: Purpose, transfer?: Transfer) {
  if (!path.isAbsolute(file) || path.resolve(file) !== file) deny();
  const limit = purpose === 'image-from-path' ? REMOTE_IMAGE_MAX_BYTES : 100 * 1024 * 1024;
  const parent = () => pinDirectory(path.parse(file).root, path.dirname(file));
  const leaf = (directory: string) => path.join(directory, path.basename(file));
  const pin = parent();
  const directory = pin.stat;
  let original: fs.BigIntStats;
  try {
    original = fs.lstatSync(leaf(pin.path), { bigint: true });
    if (!original.isFile() || original.isSymbolicLink() || !original.ino || original.nlink !== 1n ||
        original.size > BigInt(limit)) deny();
  } finally { pin.close(); }
  function verify(stat: fs.BigIntStats) {
    if (!stat.isFile() || stat.nlink !== 1n || !same(stat, original) ||
        stat.size !== original.size || stat.ctimeNs !== original.ctimeNs) deny();
    return stat;
  }
  function current() {
    const live = parent();
    try {
      assertSameMediaDirectory(directory, live.stat);
      return verify(fs.lstatSync(leaf(live.path), { bigint: true }));
    } finally { live.close(); }
  }
  async function open(check: Check) {
    check();
    const anchor = parent();
    try {
      assertSameMediaDirectory(directory, anchor.stat);
      const handle = await fs.promises.open(leaf(anchor.path),
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
      const verifyHandle = async () => {
        const result = verify(await handle.stat({ bigint: true }));
        check();
        return result;
      };
      try { await verifyHandle(); } catch (error) { await handle.close(); throw error; }
      async function read(target?: FileHandle) {
        const length = Number(original.size);
        const buffer = Buffer.alloc(target ? Math.min(length, 256 * 1024) : length);
        const hash = transfer && createHash('sha256');
        let offset = 0;
        while (offset < length) {
          check();
          const { bytesRead } = await handle.read(buffer, target ? 0 : offset, Math.min(length - offset, 256 * 1024), offset);
          if (!bytesRead) deny();
          check();
          const start = target ? 0 : offset;
          hash?.update(buffer.subarray(start, start + bytesRead));
          if (target) await target.writeFile(buffer.subarray(0, bytesRead));
          offset += bytesRead;
        }
        if (BigInt(offset) !== (await verifyHandle()).size) deny();
        if (transfer && hash?.digest('hex') !== transfer.digest) deny();
        if (transfer && !target) verifyImageBytes(buffer, transfer.mimeType);
        return buffer;
      }
      return { stat: verifyHandle, read, async copyTo(target: FileHandle) { await read(target); }, close: () => handle.close() };
    } finally { anchor.close(); }
  }
  return { file, current, open, name: transfer?.name ?? path.basename(file) };
}

function guardedInsert(db: LedgerDb, check: Check, committed: Check, rollback: Check) {
  function wrap<T extends object>(target: T): T {
    return new Proxy(target, {
      get(object, key) {
        const method = Reflect.get(object, key, object);
        if (typeof method !== 'function') return method;
        if (key === 'run') return async () => {
          try {
            check();
            const result = await method.call(object);
            committed();
            return result;
          } catch (error) { rollback(); throw error; }
        };
        if (key === 'insert' || key === 'values' || key === 'onConflictDoUpdate')
          return (...args: unknown[]) => wrap(method.apply(object, args));
        return method;
      },
    });
  }
  return wrap(db);
}

export function createMediaFileGrants(ports: Ports) {
  const profile = fs.realpathSync.native(getUserDataDir());
  const root = fs.lstatSync(profile, { bigint: true });
  const store = createBlobStore({ pinnedMaintenance: true, getUserDataDir: () => profile });
  const grants = new Map<string, ReturnType<typeof grant>>();

  function request(ctx: HostIpcHandlerContext) {
    const lease = ports.admission();
    const snapshot = getCurrentDbClientSnapshot();
    if (!lease || lease.profile !== profile || !snapshot || snapshot.userId !== ctx.owner.dataOwnerId || !ctx.registerReplyCheck) deny();
    const scope = ports.captureDocument(ctx, () => ports.authority.isOwnerBoundaryPending() ? null : ports.authority.readOwnerStamp(),
      { assertCurrent: () => lease.assertDeliveryCurrent() });
    if (!scope) deny();
    const database = snapshot.client.drizzle;
    const deliver = () => {
      scope.assertCurrent();
      assertSameMediaDirectory(root, fs.lstatSync(profile, { bigint: true }));
      if (fs.realpathSync.native(getUserDataDir()) !== profile || ports.admission() !== lease ||
          getCurrentDbClientSnapshot() !== snapshot || snapshot.client.drizzle !== database) deny();
    };
    const admit = captureHostTaskWriteAdmission(ports.authority, ctx);
    const write = () => { deliver(); lease.assertCurrent(); admit(); };
    ctx.registerReplyCheck(() => { try { deliver(); return true; } catch { return false; } });
    write();
    return { registration: scope.registration, write, deliver, database, lease, snapshot };
  }

  function grant(ctx: HostIpcHandlerContext, purpose: Purpose, ticket: string) {
    const { registration, write, lease, snapshot, database } = request(ctx);
    const selected = ports.takeSelection(registration, purpose);
    if (!selected) deny();
    const signal = AbortSignal.any([selected.signal, registration.signal]);
    ctx.registerReplyCheck!(() => !signal.aborted);
    signal.throwIfAborted();
    const source = sourceSnapshot(selected.file, purpose, selected.transfer);
    write();
    const revoke = () => grants.delete(ticket);
    signal.addEventListener('abort', revoke, { once: true });
    return { registration, purpose, source, signal, lease, snapshot, database,
      hold: ports.authority.profileHoldGeneration(), detach: () => signal.removeEventListener('abort', revoke) };
  }

  async function consume(ticket: unknown, ctx: HostIpcHandlerContext, purpose: Purpose) {
    const { registration, write, deliver, lease, database, snapshot } = request(ctx);
    if (typeof ticket !== 'string') deny();
    const original = grants.get(ticket);
    if (!original || original.registration !== registration || original.purpose !== purpose ||
        original.lease !== lease || original.snapshot !== snapshot || original.database !== database) deny();
    grants.delete(ticket);
    original.detach();
    const { source, signal, hold } = original;
    ctx.registerReplyCheck!(() => !signal.aborted);
    const check = () => {
      signal.throwIfAborted();
      write();
      if (ports.authority.profileHoldGeneration() !== hold) deny();
      source.current();
    };
    check();
    if (purpose === 'attachment-stage') {
      const stage = createChatAttachmentStageHandler({
        capture: () => check, isPathAllowed: file => file === source.file,
        realpath: async () => fs.promises.realpath(source.file), stat: async () => source.current(),
        openSource: () => source.open(check),
        stageCopy: input => stagePinnedAttachment(profile, chatAttachmentOwnerCacheRoot(profile, snapshot.userId),
          path.basename(input.suggestedName), { ...input, published: ports.published }),
      });
      const result = await stage({ sourcePath: source.file, suggestedName: source.name });
      deliver();
      return result;
    }
    let committed = false;
    let rollback: Check = () => {};
    const assertStillValid = () => {
      if (committed) return deliver();
      try { check(); } catch (error) { rollback(); throw error; }
    };
    const image = createChatAttachments({ blobStore: {
      ...store,
      async writeBlob(input) {
        const blob = await store.writeBlob(input);
        if (!blob.deduplicated) {
          const file = store.resolveSafe(blob.url).absPath;
          const stat = fs.lstatSync(file, { bigint: true });
          rollback = () => {
            const pin = pinDirectory(profile, path.dirname(file));
            try {
              const dest = path.join(pin.path, path.basename(file));
              const live = fs.lstatSync(dest, { bigint: true });
              if (live.isFile() && same(stat, live) && stat.ctimeNs === live.ctimeNs) fs.unlinkSync(dest);
            } finally { pin.close(); }
          };
        }
        return blob;
      },
    } });
    const result = await image.ingestChatImageFromPath({
      sourcePath: source.file, originalName: source.name, assertStillValid,
      readAuthorized: async () => {
        const opened = await source.open(check);
        try { return await opened.read(); } finally { await opened.close(); }
      },
    }, guardedInsert(database, check, () => { committed = true; }, () => rollback()));
    deliver();
    return result;
  }

  return {
    issue(ctx: HostIpcHandlerContext, purpose: Purpose) {
      if (purpose !== 'attachment-stage' && purpose !== 'image-from-path') deny();
      const ticket = randomUUID();
      grants.set(ticket, grant(ctx, purpose, ticket));
      return ticket;
    },
    stageAttachment: (ticket: unknown, ctx: HostIpcHandlerContext) => consume(ticket, ctx, 'attachment-stage'),
    ingestImageFromPath: (ticket: unknown, ctx: HostIpcHandlerContext) => consume(ticket, ctx, 'image-from-path'),
  };
}
