import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../../desktop/src/main/appSessionState.js';
import {
  isLibrarySlotRevoked,
  isPendingLibraryGrantRevocationEffective,
  LIBRARY_GRANT_REVOCATIONS_VERSION,
  readLibraryBindingMapForRevocations,
  readLibraryGrantRevocationsFile,
  revokedLibrarySlots,
  sameExpectedPhysicalDirectoryId,
  type BindingRevocationSnapshot,
  type LibraryGrantRevocationsFileData,
  type PendingLibraryGrantRevocation,
  type PendingLibraryGrantRevocationBefore,
} from '../../../../../desktop/src/main/cindy-brain/libraryGrantRevocationCore.js';
import { syncDirectory } from '../../../../../desktop/src/main/cindy-brain/libraryBinding.js';
import { withGhostInstallLock } from '../../../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import { withCrossProcessLock } from '../../../../../desktop/src/main/device-link/crossProcessLock.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { invalidateSessionGetFlight } from '../../../../../desktop/src/main/localDb/ipc/sessionGetSingleFlight.js';
import { listVisibleActiveSessionDirectoryGrants } from '../../../../../desktop/src/main/maker-host/session-storage.js';
import { extraDirsForRuntime, libraryExtraDirSlot, libraryRootForRuntime } from '../../../../../desktop/src/main/maker-ipc/extraDirsValidator.js';
import { libraryExtraDirSyncTargets } from '../../../../../desktop/src/main/maker-ipc/libraryExtraDirSyncTargets.js';
import { withSendToSessionLock } from '../../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { stageExclusiveFileSync } from '../../../../../desktop/src/main/utils/atomicWriteFile.js';
import { getUserDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { libraryPaths, requireLibrary, type LibraryPaths } from '../../../plugins/presweep/libraryRecovery.js';

type Check = () => void;

const REVOCATION_LOCK_WAIT_MS = 5_000;

async function writeRevocationsAtomic(
  filePath: string,
  data: LibraryGrantRevocationsFileData,
  check: Check,
): Promise<void> {
  check();
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  check();
  const temporary = stageExclusiveFileSync(filePath, JSON.stringify(data, null, 2), 0o600);
  try {
    check();
    await fs.promises.rename(temporary, filePath);
    await syncDirectory(path.dirname(filePath));
  } finally {
    await fs.promises.rm(temporary, { force: true });
  }
}

async function removeRevocationsFileIfEmpty(filePath: string, check: Check): Promise<void> {
  check();
  try {
    await fs.promises.unlink(filePath);
    await syncDirectory(path.dirname(filePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function recordPendingLibraryGrantRevocation(input: {
  readonly paths: LibraryPaths;
  readonly ownerId: string;
  readonly ghostId: string;
  readonly root: string;
  readonly expectedBefore: PendingLibraryGrantRevocationBefore;
  readonly check: Check;
  readonly signal?: AbortSignal;
}): Promise<string> {
  const { paths, ownerId, ghostId, root, expectedBefore, check, signal } = input;
  check();
  await fs.promises.mkdir(paths.base, { recursive: true });
  check();
  return withCrossProcessLock(
    `${paths.revocationsFile}.lock`,
    { label: 'library-grant-revocations', waitMs: REVOCATION_LOCK_WAIT_MS, beforeAttempt: check },
    async status => {
      requireLibrary(status.held);
      check();
      const existing = await readLibraryGrantRevocationsFile(paths.base, ownerId);
      requireLibrary(existing.kind !== 'corrupt');
      const currentEntries = existing.kind === 'ok' ? [...existing.data.entries] : [];
      const duplicate = currentEntries.find(
        entry => entry.ghostId === ghostId
          && entry.ownerId === ownerId
          && entry.root === root
          && entry.expectedBefore.bindingGeneration === expectedBefore.bindingGeneration
          && entry.expectedBefore.bindingRealPath === expectedBefore.bindingRealPath
          && sameExpectedPhysicalDirectoryId(expectedBefore.rootPhysicalId, entry.expectedBefore.rootPhysicalId),
      );
      if (duplicate) return duplicate.id;
      const id = randomUUID();
      const entry: PendingLibraryGrantRevocation = {
        id,
        ghostId,
        ownerId,
        root,
        recordedAt: Date.now(),
        expectedBefore,
      };
      await writeRevocationsAtomic(
        paths.revocationsFile,
        { version: LIBRARY_GRANT_REVOCATIONS_VERSION, entries: [...currentEntries, entry] },
        check,
      );
      return id;
    },
    signal,
  );
}

export interface LoadedPendingLibraryGrantRevocations {
  readonly exists: boolean;
  readonly corrupt: boolean;
  readonly effective: readonly PendingLibraryGrantRevocation[];
  readonly uncommitted: readonly PendingLibraryGrantRevocation[];
}

export async function loadPendingLibraryGrantRevocations(input: {
  readonly paths: LibraryPaths;
  readonly ownerId: string;
  readonly ghostId?: string;
  readonly bindings?: Readonly<Record<string, BindingRevocationSnapshot | undefined>>;
}): Promise<LoadedPendingLibraryGrantRevocations> {
  const { paths, ownerId, ghostId } = input;
  const read = await readLibraryGrantRevocationsFile(paths.base, ownerId);
  if (read.kind === 'missing') {
    return { exists: false, corrupt: false, effective: [], uncommitted: [] };
  }
  if (read.kind === 'corrupt') {
    return { exists: true, corrupt: true, effective: [], uncommitted: [] };
  }
  const entries = ghostId
    ? read.data.entries.filter(entry => entry.ghostId === ghostId)
    : read.data.entries;
  if (entries.length === 0) {
    return { exists: true, corrupt: false, effective: [], uncommitted: [] };
  }
  const bindingMap = input.bindings !== undefined
    ? { ok: true as const, bindings: input.bindings }
    : await readLibraryBindingMapForRevocations(paths.base);
  const effective: PendingLibraryGrantRevocation[] = [];
  const uncommitted: PendingLibraryGrantRevocation[] = [];
  for (const entry of entries) {
    if (!bindingMap.ok || isPendingLibraryGrantRevocationEffective(entry, bindingMap.bindings)) {
      effective.push(entry);
    } else {
      uncommitted.push(entry);
    }
  }
  return { exists: true, corrupt: false, effective, uncommitted };
}

export async function completePendingLibraryGrantRevocations(input: {
  readonly paths: LibraryPaths;
  readonly ownerId: string;
  readonly removeIds: ReadonlySet<string>;
  readonly check: Check;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const { paths, ownerId, removeIds, check, signal } = input;
  if (removeIds.size === 0) return;
  check();
  await withCrossProcessLock(
    `${paths.revocationsFile}.lock`,
    { label: 'library-grant-revocations', waitMs: REVOCATION_LOCK_WAIT_MS, beforeAttempt: check },
    async status => {
      requireLibrary(status.held);
      check();
      const existing = await readLibraryGrantRevocationsFile(paths.base, ownerId);
      if (existing.kind === 'missing') return;
      requireLibrary(existing.kind === 'ok');
      const remaining = existing.data.entries.filter(entry => !removeIds.has(entry.id));
      if (remaining.length === existing.data.entries.length) return;
      if (remaining.length === 0) {
        await removeRevocationsFileIfEmpty(paths.revocationsFile, check);
        return;
      }
      await writeRevocationsAtomic(
        paths.revocationsFile,
        { version: LIBRARY_GRANT_REVOCATIONS_VERSION, entries: remaining },
        check,
      );
    },
    signal,
  );
}

export async function pruneUncommittedLibraryGrantRevocation(input: {
  readonly paths: LibraryPaths;
  readonly ownerId: string;
  readonly revocationId: string;
  readonly check: Check;
  readonly signal?: AbortSignal;
}): Promise<void> {
  try {
    input.check();
    await completePendingLibraryGrantRevocations({
      paths: input.paths,
      ownerId: input.ownerId,
      removeIds: new Set([input.revocationId]),
      check: input.check,
      signal: input.signal,
    });
  } catch {
  }
}

function decodeExtraDirs(raw: string): string[] {
  const dirs: unknown = JSON.parse(raw);
  requireLibrary(Array.isArray(dirs) && dirs.every(dir => typeof dir === 'string'));
  return dirs;
}

type SqlRunner = <T>(run: (handle: {
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { changes: number };
  };
  transaction<R>(fn: () => R): { immediate(): R };
}) => T) => T;

export function findSessionIdsHoldingLibrarySlots(sql: SqlRunner, slots: ReadonlySet<string>): string[] {
  if (slots.size === 0) return [];
  const rows = sql(handle =>
    handle.prepare("SELECT id, extra_dirs AS extra FROM sessions WHERE source != 'review' AND extra_dirs LIKE '%cindy-library:%'").all() as Array<{ id: string; extra: string }>,
  );
  const matched: string[] = [];
  for (const row of rows) {
    try {
      if (decodeExtraDirs(row.extra).some(dir => isLibrarySlotRevoked(dir, slots))) matched.push(row.id);
    } catch {
      matched.push(row.id);
    }
  }
  return matched;
}

export function hasDisallowedSessionHoldingSlot(
  sql: SqlRunner,
  slots: ReadonlySet<string>,
  allowedSessionId: string | null = null,
): boolean {
  const rows = sql(handle =>
    handle.prepare("SELECT id, extra_dirs AS extra FROM sessions WHERE source != 'review' AND extra_dirs LIKE '%cindy-library:%'").all() as Array<{ id: string; extra: string }>,
  );
  for (const row of rows) {
    if (allowedSessionId !== null && row.id === allowedSessionId) continue;
    try {
      if (decodeExtraDirs(row.extra).some(dir => isLibrarySlotRevoked(dir, slots))) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export interface DrainLiveSession {
  readonly id: string;
  readonly capabilities: { readonly extraDirs: { readonly supported: boolean } };
  setExtraDirs(dirs: string[], root: string | null, remote: undefined, options: { assertCurrent: Check }): Promise<void>;
}

export interface DrainPendingLibraryGrantRevocationsPorts {
  readonly profileDir: string;
  readonly ownerId: string;
  readonly ghostId?: string;
  readonly signal?: AbortSignal;
  assertWritable(): void;
  lockGhost?<T>(ghostId: string, run: () => Promise<T>): Promise<T>;
  session(id: string): DrainLiveSession | undefined;
  active(): readonly DrainLiveSession[];
  terminateIfCurrent(session: DrainLiveSession): Promise<unknown>;
  changed(sessionId: string): void;
  report(event: { id: string; sessionId: string | null; stage: string; ownerId: string }): void;
}

export interface DrainPendingLibraryGrantRevocationsResult {
  readonly drainedEntries: number;
  readonly remainingEntries: number;
}

export async function drainPendingLibraryGrantRevocations(
  ports: DrainPendingLibraryGrantRevocationsPorts,
): Promise<DrainPendingLibraryGrantRevocationsResult> {
  const realProfile = fs.realpathSync.native(ports.profileDir);
  const paths = libraryPaths(realProfile, ports.ownerId);
  if (!fs.lstatSync(paths.revocationsFile, { throwIfNoEntry: false })) {
    return { drainedEntries: 0, remainingEntries: 0 };
  }
  const db = getCurrentDbClientSnapshot();
  const owner = activeOwnerScopeKey();
  const stamp = getActiveDataOwnerPushStamp();
  requireLibrary(db && db.client.withMemberDatabase && owner && db.userId === ports.ownerId && stamp.dataOwnerId === ports.ownerId);
  const sql = db.client.withMemberDatabase.bind(db.client) as unknown as SqlRunner;
  const assertWritable = () => {
    ports.signal?.throwIfAborted();
    requireLibrary(
      matchesHostIpcOwnerStamp(stamp, getActiveDataOwnerPushStamp())
      && activeOwnerScopeKey() === owner
      && !isAppSessionBoundaryPending()
      && db === getCurrentDbClientSnapshot()
      && db.userId === ports.ownerId
      && fs.realpathSync.native(getUserDataDir()) === realProfile,
    );
    ports.assertWritable();
  };
  assertWritable();
  const initial = await loadPendingLibraryGrantRevocations({
    paths,
    ownerId: ports.ownerId,
    ghostId: ports.ghostId,
  });
  assertWritable();
  if (!initial.exists) return { drainedEntries: 0, remainingEntries: 0 };
  requireLibrary(!initial.corrupt);
  const ghostIds = [...new Set([...initial.effective, ...initial.uncommitted].map(entry => entry.ghostId))];
  let drainedEntries = 0;
  let remainingEntries = 0;
  const select = 'SELECT id, source, extra_dirs AS extra FROM sessions WHERE id=?';
  type Row = { id: string; source: string; extra: string };
  const read = (key: string) => sql(handle => handle.prepare(select).get(key) as Row | undefined);

  for (const ghostId of ghostIds) {
    const runForGhost = async () => {
      assertWritable();
      const loaded = await loadPendingLibraryGrantRevocations({
        paths,
        ownerId: ports.ownerId,
        ghostId,
      });
      assertWritable();
      if (!loaded.exists) return;
      requireLibrary(!loaded.corrupt);
      const effective = loaded.effective;
      const revokeSlots = revokedLibrarySlots(effective);
      let failed: Error | undefined;
      if (revokeSlots.size > 0) {
        const visible = await listVisibleActiveSessionDirectoryGrants();
        assertWritable();
        const targets = libraryExtraDirSyncTargets(visible, new Set(ports.active().map(s => s.id)), null);
        for (const extraId of findSessionIdsHoldingLibrarySlots(sql, revokeSlots)) {
          targets.add(extraId);
        }
        for (const key of targets) {
          let stage = 'lock';
          try {
            await withSendToSessionLock(key, async () => {
              assertWritable();
              const row = read(key);
              const session = ports.session(key);
              if (!row || row.source === 'review') return;
              stage = 'read';
              const before = decodeExtraDirs(row.extra);
              if (!before.some(dir => isLibrarySlotRevoked(dir, revokeSlots))) return;
              const after = before.filter(dir => !isLibrarySlotRevoked(dir, revokeSlots));
              const same = () => {
                assertWritable();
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
                stage = 'runtime';
                same();
                if (session) {
                  touched = true;
                  requireLibrary(session.capabilities.extraDirs.supported && session.id === key);
                  await session.setExtraDirs(extraDirsForRuntime(after), libraryRootForRuntime(after), undefined, { assertCurrent: same });
                }
                stage = 'persist';
                persist(after, same);
              } catch (error) {
                if (committed) throw error;
                try {
                  persist(after, same);
                } finally {
                  if (session) await ports.terminateIfCurrent(session);
                }
                throw error;
              }
            }, undefined, ports.signal);
          } catch (error) {
            failed = error instanceof Error ? error : new Error('Library revocation drain failed');
            ports.report({ id: ghostId, ownerId: ports.ownerId, stage, sessionId: key });
            try { assertWritable(); } catch { throw failed; }
          }
        }
      }
      if (failed) {
        remainingEntries += effective.length;
        throw failed;
      }
      assertWritable();
      const removeIds = new Set<string>(loaded.uncommitted.map(entry => entry.id));
      for (const entry of effective) {
        if (!hasDisallowedSessionHoldingSlot(sql, revokedLibrarySlots([entry]), null)) {
          removeIds.add(entry.id);
          drainedEntries += 1;
        } else {
          remainingEntries += 1;
        }
      }
      if (removeIds.size > 0) {
        await completePendingLibraryGrantRevocations({
          paths,
          ownerId: ports.ownerId,
          removeIds,
          check: assertWritable,
          signal: ports.signal,
        });
      }
    };
    const executeLocked = ports.lockGhost
      ? () => ports.lockGhost!(ghostId, runForGhost)
      : () => withGhostInstallLock(ghostId, runForGhost);
    await executeLocked();
  }
  return { drainedEntries, remainingEntries };
}
