import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import Database from 'better-sqlite3';
import type { assemblePluginInteractions } from '../../assembly/plugin-interactions-stage5.js';
import type { DomainAdmissionLease } from '../../assembly/domain-admission.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { withGhostInstallLock } from '../../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import { assertLibraryFileVersion, assertLibraryMetaOwner, validateLibraryCandidateLocation, type LibraryBindingRecord, type LibraryBindingStore } from '../../../../desktop/src/main/cindy-brain/libraryBinding.js';
import type { GhostLibrarySlot } from '../../../../desktop/src/main/cindy-brain/librarySlot.js';
import { relocateOrAdoptLibraryMeta } from '../../../../desktop/src/main/cindy-brain/libraryLegacyReattach.js';
import { migrateGhostLibrary } from '../../../../desktop/src/main/cindy-brain/libraryMigrate.js';
import { trashGhostLibrary } from '../../../../desktop/src/main/cindy-brain/libraryTrash.js';
import { DEFAULT_LIBRARY_LIMITS, readLibraryOverviewCold, statfsFreeBytes } from '../../../../desktop/src/main/cindy-brain/libraryVault.js';
import type { LibraryGrantWriter } from '../../../../desktop/src/main/cindy-brain/pluginLibraryCommandsCore.js';
import { createPluginInstanceRegistryStore, pluginInstanceRegistryPath } from '../../../../desktop/src/main/cindy-brain/pluginInstanceRegistry.js';
import type { createHostPluginRuntime } from '../runtime.js';
import { installedGhostStoragePart, isGhostInstanceId, isPluginInstanceKey } from '../../../../desktop/src/shared/pluginIdentity.js';
import { isValidGhostId, type GhostLibraryOverview } from '../../../../desktop/src/shared/ghost.js';
import { readPhysicalDirectoryId } from '../../../../desktop/src/main/cindy-brain/libraryGrantRevocationCore.js';
import {
  pruneUncommittedLibraryGrantRevocation,
  recordPendingLibraryGrantRevocation,
} from '../../agent/wave4/plugin43/libraryGrantRevocationCore.js';
import {
  attachLegacy, inspectLibrary, legacyOffer, LegacyLibraryMetadataError, libraryPaths, physicalId, pinDirectory, requireLibrary,
  type LegacyOffer, type OriginalLibraryTarget,
} from './libraryRecovery.js';

type LibrarySource = NonNullable<Parameters<typeof assemblePluginInteractions>[0]['library']>;
type Command = Parameters<LibrarySource>[1];
type Guard = () => void;
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?: Guard };
type Runtime = { library: GhostLibrarySlot; archiveServices: { bindingStore: LibraryBindingStore } };
type View = Awaited<ReturnType<typeof inspectLibrary>>;

export type LibraryRefreshWriter = (
  root: string | null,
  check: Guard,
  previous?: string | null,
  revocationId?: string,
) => ReturnType<LibraryGrantWriter>;

export interface LibraryOperationPorts {
  profileDir: string;
  owner(): { id: string; scope: string } | null;
  runtime(): Runtime | null;
  lease(): Lease | null;
  target(instanceId: string): OriginalLibraryTarget | null;
  bareOffer(target: OriginalLibraryTarget): 'available' | 'unavailable' | 'in-use';
  exclusive<T>(run: () => Promise<T>): Promise<T>;
  beginMutation(): () => void;
  capture(caller: object, command: Command, instanceId: string): {
    signal: AbortSignal;
    assertCurrent(): void;
    assertDestination?(candidate: string): void;
    extraManagedRoots?: readonly string[];
    confirm?(selection: { root: string; legacy?: LegacyOffer }): Promise<boolean>;
    withStoppedPlugin?<T>(check: Guard, operation: () => Promise<T>): Promise<T>;
    grant: LibraryRefreshWriter;
  } | null;
  warn(error: unknown): void;
}

