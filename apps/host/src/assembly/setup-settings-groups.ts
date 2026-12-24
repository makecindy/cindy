import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import path from 'node:path';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createCollaborationPortableSettings } from '../../../desktop/src/main/maker-ipc/collaborationSettingsCore.js';
import { createSilentStopAutoResumeSettingsFile } from '../../../desktop/src/main/maker-host/silentStopAutoResumeSettingsCore.js';
import type { SetupSettingsGroup } from '../../../desktop/src/main/setup-migration/settingsGroups.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostAuxiliaryModels } from '../agent/auxiliary-models.js';
import { createSetupAuxiliaryModelSettings } from '../agent/wave4/setupAuxiliaryModelSettingsCore.js';
import { createSetupMemorySettings } from '../agent/wave4/setupMemorySettingsCore.js';
import type { MakerMemorySettingsDeps } from '../ipc-bindings/maker-memory-settings.js';
import { createLspSettingsOwner } from '../../../desktop/src/main/maker-host/lspSettingsOwnerCore.js';
import { setupProfileSettings } from '../agent/wave4/setupProfileSettingsCore.js';
import type { SetupHostExecutor } from '../agent/wave4/setupMigrationCore.js';
import { appearanceOverrideState } from '../appearanceSettingsCore.js';
import { profileSettingPaths, updateAppearanceSettingsAtomic } from '../profile-settings.mjs';
import { writeHostLspMode } from './wiring/wave4-credentials.js';
import type { SharedWiringServices } from './wiring/services.js';
import { agentResourcePortableSettings } from '../../../desktop/src/main/maker-host/agent-resource-settings-store.js';
import { compactionPortableSettings } from '../../../desktop/src/main/maker-host/compaction-settings-store.js';
import { gitSafetyPortableSettings } from '../../../desktop/src/main/maker-host/git-safety-settings-store.js';
import { modelCatalogOverridePortableSettings } from '../../../desktop/src/main/maker-host/model-catalog-override-store.js';
import { modelDisablePortableSettings } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { pluginEnginePrefsPortableSettings } from '../../../desktop/src/main/maker-host/plugin-engine-prefs-store.js';
import { portableOverrideSettings } from '../../../desktop/src/main/maker-host/override-settings-file.js';
import { providerOrderPortableSettings } from '../../../desktop/src/main/maker-host/provider-order-store.js';
import { createSessionRuntimeFallbackSettingsFile } from '../../../desktop/src/main/maker-host/sessionRuntimeFallbackSettingsCore.js';
import { createSilentEncryptedRetryStore } from '../../../desktop/src/main/maker-host/silentEncryptedRetryCore.js';
import { subagentModelPortableSettings } from '../../../desktop/src/main/maker-host/subagent-model-settings-store.js';
import { modelPriceOverridePortableSettings } from '../../../desktop/src/main/usage/modelPriceOverrideStore.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { setupHostSettingsGroups, setupHostV8SettingsGroups } from '../agent/wave4/setupSettingsGroupsCore.js';
import { createHostGoalSettingsFile } from '../agent/goal-runtime.js';
import { pluginConcurrencyPortableSettings } from '../../../desktop/src/main/cindy-brain/cindyPrefsStore.js';
import { providerFastPolicyPortableSettings } from '../../../desktop/src/main/maker-host/provider-fast-policy-store.js';
import { sharedGlobalSkillsPortableSettings } from '../../../desktop/src/main/maker-host/shared-global-skills-settings.js';

export type SetupProfileServices = Parameters<typeof writeHostLspMode>[0] & Pick<SharedWiringServices, 'eventHub' | 'setupBrowser'>;

export function hostSetupSettingsGroups(s: SetupProfileServices, ports: Parameters<SetupHostExecutor>[0],
  { req, grant, owner }: Parameters<SetupHostExecutor>[1], writer: () => void) {
  const dataDir = s.profileDir;
  const profile = { dataDir, ownerId: owner };
  const lsp = createLspSettingsOwner(() => dataDir, s.hostLog, 'host');
  return setupHostSettingsGroups({
    ...setupProfileSettings({
      profile: dataDir, identity: ports.profile,
      check() {
        ports.admission();
        writer();
        if (dataDir !== s.profileDir) throwIpcError('PRECONDITION_FAILED', 'Setup profile unavailable');
      },
      readAppearance: () => appearanceOverrideState(profileSettingPaths(dataDir, owner).appearance),
      updateAppearance: (update, check, publish) => updateAppearanceSettingsAtomic(profile, update, check, publish),
      changed(appearance) {
        s.eventHub.publish({ type: 'appearance_changed', appearance });
        s.eventHub.publish({ type: 'settings_changed', domain: 'appearance', value: appearance });
      },
      browser: () => s.setupBrowser,
      readLsp() {
        const saved = lsp.inspectLspModeSettings();
        if (saved.status !== 'ready') throwIpcError('PRECONDITION_FAILED', 'LSP mode unavailable');
        return saved.sources.enabled === 'default' ? {} : { enabled: saved.value.enabled };
      },
      writeLsp: (enabled, publish) => writeHostLspMode(s, req, grant, enabled, publish),
    }),
    agentResource: agentResourcePortableSettings,
    compaction: compactionPortableSettings,
    gitSafety: gitSafetyPortableSettings,
    modelCatalogOverrides: modelCatalogOverridePortableSettings,
    modelPriceOverrides: modelPriceOverridePortableSettings,
    modelVisibility: modelDisablePortableSettings,
    pluginEnginePrefs: pluginEnginePrefsPortableSettings,
    providerOrder: providerOrderPortableSettings,
    sessionRuntimeFallback: portableOverrideSettings(createSessionRuntimeFallbackSettingsFile(getUserDataDir)),
    silentEncryptedRetry: createSilentEncryptedRetryStore({ getUserDataDir }).silentEncryptedRetryPortableSettings,
    subagentModels: subagentModelPortableSettings,
  });
}

