import { releaseOrcaWorkerRuntime } from '../../../desktop/src/main/maker-ipc/orcaMcpHydrationCache.js';
import { eq } from 'drizzle-orm';

import { runOutsideDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import {
  checkRemoteWorkingDirForChannel,
  type RemoteDirectoryProbeOptions,
  type RemoteWorkingDirGuard,
} from '../../../desktop/src/main/device-link/remote-workdir-guard.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { openSession } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import {
  createOrcaRemoteWorkerHost, createOrcaRemoteWorkerSessionOpener, validateOrcaRemoteWorkerWorkingDir,
  type OrcaRemoteWorkerCaller, type OrcaRemoteWorkerHostDeps,
} from '../../../desktop/src/main/maker-ipc/orcaRemoteWorkerHost.js';
import { admitDispatchedPluginEngineTarget } from '../../../desktop/src/main/maker-ipc/pluginEngineSessionAdmission.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { listPluginEngineViewsForAdmission } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { dbToMakerEngineKind } from '../../../desktop/src/shared/agentKindConversion.js';
import { parseOrcaRemoteLead, serializeOrcaRemoteLead } from '../../../desktop/src/shared/orcaRemoteWorker.js';
import { storedSessionOptions, type createInputQueue } from './input-queue.mjs';
import type { createHostModelGroups } from './model-groups.js';
import type { createHostRuntimeSelection } from './runtime-selection.js';

export interface HostRemoteWorkerRequest {
  caller: OrcaRemoteWorkerCaller;
  assertAccess(): void;
  onWriteStarted(): void;
  isSelfDeviceId(deviceId: string): boolean;
  readModels: NonNullable<OrcaRemoteWorkerHostDeps['readModels']>;
}

interface HostRemoteWorkerPorts {
  maker?: Parameters<typeof releaseOrcaWorkerRuntime>[0];
  input: ReturnType<typeof createInputQueue>;
  modelGroups: ReturnType<typeof createHostModelGroups>['sessionStart'];
  admitLocalRoute: ReturnType<typeof createHostRuntimeSelection>['admitLocalRoute'];
  assertProviderExecutionSupported(sessionId: string, providerId?: string | null): void;
  publish(event: { type: 'session_changed'; sessionId: string; action?: 'create'; patch?: unknown }): void;
}

export function createHostRemoteWorkingDirGuard(probeOptions?: RemoteDirectoryProbeOptions): RemoteWorkingDirGuard {
  return (dir, context) => context?.remoteHostId
    ? { allowed: false, reason: 'unavailable' }
    : checkRemoteWorkingDirForChannel(dir, context?.channel, probeOptions);
}