async function overview(slot: GhostLibrarySlot, target: OriginalLibraryTarget, root: string | null,
  customCandidate: string | null, legacy: LegacyOffer | 'in-use' | null, reason: string | null,
): Promise<GhostLibraryOverview> {
  const softLimitBytes = DEFAULT_LIBRARY_LIMITS.softLimitBytes;
  let state: Pick<GhostLibraryOverview, 'state' | 'reason' | 'fileCount' | 'usedBytes' | 'orphaned'> = {
    state: 'unavailable', reason, fileCount: 0, usedBytes: 0, orphaned: false,
  };
  if (root) {
    const live = await slot.readOverviewSnapshot(target.id, root);
    if (!live) state = await readLibraryOverviewCold(root, target.id);
    else if (live.meta?.ghostId === target.id) state = {
      state: live.state, reason: live.reason ?? (live.usage?.dirty ? 'usage-checkpoint-dirty' : null),
      fileCount: live.usage?.fileCount ?? 0, usedBytes: live.usage?.usedBytes ?? 0, orphaned: live.meta.orphaned !== undefined,
    };
    else state.reason = 'corrupt';
  }
  return {
    ...state, supported: target.supported, location: customCandidate ? 'custom' : 'default', customCandidate,
    legacyLibraryInUse: legacy === 'in-use',
    legacyLibrary: legacy && legacy !== 'in-use'
      ? { provenance: legacy.provenance, usedBytes: legacy.usedBytes, fileCount: legacy.fileCount } : null,
    softLimitBytes, softLimitExceeded: state.usedBytes > softLimitBytes,
    diskFreeBytes: root ? await statfsFreeBytes(root).catch(() => null) : null,
  };
}

function sameSnapshot(a: View, b: View) {
  requireLibrary(a.bindingStamp === b.bindingStamp && a.reattachStamp === b.reattachStamp && equal(a.data, b.data));
}

function directoryChain(dir: string) {
  let parent = path.resolve(dir);
  while (parent !== path.dirname(parent) && !physicalId(parent)) parent = path.dirname(parent);
  const original = pinDirectory(parent);
  const missing = path.relative(parent, dir).split(path.sep).filter(Boolean);
  const created = new Map<string, Guard>();
  return () => {
    original();
    let name = parent;
    for (const part of missing) {
      name = path.join(name, part);
      const verify = created.get(name);
      if (verify) verify();
      else if (physicalId(name)) created.set(name, pinDirectory(name));
    }
  };
}

