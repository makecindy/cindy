import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { assertLibraryMetaOwner, relocateLibraryMetaOwner, type LibraryBindingStore,
  type LibraryBindingRecord } from '../../../../desktop/src/main/cindy-brain/libraryBinding.js';
import { beginLibraryRecovery, discoverLibraryRecovery } from '../../../../desktop/src/main/cindy-brain/libraryRecovery.js';
import { relocateOrAdoptLibraryMeta, startLegacyLibraryReattach, type GuardedReattachDeps } from '../../../../desktop/src/main/cindy-brain/libraryLegacyReattach.js';
import { relocateLibraryStagingOwner } from '../../../../desktop/src/main/cindy-brain/libraryStaging.js';
import { readLibraryUsageSnapshot } from '../../../../desktop/src/main/cindy-brain/libraryVault.js';
import { libraryGrantRevocationsPath } from '../../../../desktop/src/main/cindy-brain/libraryGrantRevocationCore.js';
import { libraryDirectoryStamp } from '../../../../desktop/src/main/cindy-brain/pluginLibraryCommandsCore.js';

type Guard = () => void;
type Recovery = Parameters<typeof beginLibraryRecovery>[0];

export function libraryPaths(profile: string, ownerId: string) {
  const base = ownerScopedPath(profile, ownerId);
  return {
    base, bindingFile: path.join(base, 'libraries-binding.json'),
    reattachFile: path.join(base, 'library-reattach.json'),
    revocationsFile: libraryGrantRevocationsPath(base),
    defaultRoot: (id: string) => path.join(base, 'libraries', id),
    stagingRoot: (id: string) => path.join(base, 'library-staging', id),
    trashRoot: path.join(base, 'libraries-trash'),
  };
}

export type LibraryPaths = ReturnType<typeof libraryPaths>;

export function requireLibrary(condition: unknown): asserts condition {
  if (!condition) throw new Error('[PRECONDITION_FAILED] Original library selection unavailable');
}

export function pinDirectory(dir: string) {
  const stamp = libraryDirectoryStamp(dir);
  return () => requireLibrary(libraryDirectoryStamp(dir) === stamp);
}

export function physicalId(dir: string) {
  const entry = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!entry) return null;
  requireLibrary(entry.isDirectory() && entry.ino !== 0n);
  return [entry.dev, entry.ino, entry.birthtimeNs].join('/');
}

export async function inspectLibrary(paths: LibraryPaths, store: LibraryBindingStore) {
  const view = await discoverLibraryRecovery(paths);
  requireLibrary(isDeepStrictEqual(view.data, await store.readSnapshot()));
  return view;
}

export async function resumeLibraryJournal(paths: LibraryPaths, store: LibraryBindingStore,
  ports: Omit<Recovery, keyof LibraryPaths>, check: Guard, signal: AbortSignal) {
  const original = pinDirectory(paths.base);
  const guard = () => { signal.throwIfAborted(); check(); original(); };
  guard();
  const view = await inspectLibrary(paths, store);
  guard();
  if (!view.ids.length) return null;
  const operation = beginLibraryRecovery({
    ...ports, ...paths,
    currentWriter: () => {
      try { guard(); return ports.currentWriter(); } catch { return null; }
    },
    captureOwnerScope: () => { guard(); return ports.captureOwnerScope(); },
  }, view);
  requireLibrary(operation);
  return operation.finish(signal);
}

export interface OriginalLibraryTarget {
  id: string;
  manifestId: string;
  supported: boolean;
  revision: string;
}

export interface LegacyOffer {
  fromId: string;
  toId: string;
  oldLocation: 'default' | 'custom';
  provenance: 'uninstalled' | 'unknown';
  root: string;
  fileCount: number;
  usedBytes: number;
}

export class LegacyLibraryMetadataError extends Error {
  constructor(cause: unknown) {
    super('Legacy library metadata cannot be verified', { cause });
  }
}

function isLegacyLibraryMetadataError(error: unknown): boolean {
  return error instanceof SyntaxError || (error instanceof Error && [
    'library meta is invalid', 'library meta is unavailable', 'library meta belongs to a different plugin',
  ].includes(error.message));
}

