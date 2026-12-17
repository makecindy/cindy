import { realpathSync } from 'node:fs';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import {
  activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath,
} from '../../../../desktop/src/main/appSessionState.js';
import { captureBotResourceRoot } from '../../../../desktop/src/main/maker-ipc/botReadStateCore.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import {
  createBotCollaborationBindings, createBotResourcesCollabBindings,
  type BotResourcesCollabPorts, type BotSettingsPorts,
} from '../../assembly/bot-resources-collab-stage5.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { createHostMemoryManager } from '../memory.js';

export interface BotRuntimeAuthority extends Omit<BotSettingsPorts, 'log' | 'assertRuntime' | 'trustedWindow'> {
  admission(): AdmissionLease | null;
  documentRole(document: string): ReturnType<BotSettingsPorts['trustedWindow']>;
}

export function bindBotRuntime(ports: BotRuntimeAuthority, requireDatabase: boolean) {
  const lease = ports.admission();
  const database = getCurrentDbClientSnapshot();
  const account = activeOwnerScopeKey();
  const { dataOwnerId, generation } = getActiveAppSession();
  const root = ownerScopedUserDataPath();
  const guard = captureBotResourceRoot(ports.profileDir);
  const assertRuntime = () => {
    const stamp = ports.readOwnerStamp();
    if (!lease || lease !== ports.admission() || realpathSync.native(lease.profile) !== realpathSync.native(ports.profileDir))
      throwIpcError('PRECONDITION_FAILED', 'Companion writer retired');
    lease.assertCurrent();
    if (!dataOwnerId || isAppSessionBoundaryPending() || ports.isOwnerBoundaryPending() || activeOwnerScopeKey() !== account
      || stamp.dataOwnerId !== dataOwnerId || stamp.ownerGeneration !== generation || ownerScopedUserDataPath() !== root
      || (requireDatabase && (!database || database.userId !== dataOwnerId || getCurrentDbClientSnapshot() !== database)))
      throwIpcError('OWNER_CHANGED', 'Companion account changed');
    guard(root);
  };
  return {
    profileDir: ports.profileDir, assertRuntime,
    readOwnerStamp: () => ports.readOwnerStamp(),
    profileHoldGeneration: () => ports.profileHoldGeneration(),
    isOwnerBoundaryPending: () => ports.isOwnerBoundaryPending(),
    assertWritable: () => { assertRuntime(); ports.assertWritable(); },
    trustedWindow(ctx: HostIpcHandlerContext) {
      if (ctx.caller !== 'local' || !ctx.callerDocument || !ctx.assertCallerAuthorized) return null;
      ctx.assertCallerAuthorized();
      return ports.documentRole(ctx.callerDocument);
    },
  };
}

export function createHostCollaborationSettings(ports: BotRuntimeAuthority & Pick<BotSettingsPorts, 'log'>) {
  return createBotCollaborationBindings({ ...bindBotRuntime(ports, false), log: ports.log });
}

export function createHostBotMemoryAndState(ports: BotRuntimeAuthority & Pick<BotResourcesCollabPorts, 'log' | 'publish'> & {
  makerMemory(): ReturnType<typeof createHostMemoryManager> | null;
  inputQueue: Pick<BotResourcesCollabPorts, 'refreshCompanionResources'>;
}) {
  const runtime = bindBotRuntime(ports, true);
  const manager = ports.makerMemory();
  return createBotResourcesCollabBindings({
    ...runtime, log: ports.log, makerMemory: () => manager,
    assertRuntime() {
      runtime.assertRuntime();
      if (ports.makerMemory() !== manager) throwIpcError('OWNER_CHANGED', 'Companion memory retired');
    },
    publish: event => { runtime.assertRuntime(); ports.publish(event); },
    refreshCompanionResources: id => ports.inputQueue.refreshCompanionResources(id),
  });
}
