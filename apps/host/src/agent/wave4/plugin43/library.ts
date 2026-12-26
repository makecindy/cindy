import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { getUserDataDir } from '../../../../../desktop/src/main/userDataPath.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { getHostDocumentLifetime } from '../../../ipc/document-lifetime.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, activeOwnerScopeKey } from '../../../../../desktop/src/main/appSessionState.js';
import { validateLibraryCandidateLocation, type LocationValidationFailure } from '../../../../../desktop/src/main/cindy-brain/libraryBinding.js';
import { statfsFreeBytes } from '../../../../../desktop/src/main/cindy-brain/libraryVault.js';
import { createPluginInstanceRegistryStore, pluginInstanceRegistryPath } from '../../../../../desktop/src/main/cindy-brain/pluginInstanceRegistry.js';
import { installedGhostStoragePart, isPluginInstanceKey } from '../../../../../desktop/src/shared/pluginIdentity.js';
import { isValidGhostId } from '../../../../../desktop/src/shared/ghost.js';
import { assemblePluginInteractions } from '../../../assembly/plugin-interactions-stage5.js';
import type { HostIpcHandlerContext } from '../../../ipc-bindings/index.js';
import { createLibraryOperations, type LibraryOperationPorts, type LibraryRefreshWriter } from '../../../plugins/presweep/libraryOperations.js';
import { libraryPaths, physicalId, pinDirectory, requireLibrary, type LegacyOffer } from '../../../plugins/presweep/libraryRecovery.js';
import type { createHostPluginRuntime } from '../../../plugins/runtime.js';
import type { SessionRequestPorts, SessionRequestScope } from '../helpAskRuntime.js';

type Plugins = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type Runtime = NonNullable<ReturnType<LibraryOperationPorts['runtime']>> & Pick<Plugins,
  'ownerId' | 'profileDir' | 'assertCurrent' | 'getGhostReadOnly' | 'builtinChanges' |
  'captureMutationOwner' | 'acquireMutationLease' | 'reconcileRoster'> & {
    manager: Pick<Plugins['manager'], 'isReadOnlyRosterTargetCurrent' | 'runExclusiveMutation'>;
  };
type Registration = SessionRequestScope['registration'];
type Check = () => void;
type Origin = { registration: Registration; id: string; signal: AbortSignal; check: Check; refreshFrom?: string };
type Selection = { root: string; legacy?: LegacyOffer };
export interface PluginLibraryPorts extends SessionRequestPorts {
  plugins(): Runtime | null;
  pick(origin: Origin, request?: HostIpcHandlerContext, ticket?: string): Promise<{
    registration: Registration;
    candidate: string;
    managedRoots?: readonly string[];
    assertCurrent: Check;
  } | null>;
  confirm(origin: Origin, selection: Selection, request: HostIpcHandlerContext): Promise<{ registration: Registration; accepted: boolean }>;
  grant(origin: Origin): LibraryRefreshWriter;
  reconcile(original: Runtime, id: string, error: unknown): void;
  formatValidationError?(failure: LocationValidationFailure, locale?: HostIpcHandlerContext['uiLocale']): string;
}

const commands = ['ghosts:library-delete', 'ghosts:library-reattach-legacy', 'ghosts:library-relocate',
  'ghosts:library-revert-default', 'ghosts:library-unbind'] as const;
type Command = typeof commands[number];

function bareOffer(base: string, id: string, namespace: string | null) {
  const file = pluginInstanceRegistryPath(path.join(base, 'ghost-install-state'));
  const read = createPluginInstanceRegistryStore(file).read();
  if (read.kind !== 'missing' && read.kind !== 'ok') return 'unavailable';
  if (read.kind === 'ok') {
    for (const row of Object.values(read.registry.instances)) {
      if (row.instanceKey !== id && row.contentRelId !== id) continue;
      if (row.active) return 'in-use';
      if (row.namespace !== null && row.namespace !== namespace) return 'unavailable';
    }
  }
  const dir = path.join(base, 'cindy-brain', id);
  return lstatSync(dir, { bigint: true, throwIfNoEntry: false }) ? 'in-use' : 'available';
}

