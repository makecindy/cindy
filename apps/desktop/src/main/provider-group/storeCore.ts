import { isPluginGroupProviderId } from '../../shared/pluginGroupIdentity.js';

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { captureProviderManagementScope, withProviderGroupMutation } from './managementScope.js';
import {
  isLocalProviderGroupId, isLocalProviderGroupMemberKey,
  normalizeLocalProviderGroupConfig,
  withLocalProviderGroupAccounts,
  type ProviderGroupConfig,
} from '../../shared/providerGroup.js';


interface ProviderGroupFile {
  groups: Record<string, ProviderGroupConfig>;
  bindingCleanups?: Record<string, ProviderGroupBindingCleanup>;
  reshareCleanups?: Record<string, string>;
}

export interface ProviderGroupBindingCleanup {
  token: string;
  keepMemberKeys: string[] | null;
  at: number;
}

export function createProviderGroupStore(ports: {
  withAvailabilityPolicyMutation: typeof import('../device-link/providerShareAvailabilityPolicy.js').withAvailabilityPolicyMutation;
}) {
const { withAvailabilityPolicyMutation } = ports;


const MAX_GROUPS = 1024;

function normalize(raw: unknown): ProviderGroupFile {
  const source = raw as Partial<ProviderGroupFile> | null;
  const groups = source?.groups;
  const out: Record<string, ProviderGroupConfig> = {};
  for (const [providerId, value] of Object.entries(groups && typeof groups === 'object' && !Array.isArray(groups) ? groups : {})) {
    if (Object.keys(out).length >= MAX_GROUPS) break;
    if (!isLocalProviderGroupId(providerId)) continue;
    const config = normalizeLocalProviderGroupConfig(value, providerId);
    if (config) out[providerId] = config;
  }
  const reshareCleanups: Record<string, string> = {};
  if (source?.reshareCleanups && typeof source.reshareCleanups === 'object' && !Array.isArray(source.reshareCleanups)) {
    for (const [device, token] of Object.entries(source.reshareCleanups)) {
      if (/^share:[A-Za-z0-9_.:-]{1,128}$/.test(device) && typeof token === 'string' && /^[0-9a-f-]{36}$/.test(token)) {
        reshareCleanups[device] = token;
      }
    }
  }
  const bindingCleanups: Record<string, ProviderGroupBindingCleanup> = {};
  if (source?.bindingCleanups && typeof source.bindingCleanups === 'object' && !Array.isArray(source.bindingCleanups)) {
    for (const [providerId, cleanup] of Object.entries(source.bindingCleanups)) {
      if (!isLocalProviderGroupId(providerId) || !cleanup || typeof cleanup !== 'object') continue;
      const { token, keepMemberKeys, at } = cleanup;
      if (typeof token !== 'string' || !/^[0-9a-f-]{36}$/.test(token)) continue;
      if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) continue;
      if (keepMemberKeys !== null && (!Array.isArray(keepMemberKeys)
        || !keepMemberKeys.every((key) => isLocalProviderGroupMemberKey(providerId, key)))) continue;
      bindingCleanups[providerId] = { token, keepMemberKeys, at };
    }
  }
  return {
    groups: out,
    ...(Object.keys(reshareCleanups).length > 0 ? { reshareCleanups } : {}),
    ...(Object.keys(bindingCleanups).length > 0 ? { bindingCleanups } : {}),
  };
}

function sharedDevices(groups: Record<string, ProviderGroupConfig>): Set<string> {
  return new Set(Object.values(groups).flatMap((config) => config.members
    .filter((member) => member.kind === 'share' && member.agentDeviceId)
    .map((member) => member.agentDeviceId!)));
}

const log = desktopMakerLogger.child('provider-group');
const store = createOverrideSettingsFile<ProviderGroupFile>({
  filePath: () => ownerScopedUserDataPath('provider-group-prefs.json'),
  scopeKey: activeOwnerScopeKey,
  defaults: { groups: {} },
  normalize,
  log,
  label: 'provider-group',
  maxBytes: 1024 * 1024,
  preserveUnreadableFile: true,
  logLoadedValue: false,
}); function readProviderGroup(providerId: string): ProviderGroupConfig | null {
  if (!isLocalProviderGroupId(providerId)) return null;
  store.invalidateIfChanged();
  return store.read().groups[providerId] ?? null;
} function listProviderGroups(): Record<string, ProviderGroupConfig> {
  store.invalidateIfChanged();
  return store.read().groups;
}

