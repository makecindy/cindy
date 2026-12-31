import os from 'node:os';

import {
  AGENT_RESOURCE_LIMIT_KEYS,
  MAX_CONCURRENT_COMMANDS_CAP,
  UNLIMITED_AGENT_RESOURCES,
  balancedAgentResources,
  sameAgentResourceLimits,
  type AgentResourceLimits,
} from '../../shared/agentResourcePresets.js';
import { validateAdditionalSettingsOverrides } from '../../shared/settingsEditableCatalog.js';

import { userDataPath } from '../userDataPath.js';

import { desktopMakerLogger } from './logger-adapter.js';
import {
  completeSavedTogether,
  createOverrideSettingsFile,
  portableOverrideSettings,
  type OverrideSettingsState,
} from './override-settings-file.js';

import { inspectSettingsFile, isSettingBoolean, isSettingNumber, validateOptionalSettingsFields } from './settings-inspection.js';

const log = desktopMakerLogger.child('agent-resource-settings-store');

export function inspectAgentResourceSettings() {
  return inspectSettingsFile({ filePath: settingsFilePath, defaults: DEFAULTS, normalize,
    validate: (raw) => validateOptionalSettingsFields(raw, {
      maxConcurrentCommands: isSettingNumber,
      processPriority: (value) => value === 'normal' || value === 'low' || value === 'lowest',
      capToolchainThreads: isSettingBoolean,
      maxDelegationDepth: isSettingNumber,
    }),
    complete: (raw) => completeSavedTogether<AgentResourceSettings>(raw, AGENT_RESOURCE_LIMIT_KEYS, UNLIMITED_AGENT_RESOURCES),
  });
}

export type AgentProcessPriority = AgentResourceLimits['processPriority'];

export interface AgentResourceSettings {
  maxConcurrentCommands: number;
  processPriority: AgentProcessPriority;
  capToolchainThreads: boolean;
  maxDelegationDepth: number;
  saveWhenPowerIsShort: boolean;
}

const DEFAULTS: AgentResourceSettings = {
  ...balancedAgentResources(os.availableParallelism()),
  maxDelegationDepth: 4,
  saveWhenPowerIsShort: true,
};

export function agentResourceSettingsDefaults(): AgentResourceSettings {
  return { ...DEFAULTS };
}

export function isBalancedAgentResources(settings: Partial<AgentResourceLimits>): boolean {
  return sameAgentResourceLimits(settings, DEFAULTS);
}

export { MAX_CONCURRENT_COMMANDS_CAP };
export const MAX_DELEGATION_DEPTH_CAP = 16;

function settingsFilePath(): string {
  return userDataPath('agent-resource-settings.json');
}

function normalize(raw: unknown): AgentResourceSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULTS };
  const r = raw as Record<string, unknown>;
  return {
    maxConcurrentCommands:
      typeof r.maxConcurrentCommands === 'number' && Number.isFinite(r.maxConcurrentCommands)
        ? clampInt(r.maxConcurrentCommands, 0, MAX_CONCURRENT_COMMANDS_CAP)
        : DEFAULTS.maxConcurrentCommands,
    processPriority:
      r.processPriority === 'normal' || r.processPriority === 'low' || r.processPriority === 'lowest'
        ? r.processPriority
        : DEFAULTS.processPriority,
    capToolchainThreads:
      typeof r.capToolchainThreads === 'boolean' ? r.capToolchainThreads : DEFAULTS.capToolchainThreads,
    maxDelegationDepth:
      typeof r.maxDelegationDepth === 'number'
      && Number.isFinite(r.maxDelegationDepth)
      && Number.isInteger(r.maxDelegationDepth)
      && r.maxDelegationDepth >= 0
        ? clampInt(r.maxDelegationDepth, 0, MAX_DELEGATION_DEPTH_CAP)
        : DEFAULTS.maxDelegationDepth,
    saveWhenPowerIsShort: r.saveWhenPowerIsShort !== false,
  };
}

function clampInt(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.floor(v)));
}

const store = createOverrideSettingsFile<AgentResourceSettings>({
  validateOverrides: raw => validateAdditionalSettingsOverrides('agentResource', raw),
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'agent-resource',
  savedTogether: { keys: AGENT_RESOURCE_LIMIT_KEYS, whenMissing: UNLIMITED_AGENT_RESOURCES },
});

export function readAgentResourceSettings(): AgentResourceSettings {
  store.invalidateIfChanged();
  return store.read();
}

export function readAgentResourceSettingsState(): OverrideSettingsState<AgentResourceSettings> {
  store.invalidateIfChanged();
  return store.readState();
}

export function writeAgentResourceSetting<K extends keyof AgentResourceSettings>(
  key: K,
  value: AgentResourceSettings[K],
  options?: { repairMalformedFile?: boolean },
): void {
  store.invalidateIfChanged();
  store.writePatch({ [key]: value } as Partial<AgentResourceSettings>, options);
  log.info('agent resource setting written', { key, value });
}

export function resetAgentResourceSettings(): AgentResourceSettings {
  return store.reset();
}

export const __testing = { normalize };

export const agentResourcePortableSettings = portableOverrideSettings(store);
export function getAgentResourceSettingsStore() { return store; }
