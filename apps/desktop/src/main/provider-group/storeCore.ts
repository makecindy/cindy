
/**
 * 供应商组设置：按账号存在本机(`provider-group-prefs.json`)，不同步到其他电脑。
 * 组只是「这台电脑上这个供应商」的一项设置，没有账号级的组(docs/product-rules/provider-groups.md §3)。
 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { captureProviderManagementScope, withProviderGroupMutation } from './managementScope.js';
import {
  isProviderGroupProviderId,
  normalizeProviderGroupConfig,
  withLocalProviderGroupAccounts,
  type ProviderGroupConfig,
} from '../../shared/providerGroup.js';


interface ProviderGroupFile {
  groups: Record<string, ProviderGroupConfig>;
  /** 组修改已提交但绑定可能尚未解除；重新加入也不能撤销这次清理。 */
  bindingCleanups?: Record<string, ProviderGroupBindingCleanup>;
  /** 分享来的电脑离开全部组后，等空名单确认再删除；代次防止迟到确认吞掉再次移出的清理。 */
  reshareCleanups?: Record<string, string>;
}

export interface ProviderGroupBindingCleanup {
  token: string;
  /** 多次移出取交集，null 表示整组删除；不能被后续重新加入覆盖。 */
  keepMemberKeys: string[] | null;
  at: number;
}

export function createProviderGroupStore(ports: {
  withAvailabilityPolicyMutation: typeof import('../device-link/providerShareAvailabilityPolicy.js').withAvailabilityPolicyMutation;
}) {
const { withAvailabilityPolicyMutation } = ports;


/** 防止损坏文件无限膨胀的存储边界，远高于实际用量。 */
const MAX_GROUPS = 1024;

function normalize(raw: unknown): ProviderGroupFile {
  const source = raw as Partial<ProviderGroupFile> | null;
  const groups = source?.groups;
  const out: Record<string, ProviderGroupConfig> = {};
  for (const [providerId, value] of Object.entries(groups && typeof groups === 'object' && !Array.isArray(groups) ? groups : {})) {
    if (Object.keys(out).length >= MAX_GROUPS) break;
    if (!isProviderGroupProviderId(providerId)) continue;
    const config = normalizeProviderGroupConfig(value, providerId);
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
      if (!isProviderGroupProviderId(providerId) || !cleanup || typeof cleanup !== 'object') continue;
      const { token, keepMemberKeys, at } = cleanup;
      if (typeof token !== 'string' || !/^[0-9a-f-]{36}$/.test(token)) continue;
      if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) continue;
      if (keepMemberKeys !== null && (!Array.isArray(keepMemberKeys)
        || !keepMemberKeys.every((key) => typeof key === 'string' && /^[A-Za-z0-9_.:-]{1,300}$/.test(key)))) continue;
      bindingCleanups[providerId] = { token, keepMemberKeys, at };
    }
  }
  return {
    groups: out,
    ...(Object.keys(reshareCleanups).length > 0 ? { reshareCleanups } : {}),
    ...(Object.keys(bindingCleanups).length > 0 ? { bindingCleanups } : {}),
  };
}

/** 同一分享可能同时加入几个组；最后一个引用移出时才清空这台电脑的转分享名单。 */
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
  if (!isProviderGroupProviderId(providerId)) return null;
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
} async function writeProviderGroup(
  providerId: string,
  config: unknown,
  expectedConfig?: ProviderGroupConfig | null,
  assertCaller?: () => void,
): Promise<ProviderGroupConfig | null> {
  const assertCurrent = captureProviderManagementScope();
  if (!isProviderGroupProviderId(providerId)) throw new Error('Invalid provider id');
  const normalized = config === null ? null : normalizeProviderGroupConfig(config, providerId);
  const expected = expectedConfig === undefined ? undefined : normalizeProviderGroupConfig(expectedConfig, providerId);
  const next = await withAvailabilityPolicyMutation(providerId, () => withProviderGroupMutation(() => store.updateAtomic(({ value }) => {
    assertCurrent();
    assertCaller?.();
    // 必须在已有跨进程写锁内重读并比较，不能在等待目录或写锁前检查后再无条件覆盖。
    if (expected !== undefined && !isDeepStrictEqual(value.groups[providerId] ?? null, expected)) {
      throwIpcError('PROVIDER_GROUP_CHANGED', 'The provider group changed while it was being edited');
    }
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
    // 与移出组同一把锁、同一次原子替换：崩溃、离线、重新加入都不能丢掉清空旧同意的意图。
    return { groups, reshareCleanups, bindingCleanups };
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
  if (!isProviderGroupProviderId(providerId)) throw new Error('Invalid provider id');
  const next = await withAvailabilityPolicyMutation(providerId, () => store.updateAtomic(({ value }) => {
    const current = value.groups[providerId] ?? null;
    const updated = updater(current);
    if (updated === undefined) return {};
    const normalized = updated === null ? null : normalizeProviderGroupConfig(updated, providerId);
    if (updated !== null && !normalized) throw new Error('Invalid provider group config');
    const groups = { ...value.groups };
    if (normalized) groups[providerId] = normalized;
    else delete groups[providerId];
    const remaining = sharedDevices(groups);
    const reshareCleanups = { ...value.reshareCleanups };
    for (const device of sharedDevices(value.groups)) {
      if (!remaining.has(device)) reshareCleanups[device] = randomUUID();
    }
    return { groups, reshareCleanups };
  }));
  notifyProviderGroupChanged(providerId);
  return next.groups[providerId] ?? null;
} function listProviderGroupReshareCleanups(): Readonly<Record<string, string>> {
  store.invalidateIfChanged();
  return store.read().reshareCleanups ?? {};
} async function completeProviderGroupReshareCleanup(agentDeviceId: string, token: string): Promise<void> {
  await store.updateAtomic(({ value }) => {
    if (value.reshareCleanups?.[agentDeviceId] !== token) return {};
    const reshareCleanups = { ...value.reshareCleanups };
    delete reshareCleanups[agentDeviceId];
    return { reshareCleanups };
  });
} const __testing = { normalize };
return { readProviderGroup, listProviderGroups, onProviderGroupChanged, writeProviderGroup, listProviderGroupBindingCleanups, completeProviderGroupBindingCleanup, updateProviderGroup, listProviderGroupReshareCleanups, completeProviderGroupReshareCleanup, __testing };
}
