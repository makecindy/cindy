import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { Session } from '@cindy/maker-core';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createMainI18n } from '../../../../../desktop/src/main/i18n.js';
import { isGhostInstanceId } from '../../../../../desktop/src/shared/pluginIdentity.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, HostIpcHandlerContext } from '../../../ipc-bindings/index.js';
import { assemblePluginLibrary, type PluginLibraryWriter } from '../../../assembly/plugin-library.js';
import type { SharedWiringServices } from '../../../assembly/wiring/services.js';
import type { WorktreesServices } from '../../../assembly/wiring/worktrees.js';
import { drainPendingLibraryGrantRevocations } from './libraryGrantRevocationCore.js';
import { physicalId, requireLibrary } from '../../../plugins/presweep/libraryRecovery.js';
import { withGhostInstallLock } from '../../../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import type { PluginLibraryPorts } from './library.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORBIDDEN_PATH_CHARS = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;
const MAX_MANAGED_ROOTS = 16;

export type HostPluginLibraryCommand = keyof ReturnType<typeof assemblePluginLibrary>['bindings'];
export type HostPluginLibraryChannel = HostPluginLibraryCommand | 'ghosts:library-pick-location';

export const HOST_PLUGIN_LIBRARY_WRITE_COMMANDS: readonly HostPluginLibraryCommand[] = [
  'ghosts:library-delete',
  'ghosts:library-reattach-legacy',
  'ghosts:library-relocate',
  'ghosts:library-revert-default',
  'ghosts:library-unbind',
];

export interface HostPluginLibraryProductionPorts extends Pick<
  SharedWiringServices,
  | 'admission'
  | 'agentGraph'
  | 'captureWave4'
  | 'eventHub'
  | 'hostLog'
  | 'hostWriteRefusal'
  | 'profileDir'
  | 'readSessionOwnerStamp'
  | 'sessionControlAdmission'
  | 'targetedConfirmations'
  | 'taskWriteAdmission'
>, Pick<WorktreesServices, 'plugins'> {
  readonly libraryFocus?: PluginLibraryWriter['focus'];
}

function assertVerifiedRealDirectory(value: unknown): asserts value is string {
  requireLibrary(
    typeof value === 'string'
    && value.length > 0
    && value.length <= 4096
    && path.isAbsolute(value)
    && !FORBIDDEN_PATH_CHARS.test(value),
  );
  const stamp = physicalId(value);
  requireLibrary(stamp !== null);
  try {
    requireLibrary(realpathSync.native(value) === value);
  } catch {
    requireLibrary(false);
  }
}

export function createHostLibraryPickBridge(): PluginLibraryPorts['pick'] {
  return async (origin, request, ticket) => {
    origin.check();
    requireLibrary(typeof ticket === 'string' && UUID_PATTERN.test(ticket));
    const client = request?.platformClient?.captureLibraryPickWindow?.();
    requireLibrary(client);
    const reply = await client.call(ticket, origin.registration.document, origin.id, origin.signal);
    origin.check();
    client.check();
    requireLibrary(reply && typeof reply === 'object');
    if (reply.cancelled === true) return null;
    requireLibrary(reply.cancelled === false);
    assertVerifiedRealDirectory(reply.candidate);
    const candidate = reply.candidate;
    requireLibrary(typeof reply.physical === 'string' && reply.physical.length > 0);
    const expectedPhysical = reply.physical;
    requireLibrary(physicalId(candidate) === expectedPhysical);
    requireLibrary(Array.isArray(reply.managedRoots) && reply.managedRoots.length > 0 && reply.managedRoots.length <= MAX_MANAGED_ROOTS);
    const verifiedRoots: string[] = [];
    for (const root of reply.managedRoots) {
      assertVerifiedRealDirectory(root);
      verifiedRoots.push(root);
    }
    const managedRoots = Object.freeze([...new Set(verifiedRoots)]);
    return {
      registration: origin.registration,
      candidate,
      managedRoots,
      assertCurrent() {
        requireLibrary(physicalId(candidate) === expectedPhysical);
        try {
          requireLibrary(realpathSync.native(candidate) === candidate);
        } catch {
          requireLibrary(false);
        }
      },
    };
  };
}

export function drainHostPluginLibraryRevocations(ports: HostPluginLibraryProductionPorts) {
  const runtime = ports.plugins;
  const lease = ports.sessionControlAdmission?.current() ?? ports.admission;
  if (!runtime || !lease || ports.hostWriteRefusal?.() || ports.taskWriteAdmission.isOwnerBoundaryPending()) {
    return Promise.resolve({ drainedEntries: 0, remainingEntries: 0 });
  }
  const generation = ports.taskWriteAdmission.profileHoldGeneration();
  const readOwnerStamp = (): HostIpcOwnerStamp =>
    ports.readSessionOwnerStamp?.() ?? ports.taskWriteAdmission.readOwnerStamp() ?? { dataOwnerId: null, ownerGeneration: 0 };
  return drainPendingLibraryGrantRevocations({
    profileDir: lease.profile,
    ownerId: runtime.ownerId,
    lockGhost: (ghostId, work) => withGhostInstallLock(ghostId, () => runtime.manager.runExclusiveMutation(work)),
    assertWritable() {
      requireLibrary(
        ports.plugins === runtime
        && (ports.sessionControlAdmission?.current() ?? ports.admission) === lease
        && !ports.hostWriteRefusal?.()
        && !ports.taskWriteAdmission.isOwnerBoundaryPending()
        && ports.taskWriteAdmission.profileHoldGeneration() === generation,
      );
      runtime.assertCurrent();
      lease.assertCurrent();
    },
    session: id => ports.agentGraph?.maker.getSession(id),
    active: () => ports.agentGraph?.maker.listActiveSessions() ?? [],
    terminateIfCurrent: session =>
      ports.agentGraph?.maker.closeSessionIfCurrent(session as Session, 'runtime-refresh') ?? Promise.resolve(),
    changed(sessionId) {
      const ownerStamp = readOwnerStamp();
      if (ownerStamp) {
        ports.eventHub.publish({ type: 'session_changed', action: 'update', sessionId, ownerStamp });
      }
    },
    report(event) {
      ports.hostLog.warn('plugin library grant reconciliation warning', event);
    },
  });
}