export function hostSetupV8SettingsGroups(s: Pick<SetupProfileServices, 'profileDir'>,
  log: Parameters<typeof createHostGoalSettingsFile>[1], ports: Pick<Parameters<SetupHostExecutor>[0], 'root' | 'admission'>,
  writer: () => void): readonly SetupSettingsGroup[] {
  const dataDir = s.profileDir;
  return setupHostV8SettingsGroups({
    goal: portableOverrideSettings(createHostGoalSettingsFile(dataDir, log)),
    pluginConcurrency: pluginConcurrencyPortableSettings,
    providerFastPolicy: providerFastPolicyPortableSettings,
    sharedGlobalSkills: sharedGlobalSkillsPortableSettings,
  }, () => {
    ports.admission();
    writer();
    if (dataDir !== s.profileDir || path.resolve(getUserDataDir()) !== path.resolve(dataDir)) {
      throwIpcError('PRECONDITION_FAILED', 'Setup profile unavailable');
    }
    if (path.resolve(ownerScopedUserDataPath()) !== path.resolve(ports.root)) {
      throwIpcError('OWNER_CHANGED', 'Active setup settings account changed');
    }
  });
}

export function hostSetupProfileSettingsGroups(
  profileDir: string, log: Parameters<typeof createCollaborationPortableSettings>[1],
): readonly SetupSettingsGroup[] {
  return [
    { id: 'collaboration', settings: createCollaborationPortableSettings(profileDir, log) },
    { id: 'silentStopAutoResume', settings: portableOverrideSettings(createSilentStopAutoResumeSettingsFile(() => profileDir, log)) },
  ];
}

export interface SetupOwnerExecution {
  root: string;
  owner: string;
  admission(): void;
  writer(): void;
}

export function hostSetupOwnerSettingsGroups(execution: SetupOwnerExecution, sources: {
  memory?: MakerMemorySettingsDeps['memorySettings'] | null;
  auxiliary?: Pick<HostAuxiliaryModels, 'migration'> | null;
}): readonly SetupSettingsGroup[] {
  const stillCurrent = () => {
    try {
      execution.admission();
      return true;
    } catch {
      return false;
    }
  };
  const assertWritable = () => {
    execution.admission();
    execution.writer();
  };
  const groups: SetupSettingsGroup[] = [];
  const { memory, auxiliary } = sources;
  if (memory && path.resolve(ownerScopedPath(memory.profileDir, execution.owner)) === path.resolve(execution.root)) {
    const stamp = memory.readOwnerStamp();
    const accountCurrent = () => {
      if (memory.isOwnerBoundaryPending() || stamp.dataOwnerId !== execution.owner ||
        !matchesHostIpcOwnerStamp(stamp, memory.readOwnerStamp())) return false;
      try {
        memory.assertWritable();
        return true;
      } catch {
        return false;
      }
    };
    const canApplyRuntime = () => {
      if (!stillCurrent()) return false;
      try {
        memory.assertWritable();
        return true;
      } catch {
        return false;
      }
    };
    groups.push({ id: 'memory', settings: createSetupMemorySettings({
      ownerRoot: execution.root, ownerId: execution.owner, stillCurrent, canApplyRuntime,
      assertWritable() {
        assertWritable();
        memory.assertWritable();
      },
      captureCodexRuntimeAdmission() {
        const generation = memory.profileHoldGeneration();
        return () => memory.profileHoldGeneration() === generation && accountCurrent();
      },
      getRuntime: () => memory.getRuntime(),
      onChanged: () => memory.onChanged?.(),
    }) });
  }
  if (auxiliary) {
    const assertOwnerRoot = () => {
      if (path.resolve(ownerScopedUserDataPath()) !== path.resolve(execution.root))
        throwIpcError('OWNER_CHANGED', 'Active auxiliary model settings account changed');
    };
    groups.push({ id: 'auxiliaryModels', settings: createSetupAuxiliaryModelSettings({
      readState: () => {
        assertOwnerRoot();
        return auxiliary.migration.readState();
      },
      importSettings: (models, guard) => auxiliary.migration.importSettings(models, {
        ...guard,
        assertWritable() {
          assertWritable();
          assertOwnerRoot();
          guard.assertWritable();
        },
      }),
    }) });
  }
  return groups;
}
