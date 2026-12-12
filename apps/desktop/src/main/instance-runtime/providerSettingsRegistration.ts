import { statfs } from 'node:fs/promises';
import { app } from 'electron';
import { storedCustomProviderId } from '@cindy/model-providers';
import { resolveProviderLogoKind, type ProviderLogoRouting } from '@cindy/model-providers/branding';
import { applyCustomModelEdit } from '../../shared/customModelEdit.js';
import * as authManager from '../authManager.js';
import {
  projectRoutingForDisplay,
  setCloudPrivateInvokeHandler,
  setDeviceRemoteSettingsRemoteHandler,
} from '../device-link/dispatch.desktop.js';
import { createDesktopDeviceRemoteSettingsHandler } from '../host-settings/deviceLinkRuntime.js';
import { callCloudManagement } from '../host-settings/managementCalls.js';
import { startCloudManagementMaintenance } from '../host-settings/managementRuntime.js';
import { modelVisibilityRevision, setModelVisibility } from '../host-settings/modelPresentationDomains.js';
import { manageAppPreferences } from '../app-settings/preferences.js';
import { broadcastModelSettingsChanged } from '../app-settings/models.js';
import { desktopModelGroupHandlers } from '../model-groups/ipc.js';
import { commitPersonalization, currentSettingsOwner, readPersonalization } from '../host-settings/personalization.js';
import { createLogger } from '../logger.js';
import { getCustomProvider } from '../maker-host/custom-provider-store.js';
import { activeDataOwnerId, ownerScopedPath } from '../ownerContext.js';
import { executeProviderShareGuestCommand } from '../device-link/providerShareRuntime.js';
import { cloudModelAccessControl } from '../model-access/index.js';
import { providerSecretStorageKey } from '../../shared/providerSecrets.js';
import { getInstanceConfig } from './config.js';
import { startCloudHandoverSettings } from './handoverSettings.js';
import { createProviderSettingsChannel } from './providerSettingsChannel.js';
import { createPersonalizationChannel } from './personalizationChannel.js';
import { readDeviceAccessEpoch } from '../device-link/deviceAccessFence.js';
import { getUserDataDir } from '../userDataPath.js';
import { createImSettingsChannel } from './imSettingsChannel.js';
import { createStorageUsageChannel } from './storageUsageChannel.js';
import { createModelGroupsChannel } from './modelGroupsChannel.js';
import { createProviderSetup, setProviderSetup } from './providerSetup.js';

export function registerRemoteDeviceSettings(): () => void {
  const instance = getInstanceConfig();
  const isInstanceOwner = instance
    ? () =>
        getInstanceConfig()?.membershipId === instance.membershipId &&
        authManager.getCurrentUserId() === instance.membershipId
    : () => Boolean(currentSettingsOwner());
  const setup = createProviderSetup(callCloudManagement);
  setProviderSetup({
    setup,
    owner: () => {
      const owner = isInstanceOwner() ? currentSettingsOwner() : null;
      return owner ? `${owner.dataOwnerId}:${owner.ownerGeneration}` : null;
    },
  });
  setDeviceRemoteSettingsRemoteHandler(createDesktopDeviceRemoteSettingsHandler());
  const stopManagement = startCloudManagementMaintenance();
  setCloudPrivateInvokeHandler(
    createProviderSettingsChannel({
      isInstanceOwner,
      owner: currentSettingsOwner,
      call: callCloudManagement,
      visibilityRevision: modelVisibilityRevision,
      async setVisibility(providerId, targets, enabled, assertCaller) {
        for (const target of targets) {
          await setModelVisibility({ harness: target.agent, providerId, modelId: target.modelId }, enabled);
          assertCaller();
        }
      },
      projectRouting: projectRoutingForDisplay,
      resolveLogoKind: (providerId, routing) =>
        resolveProviderLogoKind(providerId, routing as ProviderLogoRouting | undefined),
      readEfforts: async () => {
        try { return (await manageAppPreferences('model-effort')).modelEfforts ?? {}; }
        catch { return {}; }
      },
      applyEffort: async (modelEffort) => {
        await manageAppPreferences('model-effort', undefined, undefined, { modelEffort });
      },
      shareCommand: (command) => executeProviderShareGuestCommand(command),
      setup,
      modelAccess: cloudModelAccessControl,
      xdKey: providerSecretStorageKey('xd'),
      async editModel({ providerId, agent, modelId, edit }, execution) {
        const config = await getCustomProvider(storedCustomProviderId(providerId));
        execution.assertCurrent();
        if (!config) throw new Error('[NOT_FOUND] custom provider is gone');
        if (!applyCustomModelEdit(config, agent, modelId, edit))
          throw new Error('[INVALID_PARAMS] model edit does not apply');
        const result = (await callCloudManagement(
          'maker:provider:custom:update',
          [config, {}, { source: 'manual-settings' }],
          execution,
        )) as { ok?: unknown; confirmationRequired?: unknown } | null;
        if (result?.ok !== true)
          throw new Error(
            result?.confirmationRequired
              ? '[PRECONDITION_FAILED] the change waits for running tasks; retry later'
              : '[INTERNAL] the provider was not updated',
          );
      },
    }),
  );
  setCloudPrivateInvokeHandler(
    createPersonalizationChannel({
      isInstanceOwner,
      owner: currentSettingsOwner,
      inspect: readPersonalization,
      commit: commitPersonalization,
      deviceAccessEpoch: () => readDeviceAccessEpoch(getUserDataDir()),
    }),
  );
  setCloudPrivateInvokeHandler(
    createModelGroupsChannel({
      isInstanceOwner,
      owner: currentSettingsOwner,
      read: () => desktopModelGroupHandlers.readForSettings(),
      save: (update, options) => desktopModelGroupHandlers.saveForSettings(update, options),
      changed: broadcastModelSettingsChanged,
    }),
  );
  setCloudPrivateInvokeHandler(
    createImSettingsChannel({
      isInstanceOwner,
      owner: currentSettingsOwner,
      call: (channel, args, execution) => callCloudManagement(channel, args, execution),
    }),
  );
  setCloudPrivateInvokeHandler(
    createStorageUsageChannel({
      isInstanceOwner,
      owner: currentSettingsOwner,
      call: (channel, args, execution) => callCloudManagement(channel, args, execution),
      async disk() {
        const volume = await statfs(app.getPath('userData'));
        return { totalBytes: volume.blocks * volume.bsize, freeBytes: volume.bavail * volume.bsize };
      },
    }),
  );
  return () => {
    stopManagement();
    setDeviceRemoteSettingsRemoteHandler(null);
    setCloudPrivateInvokeHandler(null);
    setProviderSetup(null);
  };
}

export function registerCloudProviderSettings(): () => void {
  const instance = getInstanceConfig();
  if (!instance) return () => {};
  const stopHandoverSettings = startCloudHandoverSettings({
    membershipId: instance.membershipId,
    activeOwnerId: activeDataOwnerId,
    ownerDirectory: () => ownerScopedPath(),
    userDataDirectory: () => app.getPath('userData'),
    warn: (message) => createLogger('instance-runtime').warn(message),
  });
  return () => {
    stopHandoverSettings();
  };
}