async function countFiles(dir: string) {
  const stack = [dir];
  let fileCount = 0, usedBytes = 0;
  while (stack.length && fileCount < 20_000) {
    const next = stack.pop()!;
    for (const entry of await fs.promises.readdir(next, { withFileTypes: true })) {
      const file = path.join(next, entry.name);
      if (entry.isDirectory()) stack.push(file);
      if (entry.isFile()) {
        usedBytes += Number((await fs.promises.lstat(file, { bigint: true })).size);
        fileCount++;
      }
    }
  }
  return { fileCount, usedBytes };
}

export async function legacyOffer(store: LibraryBindingStore, target: OriginalLibraryTarget,
  bindings: Record<string, LibraryBindingRecord>, status: 'available' | 'unavailable' | 'in-use',
): Promise<LegacyOffer | 'in-use' | null> {
  const { id: toId, manifestId: fromId } = target;
  if (!target.supported || toId === fromId || status === 'unavailable' || Object.hasOwn(bindings, toId)) return null;
  const source = await store.resolveSnapshotRoot(fromId, Object.hasOwn(bindings, fromId) ? bindings[fromId] : null);
  const root = source.root;
  if (!root || !physicalId(root)) return null;
  if (status === 'in-use') return status;
  const common = { fromId, toId, root, oldLocation: source.kind };
  if (!physicalId(path.join(root, '.cindy-library'))) {
    const counts = await countFiles(root);
    return counts.fileCount ? { ...common, ...counts, provenance: 'unknown' } : null;
  }
  try {
    await assertLibraryMetaOwner(root, fromId);
  } catch (error) {
    if (isLegacyLibraryMetadataError(error)) throw new LegacyLibraryMetadataError(error);
    throw error;
  }
  const usage = await readLibraryUsageSnapshot(root);
  return { ...common, fileCount: usage?.files ?? 0, usedBytes: usage?.bytes ?? 0, provenance: 'uninstalled' };
}

export async function attachLegacy(paths: LibraryPaths, store: LibraryBindingStore, ownerScope: string,
  offer: LegacyOffer, check: Guard, source: string, destination: string | null, staging: [string | null, string | null]) {
  const { fromId, toId, oldLocation, root } = offer;
  const target = path.join(path.dirname(root), toId);
  const current = paths.defaultRoot(toId);
  const anchors = [path.dirname(root), path.dirname(current), path.dirname(paths.stagingRoot(toId))].map(pinDirectory);
  const track = (from: string, to: string, previous: string | null, replaced: string | null) => {
    const a = physicalId(from), b = physicalId(to);
    requireLibrary((a === previous && (b === replaced || b === null)) || (a === null && b === previous));
  };
  const valid = () => {
    check();
    for (const verify of anchors) verify();
    track(root, target, source, oldLocation === 'default' ? destination : null);
    if (oldLocation === 'custom') requireLibrary([null, destination].includes(physicalId(current)));
    track(paths.stagingRoot(fromId), paths.stagingRoot(toId), ...staging);
  };
  valid();
  requireLibrary(physicalId(root) === source && physicalId(current) === destination);
  const deps: GuardedReattachDeps = {
    assertPublication: valid,
    journalFile: () => paths.reattachFile, defaultRoot: paths.defaultRoot,
    stagingRoot: paths.stagingRoot, trashRoot: () => paths.trashRoot, assertCurrent: valid,
    relocateCustomBinding: (a, b) => store.relocateBinding(a, b),
    assertCustomBindingRelocatable: (a, b) => store.assertCanRelocateBinding(a, b),
    async customRoot(id) {
      const record = (await store.readSnapshot()).bindings[id];
      if (!record) return null;
      const result = await store.resolveSnapshotRoot(id, record);
      valid();
      return result.root;
    },
    async relocateMeta(dir, a, b) {
      valid();
      requireLibrary(dir === target && physicalId(dir) === source);
      await relocateOrAdoptLibraryMeta(dir, a, b, async (folder, oldId, newId) => {
        await relocateLibraryMetaOwner(folder, oldId, newId, valid, { clearOrphaned: true });
      }, Date.now(), valid);
    },
    relocateStaging: (dir, a, b) => relocateLibraryStagingOwner(dir, a, b, ownerScope, valid),
  };
  await store.withWriteGuard(valid, () => startLegacyLibraryReattach({ fromId, toId, oldLocation, now: Date.now() }, deps));
  return target;
}