export function createHostPluginLibraryBindings(ports: HostPluginLibraryProductionPorts): Record<HostPluginLibraryChannel, HostIpcBinding> {
  const i18n = createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]);
  const pickBridge = createHostLibraryPickBridge();
  const writers = new WeakMap<NonNullable<HostPluginLibraryProductionPorts['plugins']>, PluginLibraryWriter>();
  let hostInstance: string | undefined;
  let assembled: ReturnType<typeof assemblePluginLibrary> | undefined;

  const readOwnerStamp = (): HostIpcOwnerStamp =>
    ports.readSessionOwnerStamp?.() ?? ports.taskWriteAdmission.readOwnerStamp() ?? { dataOwnerId: null, ownerGeneration: 0 };

  function currentWriter(): PluginLibraryWriter | null {
    const runtime = ports.plugins;
    if (!runtime) return null;
    const cached = writers.get(runtime);
    if (cached) return cached;
    const writer: PluginLibraryWriter = {
      runtime,
      focus: () => ports.libraryFocus?.() ?? null,
      session: id => ports.agentGraph?.maker.getSession(id),
      active: () => ports.agentGraph?.maker.listActiveSessions() ?? [],
      terminateIfCurrent: session =>
        ports.agentGraph?.maker.closeSessionIfCurrent(session as Session, 'runtime-refresh') ?? Promise.resolve(),
      changed(sessionId) {
        const ownerStamp = readOwnerStamp();
        if (ownerStamp) {
          ports.eventHub.publish({ type: 'session_changed', action: 'update', sessionId, ownerStamp });
        }
      },
      report(event) {
        ports.hostLog.warn('plugin library grant reconciliation warning', event);
      },
    };
    writers.set(runtime, writer);
    return writer;
  }

  function ensureAssembled(request: HostIpcHandlerContext) {
    const instanceId = request.nativeHostInstance;
    requireLibrary(typeof instanceId === 'string' && instanceId.length > 0);
    if (assembled) {
      requireLibrary(hostInstance === instanceId);
      return assembled;
    }
    hostInstance = instanceId;
    assembled = assemblePluginLibrary({
      instanceId,
      profileDir: ports.profileDir,
      admission: () => ports.sessionControlAdmission?.current() ?? ports.admission,
      profileHoldGeneration: () => ports.taskWriteAdmission.profileHoldGeneration(),
      readOwnerStamp,
      isHeldForDesktop: () => Boolean(ports.hostWriteRefusal?.()),
      isOwnerBoundaryPending: () => ports.taskWriteAdmission.isOwnerBoundaryPending(),
      scope: req => ports.captureWave4(req)?.scope ?? null,
      targetedConfirmations: () => ports.targetedConfirmations,
      writer: currentWriter,
      plugins: () => ports.plugins,
      pick: pickBridge,
      translate: (key, locale) => i18n.t(key, locale),
    });
    return assembled;
  }

  const pickBinding: HostIpcBinding = (args, request) => {
    const [id, payload] = args;
    const ticket = payload && typeof payload === 'object' && 'ticket' in payload
      ? (payload as { ticket?: unknown }).ticket : undefined;
    if (typeof id !== 'string' || !isGhostInstanceId(id) || typeof ticket !== 'string' || !UUID_PATTERN.test(ticket)) {
      throwIpcError('INVALID_PARAMS', 'Invalid plugin library pick request');
    }
    return ensureAssembled(request).pick(request, id, ticket);
  };

  const bindings: Record<HostPluginLibraryChannel, HostIpcBinding> = {
    'ghosts:library-pick-location': pickBinding,
    'ghosts:library-delete': (args, request) => ensureAssembled(request).bindings['ghosts:library-delete'](args, request),
    'ghosts:library-reattach-legacy': (args, request) => ensureAssembled(request).bindings['ghosts:library-reattach-legacy'](args, request),
    'ghosts:library-relocate': (args, request) => ensureAssembled(request).bindings['ghosts:library-relocate'](args, request),
    'ghosts:library-revert-default': (args, request) => ensureAssembled(request).bindings['ghosts:library-revert-default'](args, request),
    'ghosts:library-unbind': (args, request) => ensureAssembled(request).bindings['ghosts:library-unbind'](args, request),
  };
  return bindings;
}
