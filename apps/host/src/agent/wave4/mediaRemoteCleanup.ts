import { assertNoPendingMediaRecovery, captureStoredMediaReferences } from './mediaStoredReferencesCore.js';
import { captureSingleMediaLedger, withMediaCleanupHandoff, type CleanupParticipants } from './mediaCleanupHandoffCore.js';
import { lstatSync, realpathSync } from 'node:fs';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createBlobStore } from '../../../../desktop/src/main/cindy-media/blobStore.js';
import * as records from '../../../../desktop/src/main/cindy-media/ledger.js';
import * as legacyDeadDirs from '../../../../desktop/src/main/cindy-media/legacyDeadDirs.js';
import { assertSameMediaDirectory } from '../../../../desktop/src/main/cindy-media/mediaDirectory.js';
import { createMediaPublicationLock } from '../../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import { createStorageMaintenance, removeMediaCandidates, scanCache, scanZeroRef } from '../../../../desktop/src/main/cindy-media/storageMaintenanceCore.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { withMaintenanceAnchor } from '../../../../desktop/src/main/utils/maintenanceDirectory.js';
import { pinDirectory } from '../../../../desktop/src/main/utils/pinnedDirectory.js';
import type { createHostConfirmations } from '../../host-confirmations.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';

type Check = () => void;
type Maintenance = Parameters<typeof createStorageMaintenance>[0];
type Params = Parameters<ReturnType<typeof createStorageMaintenance>['cleanup']>[0];
type Snapshot = { complete: boolean; assertCurrent: Check } &
  ({ hashes: ReadonlySet<string> } | { urls: readonly string[] });

interface Ports {
  participants: CleanupParticipants;
  authority: HostTaskWriteAdmissionDeps;
  admission(): (AdmissionLease & { assertDeliveryCurrent: Check }) | null;
  captureDocument: ReturnType<typeof createHostConfirmations>['captureDocument'];
  captureProtection(profile: string, owner: HostIpcOwnerStamp): Snapshot | Promise<Snapshot>;
  base: Required<Pick<Maintenance, 'protection' | 'log' | 'beginRemoteMediaCacheCleanup' |
    'clearRemoteMediaMemory' | 'captureRemoteMediaOwner'>>;
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original media cleanup scope unavailable');
}