export function createPluginLibrary(ports: PluginLibraryPorts) {
  const choices = new WeakMap<Registration, { id: string; candidate: string; managedRoots: readonly string[]; verify: Check }>();
  const picking = new WeakMap<Registration, symbol>();

  function capture(ctx: HostIpcHandlerContext, scope: SessionRequestScope, id: string) {
    const runtime = ports.plugins(), lease = ports.admission();
    const { registration } = scope;
    const owner = activeOwnerScopeKey();
    requireLibrary(runtime && owner && lease && registration.connection && isPluginInstanceKey(id)
      && runtime.ownerId === registration.owner.dataOwnerId && runtime.profileDir === lease.profile);
    const { manager, library, archiveServices: { bindingStore }, builtinChanges } = runtime;
    const paths = libraryPaths(lease.profile, runtime.ownerId);
    const current = () => {
      requireLibrary(ports.plugins() === runtime && activeOwnerScopeKey() === owner && ports.admission() === lease
        && runtime.manager === manager && runtime.library === library && runtime.archiveServices.bindingStore === bindingStore
        && runtime.builtinChanges === builtinChanges && realpathSync.native(getUserDataDir()) === lease.profile);
      runtime.assertCurrent();
    };
    const db = getCurrentDbClientSnapshot(), generation = ports.holdGeneration();
    const { document, connection, owner: stamp } = registration;
    const { registerReplyCheck, assertCallerAuthorized } = ctx;
    requireLibrary(db && db.userId === runtime.ownerId && document && ctx.caller === 'local'
      && ctx.callerDocument === document && assertCallerAuthorized && registerReplyCheck);
    const signal = AbortSignal.any([getHostDocumentLifetime(ctx), ctx.signal, registration.signal, scope.signal]);
    const deliver = () => {
      signal.throwIfAborted();
      const now = getActiveDataOwnerPushStamp();
      requireLibrary(!getDeviceLinkInvokeContext() && !isAppSessionBoundaryPending()
        && registration === scope.registration && registration.connection === connection
        && stamp.dataOwnerId === now.dataOwnerId && stamp.ownerGeneration === now.ownerGeneration
        && ctx.owner.dataOwnerId === now.dataOwnerId && ctx.owner.ownerGeneration === now.ownerGeneration
        && getCurrentDbClientSnapshot() === db);
      assertCallerAuthorized();
      scope.assertCurrent();
      current();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    const admit = () => {
      deliver();
      scope.assertBeforeCommit();
      lease.assertCurrent();
      requireLibrary(ports.holdGeneration() === generation);
    };
    admit();
    const ghost = runtime.getGhostReadOnly(id);
    requireLibrary(ghost?.enabled && ghost.approval.state === 'approved' && ghost.approval.revision
      && installedGhostStoragePart(ghost) === id && isValidGhostId(ghost.manifest.id) && ghost.manifest.library === true);
    const target = { id, manifestId: ghost.manifest.id, supported: true, revision: ghost.approval.revision };
    requireLibrary(physicalId(ghost.dir));
    const original = pinDirectory(ghost.dir);
    const verify = () => {
      current();
      original();
      requireLibrary(manager.isReadOnlyRosterTargetCurrent(ghost));
    };
    const write = () => { admit(); verify(); };
    const origin = Object.freeze({ registration, id, signal, check: write });
    write();
    registerReplyCheck(() => { try { deliver(); verify(); return true; } catch { return false; } });
    return { origin, request: { deliver, signal, db }, runtime, lease, paths, owner, ghost, target, verify, write };
  }

  async function pick(ctx: HostIpcHandlerContext, scope: SessionRequestScope, id: string, pickTicket?: string) {
    const { origin, paths, lease, write, verify, request } = capture(ctx, scope, id);
    const { registration } = origin;
    const ticket = Symbol();
    picking.set(registration, ticket);
    choices.delete(registration);
    const selected = await ports.pick(origin, ctx, pickTicket);
    write();
    if (!selected) return { ok: false, cancelled: true };
    const { candidate } = selected;
    requireLibrary(selected.registration === registration && typeof candidate === 'string' && path.isAbsolute(candidate)
      && physicalId(candidate) && realpathSync.native(candidate) === candidate);
    const extraRoots = selected.managedRoots ?? [];
    for (const managed of extraRoots) {
      requireLibrary(typeof managed === 'string' && path.isAbsolute(managed) && physicalId(managed)
        && realpathSync.native(managed) === managed);
    }
    const managedRoots = [...new Set([lease.profile, ...extraRoots])];
    const pin = pinDirectory(candidate);
    const checkDir = () => { selected.assertCurrent(); pin(); };
    const result = await validateLibraryCandidateLocation({
      candidate, ghostId: id, getDiskFreeBytes: statfsFreeBytes,
      deps: { assertCurrent() { write(); checkDir(); }, getFile: () => paths.bindingFile,
        getManagedRoots: () => managedRoots, getDefaultRoot: paths.defaultRoot },
    });
    write();
    checkDir();
    requireLibrary(picking.get(registration) === ticket);
    if (!result.ok) {
      return {
        ok: false, cancelled: false,
        message: ports.formatValidationError?.(result, ctx.uiLocale) ?? result.message,
      };
    }
    const generation = ports.holdGeneration(), db = request.db;
    choices.set(registration, { id, candidate, managedRoots, verify() {
      verify();
      checkDir();
      requireLibrary(picking.get(registration) === ticket && ports.holdGeneration() === generation && getCurrentDbClientSnapshot() === db);
    } });
    return { ok: true, candidate, warnings: result.warnings };
  }

  async function run(ctx: HostIpcHandlerContext, scope: SessionRequestScope, command: Command, args: readonly unknown[]) {
    const [id, candidate] = args;
    requireLibrary(commands.includes(command) && typeof id === 'string' && typeof ports.reconcile === 'function');
    const { origin, request, runtime, lease, owner, paths, ghost, target, verify, write } = capture(ctx, scope, id);
    const { registration } = origin;
    const { manager, builtinChanges } = runtime;
    const attach = command === 'ghosts:library-reattach-legacy';
    const grant = ports.grant(attach ? { ...origin, refreshFrom: paths.defaultRoot(id) } : origin);
    requireLibrary(typeof grant === 'function');
    const choice = choices.get(registration);
    if (command === 'ghosts:library-relocate') {
      requireLibrary(choice && choice.id === id && choice.candidate === candidate);
      choices.delete(registration);
      choice.verify();
    }
    const warn = (error: unknown) => {
      try { ports.reconcile(runtime, id, error); }
      catch { process.emitWarning('Plugin library reconciliation unavailable'); }
    };
    const available = () => bareOffer(paths.base, target.manifestId, ghost.namespace ?? null);
    const mutation = runtime.captureMutationOwner();
    let resumed = false;
    const library = createLibraryOperations({
      profileDir: lease.profile, lease: () => ports.admission(), runtime: () => ports.plugins(),
      owner: () => ({ id: runtime.ownerId, scope: owner }),
      target(key) { verify(); return key === id ? target : null; },
      bareOffer: available, warn,
      exclusive: operation => manager.runExclusiveMutation(async () => { write(); return operation(); }),
      beginMutation() { write(); return runtime.acquireMutationLease(mutation); },
      capture(source, key, instance) {
        requireLibrary(source === ctx && command === key && instance === id);
        return {
          signal: request.signal, assertCurrent: request.deliver,
          extraManagedRoots: choice?.managedRoots,
          assertDestination(dir) {
            requireLibrary(choice && dir === choice.candidate);
            choice.verify();
          },
          async confirm(selection) {
            write();
            const reply = await ports.confirm(origin, selection, ctx);
            write();
            requireLibrary(reply.registration === registration);
            return reply.accepted === true;
          },
          async grant(root, check, previous, revocationId) {
            check();
            if (attach && !resumed) return grant(null, check, previous, revocationId);
            const result = await grant(root, check, previous, revocationId);
            if (result !== 'granted') warn(result);
            return result;
          },
          async withStoppedPlugin(check, operation) {
            check();
            requireLibrary(available() === 'available');
            const end = runtime.acquireMutationLease(mutation);
            try {
              const release = builtinChanges.hold(id);
              try {
                await builtinChanges.stop(id);
                check();
                return await operation();
              } finally {
                try {
                  verify();
                  requireLibrary(!lstatSync(paths.reattachFile, { bigint: true, throwIfNoEntry: false }));
                  requireLibrary(builtinChanges.resume(ghost));
                  verify();
                  const restored = runtime.getGhostReadOnly(id);
                  requireLibrary(restored?.enabled && restored.manifest.library && restored.dir === ghost.dir &&
                    installedGhostStoragePart(restored) === id && restored.approval.state === 'approved' &&
                    restored.approval.revision === target.revision);
                  resumed = true;
                } catch (error) { warn(error); }
                finally { release(); }
              }
            } finally { end(); }
          },
        };
      },
    });
    const invoke = assemblePluginInteractions({
      profileDir: lease.profile, lease: () => ports.admission(), commands: {}, library,
      authority: { owner: activeOwnerScopeKey, assertWritable: write, profileHoldGeneration: () => ports.holdGeneration() },
      capture: () => ({ assertCurrent: write, assertDeleteReceiptAllowed: request.deliver }),
    });
    try {
      return await invoke(ctx, command, args);
    } finally {
      if (resumed) {
        try {
          write();
          await runtime.reconcileRoster(() => { try { write(); return true; } catch { return false; } });
        } catch (error) { warn(error); }
      }
      request.deliver();
    }
  }

  return { pick, run };
}
