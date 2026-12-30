import { COMPANION_LIVE_CHANNEL, isScopedPeer } from '@cindy/device-link';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { isHostClientMode } from '../host-client-mode.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { createPluginCompanionHost } from './pluginCompanionHost.js';

export function desktopCompanionReceiver(serve: ReturnType<typeof createPluginCompanionHost>['serveRemote']) {
  if (isHostClientMode()) return null;
  return (_event: unknown, raw: unknown) => {
    const caller = getDeviceLinkInvokeContext();
    if (isHostClientMode() || !caller?.controllerDeviceId.trim() || caller.channel !== COMPANION_LIVE_CHANNEL ||
        caller.sharedTask || isScopedPeer(caller.controllerDeviceId))
      throwIpcError('PERMISSION_DENIED', 'Companion reads require a same-account controller');
    return serve(raw, () => {
      if (isHostClientMode() || getDeviceLinkInvokeContext() !== caller)
        throwIpcError('PERMISSION_DENIED', 'Companion receiver retired');
    });
  };
}