const groupChangeListeners = new Set<(providerId: string) => void>(); function onProviderGroupChanged(listener: (providerId: string) => void): () => void {
  groupChangeListeners.add(listener);
  return () => { groupChangeListeners.delete(listener); };
}
function notifyProviderGroupChanged(providerId: string): void {
  for (const listener of groupChangeListeners) {
    try { listener(providerId); }
    catch (error) { log.warn('provider group change listener failed', { error: String(error) }); }
  }
} function buildGroupMutationPatch(
  value: ProviderGroupFile,
  providerId: string,
  normalized: ProviderGroupConfig | null,
): Pick<ProviderGroupFile, 'groups' | 'reshareCleanups' | 'bindingCleanups'> {
  const groups = { ...value.groups };
  if (normalized) groups[providerId] = normalized;
  else delete groups[providerId];
  const remaining = sharedDevices(groups);
  const reshareCleanups = { ...value.reshareCleanups };
  for (const device of sharedDevices(value.groups)) {
    if (!remaining.has(device)) reshareCleanups[device] = randomUUID();
  }
  const bindingCleanups = { ...value.bindingCleanups };
  const keep = normalized ? withLocalProviderGroupAccounts(normalized, providerId).members.map(member => member.key) : null;
  const previous = value.groups[providerId];
  if (keep === null || (previous && withLocalProviderGroupAccounts(previous, providerId).members.some(member => !keep.includes(member.key)))) {
    const previousKeep = bindingCleanups[providerId]?.keepMemberKeys;
    bindingCleanups[providerId] = {
      token: randomUUID(),
      keepMemberKeys: previousKeep === null || keep === null
        ? null
        : previousKeep === undefined ? keep : keep.filter((key) => previousKeep.includes(key)),
      at: Date.now(),
    };
  }
  return { groups, reshareCleanups, bindingCleanups };
}

async function writeProviderGroup(
  providerId: string,
  config: unknown,
  expectedConfig?: ProviderGroupConfig | null,
  assertCaller?: () => void,
): Promise<ProviderGroupConfig | null> {
  const assertCurrent = captureProviderManagementScope();
  if (!isLocalProviderGroupId(providerId)) throw new Error('Invalid provider id');
  const normalized = config === null ? null : normalizeLocalProviderGroupConfig(config, providerId);
  if (isPluginGroupProviderId(providerId) && config !== null && !normalized) {
    throwIpcError('INVALID_PARAMS', 'Invalid plugin engine group configuration');
  }
  const expected = expectedConfig === undefined ? undefined : normalizeLocalProviderGroupConfig(expectedConfig, providerId);
  const next = await withAvailabilityPolicyMutation(providerId, () => withProviderGroupMutation(() => store.updateAtomic(({ value }) => {
    assertCurrent();
    assertCaller?.();
    if (expected !== undefined && !isDeepStrictEqual(value.groups[providerId] ?? null, expected)) {
      throwIpcError('PROVIDER_GROUP_CHANGED', 'The provider group changed while it was being edited');
    }
    return buildGroupMutationPatch(value, providerId, normalized);
  })));
  assertCurrent();
  notifyProviderGroupChanged(providerId);
  return next.groups[providerId] ?? null;
} function listProviderGroupBindingCleanups(): Readonly<Record<string, ProviderGroupBindingCleanup>> {
  store.invalidateIfChanged();
  return store.read().bindingCleanups ?? {};
} async function completeProviderGroupBindingCleanup(providerId: string, token: string, assertCaller?: () => void): Promise<void> {
  const assertCurrent = captureProviderManagementScope();
  await store.updateAtomic(({ value }) => {
    assertCurrent();
    assertCaller?.();
    if (value.bindingCleanups?.[providerId]?.token !== token) return {};
    const bindingCleanups = { ...value.bindingCleanups };
    delete bindingCleanups[providerId];
    return { bindingCleanups };
  }, assertCaller ? { assertWritable: assertCaller } : undefined);
  assertCurrent();
} async function updateProviderGroup(
  providerId: string,
  updater: (current: ProviderGroupConfig | null) => ProviderGroupConfig | null | undefined,
): Promise<ProviderGroupConfig | null> {
  const assertCurrent = captureProviderManagementScope();
  if (!isLocalProviderGroupId(providerId)) throw new Error('Invalid provider id');
  let mutated = false;
  const next = await withAvailabilityPolicyMutation(providerId, () => {
    assertCurrent();
    return withProviderGroupMutation(() => store.updateAtomic(({ value }) => {
      assertCurrent();
      const current = value.groups[providerId] ?? null;
      const updated = updater(current);
      if (updated === undefined) return {};
      const normalized = updated === null ? null : normalizeLocalProviderGroupConfig(updated, providerId);
      if (updated !== null && !normalized) throw new Error('Invalid provider group config');
      mutated = true;
      return buildGroupMutationPatch(value, providerId, normalized);
    }));
  });
  assertCurrent();
  if (mutated) notifyProviderGroupChanged(providerId);
  return next.groups[providerId] ?? null;
} function listProviderGroupReshareCleanups(): Readonly<Record<string, string>> {
  store.invalidateIfChanged();
  return store.read().reshareCleanups ?? {};
} async function completeProviderGroupReshareCleanup(agentDeviceId: string, token: string): Promise<void> {
  const assertCurrent = captureProviderManagementScope();
  await withProviderGroupMutation(() => store.updateAtomic(({ value }) => {
    assertCurrent();
    if (value.reshareCleanups?.[agentDeviceId] !== token) return {};
    const reshareCleanups = { ...value.reshareCleanups };
    delete reshareCleanups[agentDeviceId];
    return { reshareCleanups };
  }));
  assertCurrent();
} const __testing = { normalize };
return { readProviderGroup, listProviderGroups, onProviderGroupChanged, notifyProviderGroupChanged, writeProviderGroup, listProviderGroupBindingCleanups, completeProviderGroupBindingCleanup, updateProviderGroup, listProviderGroupReshareCleanups, completeProviderGroupReshareCleanup, __testing };
}