export function createHostRemoteWorker(ports: HostRemoteWorkerPorts, request: HostRemoteWorkerRequest) {
  const owner = getCurrentDbClientSnapshot();
  const hold = ports.input.profileHoldGeneration();
  const isLocalDevice = (id: string) => id === 'local' || request.isSelfDeviceId(id);
  const assertWrite = () => {
    request.assertAccess();
    if (!owner || getCurrentDbClientSnapshot() !== owner || ports.input.profileHoldGeneration() !== hold)
      throwIpcError('PRECONDITION_FAILED', 'Worker account or profile ownership changed');
    ports.input.assertOrcaDispatchAllowed();
  };
  const startWrite = () => {
    assertWrite();
    request.onWriteStarted();
  };
  const openWorker = createOrcaRemoteWorkerSessionOpener({
    readLocalDraftDefault: () => undefined,
    async readVisibleLocalModels(agent) {
      const catalog = await request.readModels({ agent, snapshotOnly: true, omitLocations: true });
      return catalog[agent === 'claude-code' ? 'claude_code' : agent] ?? [];
    },
    discoverVisibleLocalModels: null,
    openSession: (options, commit) => openSession({
      ...options,
      async admitRuntime(id, selection) {
        assertWrite();
        const { model, providerId } = selection;
        if (!model) throwIpcError('PRECONDITION_FAILED', 'Choose an available Worker model');
        const opts = { id, model, providerId, agentKind: dbToMakerEngineKind(selection.agentKind),
          workingDir: selection.workingDir ?? '' };
        ports.assertProviderExecutionSupported(id, providerId);
        await ports.admitLocalRoute(opts);
        assertWrite();
        ports.assertProviderExecutionSupported(id, opts.providerId);
        return { ...selection, providerId: opts.providerId };
      },
    }, commit),
    deferGitInit: true,
    workingDirValidated: true,
    isSelfDeviceId: isLocalDevice,
    captureOwner: () => assertWrite,
    onPersistenceStarted: startWrite,
    modelGroupStart: {
      async prepare(...args) {
        const prepared = await ports.modelGroups.prepare(...args);
        assertWrite();
        const route = prepared?.route;
        if (!route) throwIpcError('PRECONDITION_FAILED', 'Worker model group is unavailable');
        if (route.agentDeviceId && !isLocalDevice(route.agentDeviceId))
          throwIpcError('UNSUPPORTED_CAPABILITY', 'Choose a model group that runs on this computer');
        return prepared;
      },
    },
    async resolveAgentSelection(selection) {
      if (selection.agentDeviceId)
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Choose this computer for the Worker Agent');
      try {
        if (selection.fastMode) throw new Error('Plugin engines do not support Fast');
        const engines = await listPluginEngineViewsForAdmission(selection.providerId, selection.model);
        assertWrite();
        const admitted = admitDispatchedPluginEngineTarget(selection, engines, readModelDisableOverrides());
        if (admitted.permissionMode !== selection.permissionMode)
          throw new Error('The selected plugin engine does not support the Worker permission mode');
        return { ...selection, model: admitted.model, effort: admitted.effort, fastMode: false };
      } catch (error) {
        throwIpcError('PRECONDITION_FAILED', error instanceof Error ? error.message : 'Plugin engine unavailable');
      }
    },
    async insertSession(row) {
      assertWrite();
      await owner!.client.drizzle.insert(sessions).values(row).run();
    },
    async bootstrapSession(row, assertCurrent, modelGroupStartToken) {
      const opts = { ...storedSessionOptions(row), id: row.id, workspaceKind: row.workspaceKind, modelGroupStartToken };
      await runOutsideDeviceLinkInvokeContext(() => ports.input.startPorts().bootstrapSession(
        opts, assertCurrent, false, ports.input.profileRouteStartupSignal(),
      ));
    },
    broadcastSessionCreated: sessionId => ports.publish({ type: 'session_changed', sessionId, action: 'create' }),
  });
  return createOrcaRemoteWorkerHost({
    getCaller: () => request.caller,
    supportsAgentDevice: false,
    supportsModelGroup: true,
    supportsPluginEngines: true,
    readModels: request.readModels,
    captureOwner: () => assertWrite,
    onMutationStarted: startWrite,
    withSessionLock: withSendToSessionLock,
    now: Date.now,
    async readSession(id) {
      const row = await getSessionRowSnapshotStrict(id);
      if (!row) return null;
      const { status } = row;
      if (status !== 'active' && status !== 'archived' && status !== 'deleted')
        throwIpcError('PRECONDITION_FAILED', 'Existing task has an unsupported state');
      return { status, workingDir: row.workingDir, model: row.model ?? '', effort: row.effort ?? undefined,
        providerId: row.providerId, agentDeviceId: row.agentDeviceId, fastMode: row.fastMode ?? undefined,
        agentKind: dbToMakerEngineKind(row.agentKind), orcaRemoteLead: parseOrcaRemoteLead(row.orcaRemoteLead) };
    },
    async openSession(input, lead) {
      assertWrite();
      if (input.workingDir) {
        const directory = await validateOrcaRemoteWorkerWorkingDir(input.workingDir);
        assertWrite();
        if (!directory.ok) throwIpcError('INVALID_PARAMS', directory.message);
        input = { ...input, workingDir: directory.dir };
      }
      return openWorker(input, lead);
    },
    async closeRuntime(id, origin) {
      assertWrite();
      await ports.input.archiveWorkerRuntime(id, origin, assertWrite);
    },
    releaseLiveWorker: sessionId => releaseOrcaWorkerRuntime(ports.maker, sessionId, assertWrite),
    async writeRemoteLead(sessionId, lead) {
      assertWrite();
      await owner!.client.drizzle.update(sessions).set({ orcaRemoteLead: serializeOrcaRemoteLead(lead) })
        .where(eq(sessions.id, sessionId)).run();
      assertWrite();
      ports.publish({ type: 'session_changed', sessionId, patch: { orcaRemoteLead: lead } });
    },
  });
}