export function createMediaRemoteCleanup(ports: Ports) {
  const profile = realpathSync.native(getUserDataDir());
  const root = lstatSync(profile, { bigint: true });
  const store = createBlobStore({ pinnedMaintenance: true, getUserDataDir: () => profile });

  return async (params: Params, ctx: HostIpcHandlerContext) => {
    if (!params || typeof params !== 'object' || Array.isArray(params) ||
        (params.scope !== undefined && params.scope !== 'remote-media') ||
        [params.zeroRefHashes, params.evictCacheHashes, params.draftUrls, params.deadDirNames].some(list =>
          list !== undefined && (!Array.isArray(list) || list.some(value => typeof value !== 'string'))) ||
        (params.cleanTmpFiles !== undefined && typeof params.cleanTmpFiles !== 'boolean')) {
      throwIpcError('INVALID_PARAMS', 'Invalid media cleanup');
    }
    const { authority, base } = ports;
    const owner = { ...ctx.owner };
    const lease = ports.admission();
    const db = getCurrentDbClientSnapshot();
    if (!lease || lease.profile !== profile || !db || db.userId !== owner.dataOwnerId || !ctx.registerReplyCheck) changed();
    const document = ports.captureDocument(ctx, () => authority.isOwnerBoundaryPending() ? null : authority.readOwnerStamp(),
      { assertCurrent: () => lease.assertDeliveryCurrent() });
    if (!document) changed();
    const database = db.client.drizzle;
    const admit = captureHostTaskWriteAdmission(authority, { owner, signal: ctx.signal });
    const currentOwner = () => {
      assertHostTaskOwner(authority, owner);
      lease.assertDeliveryCurrent();
      if (ports.admission() !== lease || getCurrentDbClientSnapshot() !== db || db.client.drizzle !== database ||
          realpathSync.native(getUserDataDir()) !== profile) changed();
      assertSameMediaDirectory(root, lstatSync(profile, { bigint: true }));
    };
    const deliver = () => { document.assertCurrent(); currentOwner(); };
    const authorized = () => { deliver(); admit(); lease.assertCurrent(); };
    ctx.registerReplyCheck(() => { try { deliver(); return true; } catch { return false; } });
    authorized();
    const dbFile = db.client.withMemberDatabase?.(handle => handle.name);
    if (!dbFile || !owner.dataOwnerId) changed();
    const ownerId = owner.dataOwnerId;
    const ledger = captureSingleMediaLedger(ports.participants, profile, owner, dbFile);
    const pin = pinDirectory(profile, profile, { allowChildChanges: true });
    try {
      assertSameMediaDirectory(root, pin.stat);
      const lock = createMediaPublicationLock(() => pin.path);
      const perform = (assertDrained: Check, confirm: () => Promise<void>) => withMaintenanceAnchor(pin.path, profile, () => lock.withRootLock(async () => {
        const check = () => { assertDrained(); ledger(); };
        check();
        const remote = params.scope === 'remote-media';
        const cacheOwner = remote ? base.captureRemoteMediaOwner() : currentOwner;
        const cacheCurrent = () => { currentOwner(); cacheOwner(); };
        let incomplete = false;
        let verify: Check = changed;
        const protection: Maintenance['protection'] = async urls => {
          if (remote) {
            check();
            cacheCurrent();
            base.clearRemoteMediaMemory();
          }
          try {
            check();
            const saved = await base.protection(urls);
            check();
            const snapshot = await ports.captureProtection(profile, owner);
            check();
            assertNoPendingMediaRecovery(profile, ownerId);
            const stored = captureStoredMediaReferences(db.client);
            await confirm();
            check();
            const complete = saved.complete === true && snapshot.complete === true &&
              typeof saved.assertCurrent === 'function' && typeof snapshot.assertCurrent === 'function';
            const live = new Set([...saved.live, ...stored.hashes]);
            if ('hashes' in snapshot) {
              for (const hash of snapshot.hashes) {
                if (!/^[0-9a-f]{64}$/.test(hash)) changed();
                live.add(hash);
              }
            } else {
              for (const url of snapshot.urls) {
                const blob = store.parseBlobUrl(url);
                if (!blob) changed();
                live.add(blob.hash);
              }
            }
            verify = () => {
              if (incomplete || !complete) changed();
              try {
                check();
                if (remote) cacheOwner();
                snapshot.assertCurrent();
                saved.assertCurrent?.();
                assertNoPendingMediaRecovery(profile, ownerId);
                stored.assertCurrent();
                check();
              } catch (error) { incomplete = true; throw error; }
            };
            if (complete) verify();
            return { live, complete, assertCurrent() {
              if (!remote) return verify();
              if (!complete) return check();
              try { verify(); } catch { check(); }
            } };
          } catch {
            check();
            incomplete = true;
            return { live: new Set<string>(), complete: false };
          }
        };
        const remove = (hashes: string[], live: Set<string>, mode: { cutoff: number } | { integration?: string }) =>
          removeMediaCandidates({
            database: db.client.drizzleWithPreSend?.(() => verify()) ?? database, records,
            async withUnprotected(items, consume) {
              let skipped = 0;
              for (const hash of items) {
                if (incomplete || live.has(hash)) { skipped++; continue; }
                await consume(hash);
              }
              return skipped;
            },
            deleteFile: (hash, ext, guard) => store.deleteBlobFile(hash, ext, 'blobs', guard),
          }, hashes, live, mode, () => verify());
        let finishBeforeRemoval: Check = changed;
        const maintenance = createStorageMaintenance({
          protection, database: () => database, blobStore: store, legacyDeadDirs,
          legacyRoot: () => legacyDeadDirs.legacyMediaRoot(profile), log: base.log,
          captureRemoteMediaOwner: () => cacheCurrent,
          beginRemoteMediaCacheCleanup() {
            cacheCurrent();
            check();
            const finish = base.beginRemoteMediaCacheCleanup();
            if (typeof finish !== 'function') changed();
            let settled = false;
            finishBeforeRemoval = () => {
              if (settled) return;
              settled = true;
              try { finish(); }
              finally { cacheCurrent(); base.clearRemoteMediaMemory()?.(); }
            };
            return Object.assign(finishBeforeRemoval, {
              drain: finish.drain?.bind(finish),
              assertDrained: finish.assertDrained
                ? () => { if (!settled) finish.assertDrained!(); }
                : undefined,
            });
          },
          recycler: {
            scanCache, scanZeroRef, TMP_FILE_MAX_AGE_MS: 86400000,
            deleteZeroRefBlobs: p => remove(p.hashes, p.live, { cutoff: Date.now() - 72 * 3600000 }),
            evictCacheBlobs: p => {
              if (remote) {
                finishBeforeRemoval();
                check();
              }
              return remove(p.hashes, p.live, { integration: p.integration });
            },
          },
        });
        const receipt = await maintenance.cleanup(params);
        if (incomplete) {
          if (receipt.protectionComplete && !remote && params.cleanTmpFiles)
            receipt.tmpFilesSkipped = (await store.listStaleTmpFiles(86400000)).length;
          receipt.protectionComplete = false;
        }
        return receipt;
      }));
      const result = await withMediaCleanupHandoff(ports.participants, document, ctx, authorized, perform);
      deliver();
      return result;
    } finally { pin.close(); }
  };
}