export function createLibraryOperations(ports: LibraryOperationPorts): LibrarySource {
  return (caller, command, args) => {
    const [instance, candidate] = args;
    const relocate = command === 'ghosts:library-relocate';
    const revert = command === 'ghosts:library-revert-default';
    const read = command === 'ghosts:library-overview';
    const attach = command === 'ghosts:library-reattach-legacy';
    const remove = command === 'ghosts:library-delete';
    requireLibrary(isGhostInstanceId(instance) && args.length === (relocate ? 2 : 1));
    const captured = ports.owner(), runtime = ports.runtime(), lease = ports.lease();
    const target = ports.target(instance);
    const document = ports.capture(caller, command, instance);
    if (!runtime || !captured || !lease || !target || !document) return null;
    const owner = { ...captured };
    const original = { ...target }, { id, manifestId } = original;
    requireLibrary(owner.id && owner.scope && isPluginInstanceKey(id) && isValidGhostId(manifestId) && original.revision);
    const { library: slot, archiveServices: { bindingStore: store } } = runtime;
    const profile = fs.realpathSync.native(ports.profileDir);
    requireLibrary(profile === lease.profile);
    const paths = libraryPaths(profile, owner.id);
    const fixed = [pinDirectory(profile), directoryChain(path.dirname(paths.base)), directoryChain(paths.base),
      directoryChain(path.dirname(paths.defaultRoot(id)))];
    const parent = revert ? path.dirname(paths.defaultRoot(id)) : relocate && typeof candidate === 'string' ? candidate : null;
    if (relocate) {
      requireLibrary(parent && path.isAbsolute(parent) && document.assertDestination);
      document.assertDestination(parent);
      requireLibrary(physicalId(parent));
      fixed.push(pinDirectory(parent));
    }
    let checkResult: Guard | undefined;
    const delivery = () => {
      document.signal.throwIfAborted();
      store.assertLocation(paths.bindingFile, id, paths.defaultRoot(id));
      document.assertCurrent();
      requireLibrary(ports.runtime() === runtime && runtime.library === slot && runtime.archiveServices.bindingStore === store
        && ports.lease() === lease && equal(ports.owner(), owner) && equal(ports.target(instance), original)
        && fs.realpathSync.native(ports.profileDir) === profile);
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
      for (const verify of fixed) verify();
      checkResult?.();
    };
    const current = () => {
      delivery();
      lease.assertCurrent();
      if (relocate) document.assertDestination!(parent!);
    };
    current();
    let snapshot: View;
    let root: string | null;
    let previousGrantRoot: string | null = null;
    let drift: string | null = null;
    let offer: LegacyOffer | 'in-use' | null = null;
    let approved = true;
    let selected: Guard;
    let published = false;
    let pendingRevocationId: string | undefined;
    let staging: [string | null, string | null];
    const captureSelection = async () => {
      snapshot = await inspectLibrary(paths, store);
      current();
      const unresolved = snapshot.ids.length > 0;
      if (unresolved) {
        requireLibrary(read);
        root = null;
        drift = 'recovery-required';
        selected = current;
        return;
      }
      const bindings = snapshot.data.bindings;
      const record = Object.hasOwn(bindings, id) ? bindings[id] : null;
      const resolved = await store.resolveSnapshotRoot(id, record);
      current();
      root = resolved.root;
      if (command !== 'ghosts:library-unbind' || record !== null) {
        previousGrantRoot = resolved.root === null ? path.join(resolved.record.realPathAtGrant, id) : resolved.root;
      }
      if (resolved.root === null) drift = resolved.drift;
      const guards = root ? [pinDirectory(root), directoryChain(path.dirname(root))] : [];
      if (attach) {
        staging = [physicalId(paths.stagingRoot(manifestId)), physicalId(paths.stagingRoot(id))];
        guards.push(pinDirectory(paths.stagingRoot(manifestId)), pinDirectory(paths.stagingRoot(id)));
        fixed.push(directoryChain(path.dirname(paths.stagingRoot(id))), directoryChain(paths.trashRoot));
      }
      if ((read || attach) && id !== manifestId && original.supported) {
        const status = ports.bareOffer(original);
        offer = attach ? await legacyOffer(store, original, bindings, status)
          : await legacyOffer(store, original, bindings, status).catch(error => {
            if (!(error instanceof LegacyLibraryMetadataError)) throw error;
            ports.warn(error);
            return null;
          });
        if (offer && offer !== 'in-use') guards.push(pinDirectory(offer.root));
      }
      const verifySelection = () => { for (const guard of guards) guard(); };
      if (read || command === 'ghosts:library-unbind') checkResult = verifySelection;
      selected = () => {
        current();
        verifySelection();
      };
      selected();
      if (remove || attach) {
        requireLibrary(root && document.confirm);
        if (attach) requireLibrary(offer && offer !== 'in-use' && document.withStoppedPlugin);
        approved = await document.confirm({ root, ...(attach ? { legacy: { ...offer as LegacyOffer } } : {}) });
        selected();
      }
    };
    return {
      assertCurrent: current,
      grant: (next, verify) => document.grant(root === null && next === previousGrantRoot ? null : next, verify, previousGrantRoot, pendingRevocationId),
      assertDeliveryCurrent: delivery,
      async lock(run) {
        await captureSelection();
        const locked = async () => {
          selected();
          sameSnapshot(snapshot, await inspectLibrary(paths, store));
          selected();
          const result = await run();
          if (published || read) delivery();
          else selected();
          return result;
        };
        const exclusive = () => ports.exclusive(locked);
        const result = await withGhostInstallLock(id, () => attach ? withGhostInstallLock(manifestId, exclusive) : exclusive());
        delivery();
        return result;
      },
      async run(check, refresh) {
        check();
        selected();
        const record = Object.hasOwn(snapshot.data.bindings, id) ? snapshot.data.bindings[id] : null;
        if (read) {
          const result = await overview(slot, original, root, record?.root ?? null, offer, drift);
          sameSnapshot(snapshot, await inspectLibrary(paths, store));
          delivery();
          return result;
        }
        if (!approved) return { ok: false, cancelled: true };
        requireLibrary(root || command === 'ghosts:library-unbind');
        const ids = attach ? [manifestId, id] : [id];
        const checkSource = () => { check(); selected(); };
        let attachedRoot: string | undefined;
        const refreshPublished = async (destination: string | null) => {
          try { check(); await refresh(destination); } catch (error) { ports.warn(error); }
        };
        const recordPendingRevocation = async (targetRoot: string, beforeRecord: LibraryBindingRecord | null) => {
          pendingRevocationId = await recordPendingLibraryGrantRevocation({
            paths,
            ownerId: owner.id,
            ghostId: id,
            root: targetRoot,
            expectedBefore: {
              bindingGeneration: beforeRecord?.generation ?? null,
              bindingRealPath: beforeRecord?.realPathAtGrant ?? null,
              rootPhysicalId: readPhysicalDirectoryId(targetRoot),
            },
            check: checkSource,
            signal: document.signal,
          });
          checkSource();
        };
        const execute = async () => {
          checkSource();
          try {
            for (const key of ids) slot.setRelocating(key, true);
            for (const key of ids) await slot.closeForMaintenance(key, document.signal, checkSource);
            sameSnapshot(snapshot, await inspectLibrary(paths, store));
            checkSource();
            const unbind = (guard: Guard) => store.withWriteGuard(guard, () =>
              store.removeBinding(id, actual => requireLibrary(equal(actual, record))));
            let next: string | null;
            if (attach) {
              requireLibrary(offer && offer !== 'in-use' && ports.bareOffer(original) === 'available');
              requireLibrary(equal(offer, await legacyOffer(store, original, snapshot.data.bindings, 'available')));
              checkSource();
              const source = physicalId(offer.root);
              requireLibrary(source);
              await recordPendingRevocation(paths.defaultRoot(id), record);
              next = await attachLegacy(paths, store, owner.scope, offer, check, source, physicalId(paths.defaultRoot(id)),
                staging);
            } else if (remove) {
              const source = root!;
              await assertLibraryMetaOwner(source, id);
              checkSource();
              await recordPendingRevocation(source, record);
              const trash = directoryChain(paths.trashRoot);
              const deleted = await trashGhostLibrary(id, {
                resolveLibraryRoot: async () => source, trashRoot: () => paths.trashRoot,
                assertCurrent: () => { check(); trash(); }, assertSource: checkSource,
                removeBinding: () => unbind(check),
              });
              if (!deleted.ok) return { ok: false, message: deleted.message };
              next = null;
            } else if (parent) {
              if (relocate || record !== null) {
                await recordPendingRevocation(root!, record);
              }
              const moved = await relocateLibrary(paths, profile, store, id, root!, parent, revert, checkSource,
                unbind, record, verify => { checkResult = verify; }, document.extraManagedRoots);
              if (!moved.ok) return { ok: false, ...('message' in moved && moved.message ? { message: moved.message } : {}) };
              next = path.join(parent, id);
            } else {
              requireLibrary(command === 'ghosts:library-unbind');
              if (record !== null && previousGrantRoot) {
                await recordPendingRevocation(previousGrantRoot, record);
              }
              await unbind(checkSource);
              next = paths.defaultRoot(id);
            }
            published = true;
            const originalGuard = checkResult;
            const destination = pinDirectory(next ?? root!);
            checkResult = () => { originalGuard?.(); destination(); };
            if (attach) attachedRoot = next!;
            else await refreshPublished(next);
            return { ok: true };
          } finally {
            try {
              if (!published && pendingRevocationId) {
                await pruneUncommittedLibraryGrantRevocation({
                  paths,
                  ownerId: owner.id,
                  revocationId: pendingRevocationId,
                  check: checkSource,
                  signal: document.signal,
                });
              }
            } finally {
              for (const key of ids) slot.setRelocating(key, false);
            }
          }
        };
        checkSource();
        const end = ports.beginMutation();
        try {
          if (!attach) return await execute();
          const result = await document.withStoppedPlugin!(checkSource, execute);
          if (attachedRoot) await refreshPublished(attachedRoot);
          return result;
        } finally { end(); }
      },
    };
  };
}

