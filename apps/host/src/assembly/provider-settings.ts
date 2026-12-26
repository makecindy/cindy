import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { captureTaskActionGuard, captureTaskActionSyncGuard } from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.js';
import { getPluginHostToolCaller } from '../../../desktop/src/main/mcp-integrations/hostToolCaller.js';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import { createProviderSettingsCore, type HostProviderSettingsCommands, type ProviderSettingsAccess } from '../agent/wave4/providerSettingsCore.js';

export type { HostProviderSettingsCommands };

interface Context {
  ownerId: string;
  owner(): DataOwnerPushStamp;
  deviceId?(): string;
  current(): boolean;
}

export function createHostProviderSettings(commands: HostProviderSettingsCommands, context: Context,
  withAccountDataAccess: ProviderSettingsAccess['withAccountDataAccess']) {
  return createProviderSettingsCore(commands, {
    withAccountDataAccess,
    captureCaller(sessionId, write) {
      const plugin = getPluginHostToolCaller();
      const database = getCurrentDbClientSnapshot();
      const owner = activeOwnerScopeKey();
      const deviceId = context.deviceId?.();
      const task = write ? captureTaskActionGuard() : undefined;
      const guard = write ? captureTaskActionSyncGuard() : undefined;
      if (!deviceId) throw new Error('[HOST_NOT_READY] Local device unavailable');
      if ((!sessionId && !plugin) || (plugin && (sessionId !== undefined ||
          plugin.server !== 'cindy_helper' || plugin.tool !== 'configure_provider_group'))) {
        throw new Error('[PERMISSION_DENIED] Invalid provider settings caller');
      }
      const assertCurrent = () => {
        plugin?.assertCurrent();
        guard?.();
        const active = getActiveDataOwnerPushStamp();
        const runtime = context.owner();
        if (!context.current() || !database || !active.dataOwnerId || getDeviceLinkInvokeContext() ||
            database !== getCurrentDbClientSnapshot() || database.userId !== active.dataOwnerId ||
            context.ownerId !== active.dataOwnerId || active.dataOwnerId !== runtime.dataOwnerId ||
            active.ownerGeneration !== runtime.ownerGeneration || isAppSessionBoundaryPending() ||
            activeOwnerScopeKey() !== owner || context.deviceId?.() !== deviceId ||
            (plugin && (plugin.caller.dataOwnerId !== active.dataOwnerId || plugin.caller.ownerGeneration !== active.ownerGeneration))) {
          throw new Error('[PERMISSION_DENIED] Provider settings scope changed');
        }
      };
      assertCurrent();
      return {
        deviceId, plugin: !!plugin, assertCurrent,
        async assertAccess() {
          assertCurrent();
          await task?.();
          assertCurrent();
        },
      };
    },
  });
}
