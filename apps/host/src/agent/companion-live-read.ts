import { COMPANION_LIVE_CHANNEL, isScopedPeer } from '@cindy/device-link';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createCompanionLiveLocalCore, type CompanionLiveLocalPorts } from '../../../desktop/src/main/maker-ipc/companionLiveLocalCore.js';
import { createCompanionLiveReadCore } from '../../../desktop/src/main/maker-ipc/companionLiveReadCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface HostCompanionLiveReadPorts extends CompanionLiveLocalPorts {
  captureAccess(controllerDeviceId: string): () => void;
}

export function createHostCompanionLiveRead(ports: HostCompanionLiveReadPorts) {
  const local = createCompanionLiveLocalCore(ports);
  const serve = createCompanionLiveReadCore({
    localView: local.localView,
    localReply: local.localReply,
    localHistory: local.localHistory,
    invalid: () => throwIpcError('INVALID_PARAMS', 'Invalid companion live request'),
  });
  return async (raw: unknown) => {
    const caller = getDeviceLinkInvokeContext();
    if (!caller?.controllerDeviceId.trim() || caller.channel !== COMPANION_LIVE_CHANNEL || caller.sharedTask || isScopedPeer(caller.controllerDeviceId))
      throwIpcError('PERMISSION_DENIED', 'An authorized same-account device link is required');
    const device = caller.controllerDeviceId;
    const access = ports.captureAccess(device);
    const owner = activeOwnerScopeKey();
    const assertCurrent = () => {
      if (getDeviceLinkInvokeContext() !== caller || caller.controllerDeviceId !== device || caller.sharedTask || caller.channel !== COMPANION_LIVE_CHANNEL)
        throwIpcError('PERMISSION_DENIED', 'Companion live caller changed');
      access();
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner)
        throwIpcError('PRECONDITION_FAILED', 'Account changed');
    };
    assertCurrent();
    const result = await serve(raw, assertCurrent);
    assertCurrent();
    return result;
  };
}