async function relocateLibrary(paths: ReturnType<typeof libraryPaths>, profile: string, store: LibraryBindingStore,
  id: string, fromRoot: string, parent: string, revert: boolean, guard: Guard, unbind: (guard: Guard) => Promise<void>,
  previous: LibraryBindingRecord | null, capture: (check: Guard) => void, extraManagedRoots: readonly string[] = []) {
  guard();
  if (revert) await fs.promises.mkdir(parent, { recursive: true });
  guard();
  const parentCheck = pinDirectory(parent);
  const managedRoots = [...new Set([profile, ...extraManagedRoots])];
  let destCheck: Guard | undefined;
  const dest = path.join(parent, id);
  const check = () => {
    guard();
    parentCheck();
    if (destCheck) destCheck();
    else requireLibrary(!physicalId(dest));
  };
  requireLibrary(!physicalId(dest) && !path.resolve(dest).startsWith(path.resolve(fromRoot) + path.sep));
  const applyBinding = async () => {
    check();
    const migrated = physicalId(fromRoot) !== null;
    if (migrated) {
      requireLibrary(destCheck);
      check();
      await relocateOrAdoptLibraryMeta(dest, id, id, async () => { throw Error('Unexpected migration metadata'); }, Date.now(), check);
      check();
    }
    capture(pinDirectory(dest));
    if (revert) {
      await unbind(check);
      return { ok: true };
    }
    return store.withWriteGuard(check, () => store.setBinding(id, parent, statfsFreeBytes, {
      libraryReady: migrated, assertRecord: actual => requireLibrary(equal(actual, previous)),
    }));
  };
  if (!physicalId(fromRoot)) {
    if (!revert) {
      const validation = await validateLibraryCandidateLocation({
        candidate: parent, ghostId: id, getDiskFreeBytes: statfsFreeBytes,
        deps: {
          getFile: () => paths.bindingFile, getDefaultRoot: paths.defaultRoot, getManagedRoots: () => managedRoots,
          assertCurrent: check,
        },
      });
      if (!validation.ok) return { ok: false, message: validation.message };
    }
    return applyBinding();
  }
  await assertLibraryMetaOwner(fromRoot, id);
  check();
  return migrateGhostLibrary({
    ghostId: id, candidate: parent, fromRoot, allowInsideManagedRoot: revert, applyBinding,
    deps: {
      getFile: () => paths.bindingFile, getDefaultRoot: paths.defaultRoot, getManagedRoots: () => managedRoots,
      assertCurrent: check, getDiskFreeBytes: statfsFreeBytes,
      destinationCreated() {
        destCheck = pinDirectory(dest);
        check();
        requireLibrary(fs.readdirSync(dest).length === 0);
      },
      async copySqlite(from, to) {
        check();
        const db = new Database(from, { readonly: true, fileMustExist: true });
        const temporary = path.join(path.dirname(to), '.cindy-library-publish-' + randomUUID() + '.tmp');
        let created: fs.BigIntStats | undefined;
        const ours = () => {
          const stat = fs.lstatSync(temporary, { bigint: true, throwIfNoEntry: false });
          return created?.ino && stat?.isFile() && created.dev === stat.dev && created.ino === stat.ino;
        };
        try {
          check();
          const fd = fs.openSync(temporary, 'wx', 0o600);
          try { created = fs.fstatSync(fd, { bigint: true }); } finally { fs.closeSync(fd); }
          check();
          await db.backup(temporary);
          check();
          requireLibrary(ours());
          fs.linkSync(temporary, to);
        } finally {
          db.close();
          if (ours()) fs.unlinkSync(temporary);
        }
      },
      async checkSqliteHealthy(file) {
        const db = new Database(file, { readonly: true, fileMustExist: true });
        try { return db.pragma('quick_check', { simple: true }) === 'ok'; } finally { db.close(); }
      },
    },
  });
}

