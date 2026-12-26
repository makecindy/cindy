import { lstatSync, realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../../desktop/src/main/appSessionState.js';
import { assertLibraryFileVersion, assertLibraryMetaOwner, type LibraryBindingStore } from '../../../../../desktop/src/main/cindy-brain/libraryBinding.js';
import type { LibraryGrantResult } from '../../../../../desktop/src/main/cindy-brain/pluginLibraryCommandsCore.js';
import { isLibrarySlotRevoked, revokedLibrarySlots } from '../../../../../desktop/src/main/cindy-brain/libraryGrantRevocationCore.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { invalidateSessionGetFlight } from '../../../../../desktop/src/main/localDb/ipc/sessionGetSingleFlight.js';
import { listVisibleActiveSessionDirectoryGrants } from '../../../../../desktop/src/main/maker-host/session-storage.js';
import { excludeDirectoryGrantConflictsWithSlots, extraDirsForRuntime, libraryExtraDirSlot, libraryRootForRuntime, nextLibraryExtraDirs,
  validateSessionDirectoryGrants } from '../../../../../desktop/src/main/maker-ipc/extraDirsValidator.js';
import { libraryExtraDirSyncTargets } from '../../../../../desktop/src/main/maker-ipc/libraryExtraDirSyncTargets.js';
import { withSendToSessionLock } from '../../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { getUserDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { installedGhostStoragePart, isPluginInstanceKey } from '../../../../../desktop/src/shared/pluginIdentity.js';
import type { InstalledGhost } from '../../../../../desktop/src/shared/ghost.js';
import { DESKTOP_VISIBLE_SESSION_SOURCES, type SessionSource } from '../../../../../desktop/src/shared/sessionSource.js';
import type { DocumentRegistration } from '../../../assembly/request-document.js';
import { inspectLibrary, libraryPaths, physicalId, pinDirectory, requireLibrary } from '../../../plugins/presweep/libraryRecovery.js';
import type { LibraryRefreshWriter } from '../../../plugins/presweep/libraryOperations.js';
import type { SessionRequestPorts } from '../helpAskRuntime.js';
import {
  completePendingLibraryGrantRevocations,
  drainPendingLibraryGrantRevocations,
  findSessionIdsHoldingLibrarySlots,
  hasDisallowedSessionHoldingSlot,
  loadPendingLibraryGrantRevocations,
  type DrainPendingLibraryGrantRevocationsResult,
} from './libraryGrantRevocationCore.js';

type Check = () => void;
type Origin = { registration: DocumentRegistration; id: string; signal: AbortSignal; check: Check; refreshFrom?: string };
type Runtime = {
  profileDir: string; ownerId: string; assertCurrent(): void;
  archiveServices: { bindingStore: LibraryBindingStore };
  getGhostReadOnly(id: string): InstalledGhost | null;
};
type Live = {
  id: string; workDir?: string | null; agentDeviceId?: string | null;
  capabilities: { extraDirs: { supported: boolean } };
  setExtraDirs(dirs: string[], root: string | null, remote: undefined, options: { assertCurrent: Check }): Promise<void>;
};
type Focus = Readonly<{ registration: DocumentRegistration; sessionId: string; pluginId: string; revision: string }>;
type Row = { id: string; created: number; source: SessionSource; status: string; work: string | null;
  remote: string | null; device: string | null; extra: string; writable: string };
type Failure = { id: string; sessionId: string | null; stage: string; ownerId: string };
export interface LibraryGrantPorts extends SessionRequestPorts {
  plugins(): Runtime | null;
  focus(): Focus | null;
  session(id: string): Live | undefined;
  active(): readonly Live[];
  terminateIfCurrent(session: Live): Promise<unknown>;
  changed(sessionId: string): void;
  report(event: Failure): void;
}

function decode(raw: string): string[] {
  const dirs: unknown = JSON.parse(raw);
  requireLibrary(Array.isArray(dirs) && dirs.every(dir => typeof dir === 'string'));
  return dirs;
}

export function createLibraryGrantRuntime(ports: LibraryGrantPorts) {
  let queue = Promise.resolve();
  const recorded = new WeakSet<object>();
  function reconcile(original: Runtime, id: string, error: unknown) {
    if (error && typeof error === 'object' && recorded.has(error)) return;
    const stage = error === 'not-granted' || error === 'superseded' ? error : 'refresh';
    ports.report({ ownerId: original.ownerId, id, sessionId: null, stage });
  }

  function grant(origin: Origin): LibraryRefreshWriter {
    const { registration, id, signal, refreshFrom } = origin;
    const runtime = ports.plugins(), lease = ports.admission(), db = getCurrentDbClientSnapshot();
    const owner = activeOwnerScopeKey(), stamp = getActiveDataOwnerPushStamp();
    requireLibrary(runtime && db && db.client.withMemberDatabase && lease && owner && isPluginInstanceKey(id));
    const sql = db.client.withMemberDatabase.bind(db.client);
    const { bindingStore: store } = runtime.archiveServices;
    const paths = libraryPaths(lease.profile, runtime.ownerId);
    const generation = ports.holdGeneration(), focus = ports.focus();
    const deliver = () => {
      signal.throwIfAborted();
      registration.signal.throwIfAborted();
      requireLibrary(origin.registration === registration && registration.connection && registration.document &&
        matchesHostIpcOwnerStamp(stamp, registration.owner) && matchesHostIpcOwnerStamp(stamp, getActiveDataOwnerPushStamp()) &&
        runtime.ownerId === stamp.dataOwnerId && activeOwnerScopeKey() === owner && !isAppSessionBoundaryPending() &&
        db === getCurrentDbClientSnapshot() && db.userId === runtime.ownerId && lease === ports.admission() &&
        runtime === ports.plugins() && runtime.archiveServices.bindingStore === store &&
        runtime.profileDir === lease.profile && realpathSync.native(getUserDataDir()) === lease.profile);
      runtime.assertCurrent();
      if (lease.assertDeliveryCurrent) lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    const admit = () => {
      deliver();
      origin.check();
      lease.assertCurrent();
      requireLibrary(generation === ports.holdGeneration());
    };
    admit();
    const select =
      'SELECT id,created_at AS created,source,status,working_dir AS work,remote_host_id AS remote,agent_device_id AS device,extra_dirs AS extra,writable_dirs AS writable FROM sessions WHERE id=?';
    const read = (key: string) => sql(handle => handle.prepare(select).get(key) as Row | undefined);
    const original = focus && read(focus.sessionId);
    const live = focus && ports.session(focus.sessionId);
    let invoked = false;
    return (root, check, previous, currentRevocationId) => {
      requireLibrary(!invoked);
      invoked = true;
      const write = () => { admit(); check(); };
      const run = async (): Promise<LibraryGrantResult> => {
        let stage = 'admission', sessionId: string | null = null;
        const failure = (error: unknown) => {
          const reason = error instanceof Error ? error : new Error('Library grant failed');
          recorded.add(reason);
          ports.report({ id, ownerId: runtime.ownerId, stage, sessionId });
          return reason;
        };
        try {
          write();
          const expected = refreshFrom ?? previous;
          const pending = await loadPendingLibraryGrantRevocations({ paths, ownerId: runtime.ownerId, ghostId: id });
          write();
          requireLibrary(!pending.corrupt);
          const effectiveSlots = revokedLibrarySlots(pending.effective);
          const priorEffectiveSlots = revokedLibrarySlots(pending.effective.filter(entry => entry.id !== currentRevocationId));
          if (expected === null && effectiveSlots.size === 0) {
            if (pending.uncommitted.length > 0) {
              stage = 'revocation-clear';
              await completePendingLibraryGrantRevocations({
                paths,
                ownerId: runtime.ownerId,
                removeIds: new Set(pending.uncommitted.map(entry => entry.id)),
                check: write,
                signal,
              });
            }
            return 'not-granted';
          }
          const targeted = expected !== undefined;
          const revokeSlots = new Set<string>(effectiveSlots);
          if (expected !== undefined && expected !== null) for (const slot of revokedLibrarySlots([{ root: expected }])) revokeSlots.add(slot);
          stage = 'targets';
          const visible = await listVisibleActiveSessionDirectoryGrants();
          write();
          const targets = libraryExtraDirSyncTargets(visible, new Set(ports.active().map(s => s.id)), focus?.sessionId ?? null);
          if (effectiveSlots.size > 0) {
            for (const extraId of findSessionIdsHoldingLibrarySlots(sql as Parameters<typeof findSessionIdsHoldingLibrarySlots>[0], effectiveSlots)) {
              targets.add(extraId);
            }
          }
          if (focus) { targets.delete(focus.sessionId); targets.add(focus.sessionId); }
          let granted = false, failed: Error | undefined;
          let renewedSessionId: string | null = null;
          let renewedRoot: string | null = null;
          for (const key of targets) {
            sessionId = key;
            stage = 'lock';
            try {
              await withSendToSessionLock(key, async () => {
                write();
                const row = read(key), session = ports.session(key);
                if (!row || row.source === 'review') return;
                stage = 'read';
                const before = decode(row.extra);
                if (targeted && !before.some(dir => isLibrarySlotRevoked(dir, revokeSlots))) return;
                const user = !targeted ? nextLibraryExtraDirs(before, null) : before.filter(dir => !isLibrarySlotRevoked(dir, revokeSlots));
                const focused = focus && focus.sessionId === key && ports.focus() === focus;
                if (!targeted) {
                  if (!focused && ports.focus()?.sessionId === key && ports.focus() !== focus) return;
                  if (focused && focus.pluginId !== id) return;
                }
                const holdsPriorRevoked = before.some(dir => isLibrarySlotRevoked(dir, priorEffectiveSlots));
                const canRenew = !holdsPriorRevoked && (!targeted || (
                  expected !== null
                  && focus?.pluginId === id
                  && isDeepStrictEqual(row, original)
                  && libraryRootForRuntime(before) === expected
                ));
                const same = () => {
                  write();
                  requireLibrary(session === ports.session(key) && isDeepStrictEqual(row, read(key)));
                };
                let committed = false;
                const persist = (dirs: string[], guard: Check) => {
                  sql(handle => handle.transaction(() => {
                    guard();
                    requireLibrary(isDeepStrictEqual(row, handle.prepare(select).get(key)));
                    requireLibrary(handle.prepare('UPDATE sessions SET extra_dirs=? WHERE id=?')
                      .run(JSON.stringify(dirs), key).changes === 1);
                  }).immediate());
                  committed = true;
                  invalidateSessionGetFlight(key);
                  ports.changed(key);
                };
                let touched = false;
                try {
                  let next: string | null = null;
                  let verify: Check = same;
                  if (!failed && canRenew && focused && root && focus.registration === registration && original &&
                      original.created === row.created && live === session && row.status === 'active' &&
                      DESKTOP_VISIBLE_SESSION_SOURCES.includes(row.source) && row.remote === null && row.device === null && !session?.agentDeviceId) {
                    stage = 'binding';
                    const plugin = () => {
                      const ghost = runtime.getGhostReadOnly(id);
                      requireLibrary(ghost?.enabled && ghost.manifest.library && installedGhostStoragePart(ghost) === id &&
                        ghost.approval.state === 'approved' && ghost.approval.revision === focus.revision);
                    };
                    plugin();
                    store.assertLocation(paths.bindingFile, id, paths.defaultRoot(id));
                    const view = await inspectLibrary(paths, store);
                    requireLibrary(!view.ids.length);
                    const record = Object.hasOwn(view.data.bindings, id) ? view.data.bindings[id]! : null;
                    const resolved = await store.resolveSnapshotRoot(id, record);
                    if (resolved.root && physicalId(resolved.root) && realpathSync.native(root) === realpathSync.native(resolved.root)) {
                      const pin = pinDirectory(resolved.root);
                      const canonical = realpathSync.native(resolved.root);
                      requireLibrary(canonical === resolved.root);
                      await assertLibraryMetaOwner(resolved.root, id);
                      const slot = libraryExtraDirSlot(canonical);
                      const valid = await validateSessionDirectoryGrants('extraDirs', [slot], session?.workDir ?? row.work);
                      const allowed = await excludeDirectoryGrantConflictsWithSlots(valid.valid, decode(row.writable));
                      if (allowed.includes(slot)) {
                        next = canonical;
                        verify = () => {
                          same();
                          requireLibrary(ports.focus() === focus && !registration.signal.aborted);
                          plugin();
                          pin();
                          if (view.bindingStamp) assertLibraryFileVersion(paths.bindingFile, view.bindingStamp);
                          else requireLibrary(!lstatSync(paths.bindingFile, { throwIfNoEntry: false, bigint: true }));
                          requireLibrary(!lstatSync(paths.reattachFile, { throwIfNoEntry: false, bigint: true }));
                        };
                      }
                    }
                  }
                  const after = next ? nextLibraryExtraDirs(user, next) : user;
                  const changed = !isDeepStrictEqual(before, after);
                  if (!changed && !next) return;
                  stage = 'runtime';
                  verify();
                  if (session) {
                    touched = true;
                    requireLibrary(session.capabilities.extraDirs.supported && session.id === key);
                    await session.setExtraDirs(extraDirsForRuntime(after), libraryRootForRuntime(after), undefined, { assertCurrent: verify });
                  }
                  stage = 'persist';
                  if (changed) persist(after, verify);
                  else verify();
                  if (next) {
                    granted = true;
                    renewedSessionId = key;
                    renewedRoot = next;
                  }
                } catch (error) {
                  if (committed) throw error;
                  const stale = before.length !== user.length;
                  try {
                    if (stale) persist(user, same);
                  } finally {
                    if (session && (touched || stale)) await ports.terminateIfCurrent(session);
                  }
                  throw error;
                }
              }, undefined, signal);
            } catch (error) {
              failed = failure(error);
              try { deliver(); } catch { throw failed; }
              continue;
            }
            stage = 'delivery';
            deliver();
          }
          if (failed) throw failed;
          if (pending.effective.length > 0 || pending.uncommitted.length > 0) {
            stage = 'revocation-clear';
            sessionId = null;
            write();
            const removeIds = new Set<string>(pending.uncommitted.map(entry => entry.id));
            for (const entry of pending.effective) {
              const allowedSessionId = entry.id === currentRevocationId && granted && renewedRoot === entry.root
                ? renewedSessionId
                : null;
              if (!hasDisallowedSessionHoldingSlot(sql as Parameters<typeof hasDisallowedSessionHoldingSlot>[0], revokedLibrarySlots([entry]), allowedSessionId)) {
                removeIds.add(entry.id);
              }
            }
            await completePendingLibraryGrantRevocations({
              paths,
              ownerId: runtime.ownerId,
              removeIds,
              check: write,
              signal,
            });
          }
          deliver();
          return ports.focus() !== focus ? 'superseded' : granted ? 'granted' : 'not-granted';
        } catch (error) {
          if (error && typeof error === 'object' && recorded.has(error)) throw error;
          throw failure(error);
        }
      };
      const task = queue.then(run, run);
      queue = task.then(() => undefined, () => undefined);
      return task;
    };
  }
  function drainPendingRevocations(options?: {
    readonly ghostId?: string;
    readonly signal?: AbortSignal;
    readonly lockGhost?: <T>(ghostId: string, run: () => Promise<T>) => Promise<T>;
  }): Promise<DrainPendingLibraryGrantRevocationsResult> {
    const run = async (): Promise<DrainPendingLibraryGrantRevocationsResult> => {
      const runtime = ports.plugins(), lease = ports.admission();
      if (!runtime || !lease) return { drainedEntries: 0, remainingEntries: 0 };
      const generation = ports.holdGeneration();
      return drainPendingLibraryGrantRevocations({
        profileDir: lease.profile,
        ownerId: runtime.ownerId,
        ghostId: options?.ghostId,
        signal: options?.signal,
        lockGhost: options?.lockGhost,
        assertWritable() {
          requireLibrary(
            ports.plugins() === runtime
            && ports.admission() === lease
            && ports.holdGeneration() === generation,
          );
          runtime.assertCurrent();
          lease.assertCurrent();
        },
        session: key => ports.session(key),
        active: () => ports.active(),
        terminateIfCurrent: session => ports.terminateIfCurrent(session as Live),
        changed: key => ports.changed(key),
        report: event => ports.report(event),
      });
    };
    const task = queue.then(run, run);
    queue = task.then(() => undefined, () => undefined);
    return task;
  }
  return { grant, reconcile, drainPendingRevocations };
}