type Plugins = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type ReadOnlyPlugins = Runtime & Pick<Plugins, 'ownerId' | 'profileDir' | 'assertCurrent' | 'getGhostReadOnly'> & {
  dispatcher: object;
  manager: Pick<Plugins['manager'], 'isReadOnlyRosterTargetCurrent'>;
};

function readBareOffer(base: string, id: string, namespace: string | null) {
  const read = createPluginInstanceRegistryStore(pluginInstanceRegistryPath(path.join(base, 'ghost-install-state'))).read();
  if (read.kind !== 'ok' && read.kind !== 'missing') return 'unavailable';
  if (read.kind === 'ok') {
    const holders = Object.values(read.registry.instances).filter(row => row.instanceKey === id || row.contentRelId === id);
    if (holders.some(row => !row.active && row.namespace !== null && row.namespace !== namespace)) return 'unavailable';
    if (holders.some(row => row.active)) return 'in-use';
  }
  return fs.lstatSync(path.join(base, 'cindy-brain', id), { bigint: true, throwIfNoEntry: false }) ? 'in-use' : 'available';
}

type LibraryOverviewWarn = (message: string, fields: { diagnosticCode: string }) => void;
const libraryOverviewLog = createLogger('host-plugin-library');
const LEGACY_LIBRARY_WARNING_INTERVAL_MS = 60_000;
let lastLegacyLibraryWarningAt: number | undefined;

function warnLegacyLibraryMetadata(warn: LibraryOverviewWarn): void {
  const now = Date.now();
  if (lastLegacyLibraryWarningAt !== undefined && now >= lastLegacyLibraryWarningAt &&
      now - lastLegacyLibraryWarningAt < LEGACY_LIBRARY_WARNING_INTERVAL_MS) return;
  lastLegacyLibraryWarningAt = now;
  warn('plugin library overview suppressed legacy metadata', { diagnosticCode: 'LEGACY_LIBRARY_METADATA_INVALID' });
}

export function captureLibraryOverview(
  plugins: ReadOnlyPlugins,
  instance: unknown,
  assertOriginal: Guard,
  warn: LibraryOverviewWarn = libraryOverviewLog.warn,
) {
  assertOriginal();
  requireLibrary(isGhostInstanceId(instance) && isPluginInstanceKey(instance));
  const { library, manager, dispatcher, archiveServices: { bindingStore }, ownerId, profileDir } = plugins;
  const ghost = plugins.getGhostReadOnly(instance);
  requireLibrary(dispatcher && ghost?.approval.state === 'approved' && ghost.approval.revision
    && installedGhostStoragePart(ghost) === instance && isValidGhostId(ghost.manifest.id));
  const target = { id: instance, manifestId: ghost.manifest.id, revision: ghost.approval.revision,
    supported: ghost.manifest.library === true };
  const paths = libraryPaths(profileDir, ownerId);
  const pins = [pinDirectory(profileDir), directoryChain(paths.base), directoryChain(path.dirname(paths.defaultRoot(instance)))];
  const bareOffer = () => target.supported && instance !== target.manifestId
    ? readBareOffer(paths.base, target.manifestId, ghost.namespace ?? null) : 'unavailable';
  const occupancy = bareOffer();
  const current = () => {
    assertOriginal();
    plugins.assertCurrent();
    requireLibrary(plugins.library === library && plugins.manager === manager && plugins.dispatcher === dispatcher &&
      plugins.archiveServices.bindingStore === bindingStore && plugins.ownerId === ownerId && plugins.profileDir === profileDir);
    for (const pin of pins) pin();
    bindingStore.assertLocation(paths.bindingFile, instance, paths.defaultRoot(instance));
    requireLibrary(manager.isReadOnlyRosterTargetCurrent(ghost, true));
  };
  let completed: View | undefined;
  const check = () => {
    current();
    const live = plugins.getGhostReadOnly(instance);
    requireLibrary(live?.approval.state === 'approved' && live.approval.revision === target.revision &&
      live.manifest.id === target.manifestId && live.namespace === ghost.namespace && installedGhostStoragePart(live) === instance &&
      bareOffer() === occupancy);
    if (completed) {
      const verify = (file: string, stamp?: string) => {
        if (stamp) assertLibraryFileVersion(file, stamp);
        else requireLibrary(!fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }));
      };
      verify(paths.bindingFile, completed.bindingStamp);
      verify(paths.reattachFile, completed.reattachStamp);
    }
  };
  current();
  return {
    check,
    read: () => withGhostInstallLock(instance, async () => {
      current();
      const snapshot = await inspectLibrary(paths, bindingStore);
      current();
      const bindings = snapshot.data.bindings;
      const record = Object.hasOwn(bindings, instance) ? bindings[instance] : null;
      const resolved = snapshot.ids.length ? { root: null, drift: 'recovery-required' }
        : await bindingStore.resolveSnapshotRoot(instance, record);
      current();
      if (resolved.root) pins.push(pinDirectory(resolved.root));
      const offer = snapshot.ids.length ? null : await legacyOffer(bindingStore, target, bindings, occupancy).catch(error => {
        if (!(error instanceof LegacyLibraryMetadataError)) throw error;
        warnLegacyLibraryMetadata(warn);
        return null;
      });
      if (offer && offer !== 'in-use') pins.push(pinDirectory(offer.root));
      current();
      const result = await overview(library, target, resolved.root, record?.root ?? null, offer,
        resolved.root === null ? resolved.drift : null);
      sameSnapshot(snapshot, await inspectLibrary(paths, bindingStore));
      completed = snapshot;
      check();
      return result;
    }),
  };
}
