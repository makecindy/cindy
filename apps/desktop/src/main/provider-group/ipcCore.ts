import { isPluginGroupProviderId, isPluginGroupSwitchMemberKey } from '../../shared/pluginGroupIdentity.js';
import { DEFAULT_ROUTE_STRATEGY, knownRouteStrategy } from '../../shared/routeStrategy.js';
import type { ProviderView } from '@cindy/model-providers';
import { getProviderRouteCredentialRevision, isProviderRouteMutationInProgress } from '../maker-host/provider-route.js';
import type { refreshSubscriptionPool } from '../subscription-accounts/runtime.js';
import { openAiAccountGroupKind, type OpenAiGroupAccount, type OpenAiGroupAccountDetail, type OpenAiGroupApiAgent, type OpenAiGroupProbeResult } from '../../shared/openAiAccountGroup.js';
import {
  PROVIDER_GROUP_DEFAULT_LIMIT,
  PROVIDER_GROUP_DEFAULT_WEIGHT,
  PROVIDER_GROUP_MAX_WEIGHT,
  PROVIDER_GROUP_MAX_LIMIT,
  PROVIDER_GROUP_STORAGE_MEMBER_CAP,
  isProviderGroupProviderId,
  isLocalProviderGroupId, normalizeLocalProviderGroupConfig,
  publicProviderGroupConfig,
  withLocalProviderGroupAccounts,
  normalizeProviderGroupConfig,
  parseProviderGroupDisplayRead,
  type ProviderGroupCommand,
  type ProviderGroupLocalCommand,
  type ProviderGroupConfig,
  type ProviderGroupRebalanceSuggestion,
  type ProviderGroupReshareSummary,
  type ProviderGroupSessionGroup,
  type ProviderGroupDisplayRead,
  type ProviderGroupView,
} from '../../shared/providerGroup.js';
import { isProviderManagementRequest } from '../../shared/providerManagement.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { ProviderGroupDirectory } from './directory.js';
import type { ProviderGroupRouter } from './router.js';
import { captureProviderManagementScope } from './managementScope.js';
import { selectOpenAiGroupProbe } from './openAiAccountProjection.js';
import type { mergeOpenAiPoolConnections, migrateLegacyOpenAiPool } from '../subscription-accounts/openAiPoolMerge.js';
import { apiKeyMemberForConnection, apiKeyPoolMembers, migratedLocalAccountGroup } from '../subscription-accounts/apiKeyMembers.js';

const accountMergesInFlight = new Set<string>();

export interface ProviderGroupCommandDeps {
  listLocalAccounts?(): Promise<ProviderView[]>;
  probeAccount?(id: string, agent?: OpenAiGroupApiAgent): Promise<OpenAiGroupProbeResult>;
  refreshAccountQuota?: typeof refreshSubscriptionPool;
  accountResult?(provider: ProviderView): Pick<OpenAiGroupAccount, 'checks'>;
  mergeLocalAccounts?: typeof mergeOpenAiPoolConnections;
  migrateLocalAccounts?: typeof migrateLegacyOpenAiPool;
  syncFastPolicy?(providerId: string): Promise<void>;
  fastPolicyPending?(providerId: string): boolean;
  router: ProviderGroupRouter;
  directory: ProviderGroupDirectory;
  readGroup(providerId: string): ProviderGroupConfig | null;
  writeGroup(providerId: string, config: unknown, expectedConfig?: ProviderGroupConfig | null): Promise<ProviderGroupConfig | null>;
  pruneBindings(providerId: string, keep: ReadonlySet<string> | null): Promise<void>;
  ownerKey(): string;
  remoteView(deviceId: string, providerId: string, display?: ProviderGroupDisplayRead): Promise<ProviderGroupView>;
  localDeviceId(): string | null;
  listGroups(): Record<string, ProviderGroupConfig>;
  sessionGroup(sessionId: string): Promise<ProviderGroupSessionGroup>;
  rebalanceSuggestion(sessionId: string): Promise<ProviderGroupRebalanceSuggestion>;
  rebalanceDecision(sessionId: string, memberKey: string, remember: boolean, clientId?: string): Promise<boolean>;
  rebalancePreference(sessionId: string, enabled: boolean): Promise<boolean>;
  changed(providerId: string): void;
  reshare?: {
    summary(providerId: string, agentDeviceId: string): ProviderGroupReshareSummary | null;
    refreshIfStale(): void;
  };
  allowsRepairWrites?(): boolean;
}

function withReshare(deps: ProviderGroupCommandDeps, view: ProviderGroupView): ProviderGroupView {
  if (isPluginGroupProviderId(view.providerId)) return view;
  if (deps.fastPolicyPending?.(view.providerId)) view = { ...view, fastPolicyPending: true };
  const reshare = deps.reshare;
  if (!reshare || !view.config) return view;
  if (deps.allowsRepairWrites?.() !== false) reshare.refreshIfStale();
  const members = view.config.members;
  return {
    ...view,
    members: view.members.map((status) => {
      const member = members.find((m) => m.key === status.key);
      if (member?.kind !== 'share' || !member.agentDeviceId) return status;
      const summary = reshare.summary(view.providerId, member.agentDeviceId);
      return summary ? { ...status, reshare: summary } : status;
    }),
  };
}

const REMOTE_DEVICE_ID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MEMBER_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,300}$/;

export function parseProviderGroupCommand(raw: unknown): ProviderGroupCommand {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throwIpcError('INVALID_PARAMS', 'command required');
  const value = raw as Record<string, unknown>;
  if (value.action === 'remote-manage') {
    if (typeof value.deviceId !== 'string' || !REMOTE_DEVICE_ID_PATTERN.test(value.deviceId)
      || !isProviderManagementRequest(value.request) || !value.request.command
      || typeof value.request.command !== 'object' || Array.isArray(value.request.command)) {
      throwIpcError('INVALID_PARAMS', 'Invalid remote provider management command');
    }
    if (value.request.action === 'manage-group' && isPluginGroupProviderId(value.request.command.providerId)) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Plugin engine groups are local computer groups');
    }
    return { action: 'remote-manage', deviceId: value.deviceId, request: value.request };
  }
  if (value.action === 'list') return { action: 'list', ...(value.includeKeyChecks === true ? { includeKeyChecks: true } : {}) };
  if (value.action === 'session-group') {
    if (typeof value.sessionId !== 'string' || !SESSION_ID_PATTERN.test(value.sessionId)) {
      throwIpcError('INVALID_PARAMS', 'sessionId required');
    }
    return { action: 'session-group', sessionId: value.sessionId as string };
  }
  if (value.action === 'rebalance-suggestion' || value.action === 'rebalance-decision' || value.action === 'rebalance-preference') {
    if (typeof value.sessionId !== 'string' || !SESSION_ID_PATTERN.test(value.sessionId)) {
      throwIpcError('INVALID_PARAMS', 'sessionId required');
    }
    const sessionId = value.sessionId as string;
    if (value.action === 'rebalance-suggestion') return { action: 'rebalance-suggestion', sessionId };
    if (value.action === 'rebalance-preference') {
      if (typeof value.enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled must be boolean');
      return { action: 'rebalance-preference', sessionId, enabled: value.enabled };
    }
    if (typeof value.memberKey !== 'string' || (!MEMBER_KEY_PATTERN.test(value.memberKey) && !(value.remember === false && value.clientId === undefined && isPluginGroupSwitchMemberKey(value.memberKey))) || typeof value.remember !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'memberKey and remember required');
    }
    if (value.clientId !== undefined && (typeof value.clientId !== 'string' || !SESSION_ID_PATTERN.test(value.clientId))) {
      throwIpcError('INVALID_PARAMS', 'invalid clientId');
    }
    return { action: 'rebalance-decision', sessionId, memberKey: value.memberKey as string, remember: value.remember as boolean,
      ...(typeof value.clientId === 'string' ? { clientId: value.clientId } : {}) };
  }
  if (!isLocalProviderGroupId(value.providerId)) throwIpcError('INVALID_PARAMS', 'providerId required');
  if (isPluginGroupProviderId(value.providerId) && !['get', 'candidates', 'save', 'save-if-current', 'delete', 'delete-if-current'].includes(String(value.action))) {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Plugin engine groups are local computer groups');
  }
  const providerId = value.providerId as string;
  switch (value.action) {
    case 'get':
    case 'candidates':
    case 'delete':
    case 'account-list':
    case 'account-detail':
      return { action: value.action, providerId };
    case 'account-merge':
      if (!isProviderGroupProviderId(value.targetProviderId)) throwIpcError('INVALID_PARAMS', 'targetProviderId required');
      return { action: value.action, providerId, targetProviderId: value.targetProviderId };
    case 'account-remove':
    case 'account-quota':
      if (!isProviderGroupProviderId(value.accountId)) throwIpcError('INVALID_PARAMS', 'accountId required');
      return { action: value.action, providerId, accountId: value.accountId };
    case 'account-test':
      if (!isProviderGroupProviderId(value.accountId) || (value.agent !== undefined && value.agent !== 'codex' && value.agent !== 'pi')) {
        throwIpcError('INVALID_PARAMS', 'Invalid account test');
      }
      return { action: value.action, providerId, accountId: value.accountId, ...(value.agent ? { agent: value.agent } : {}) };
    case 'account-allocation': {
      const expectedConfig = normalizeProviderGroupConfig(value.expectedConfig, providerId);
      const edit = value.edit as Record<string, unknown> | undefined;
      if (!expectedConfig?.localAccountIds?.length || !edit || typeof edit !== 'object' || Array.isArray(edit)) {
        throwIpcError('INVALID_PARAMS', 'Mixed group allocation snapshot required');
      }
      if (Object.keys(edit).length === 1 && Object.hasOwn(edit, 'strategy')) {
        const strategy = knownRouteStrategy(edit.strategy);
        if (strategy) return { action: value.action, providerId, expectedConfig, edit: { strategy } };
      }
      if (Object.keys(edit).length === 2 && isProviderGroupProviderId(edit.accountId)) {
        const { accountId, weight, limit, paused } = edit;
        if (typeof weight === 'number' && Number.isInteger(weight) && weight >= 1 && weight <= PROVIDER_GROUP_MAX_WEIGHT) {
          return { action: value.action, providerId, expectedConfig, edit: { accountId, weight } };
        }
        if (limit === null || (typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= PROVIDER_GROUP_MAX_LIMIT)) {
          return { action: value.action, providerId, expectedConfig, edit: { accountId, limit } };
        }
        if (typeof paused === 'boolean') return { action: value.action, providerId, expectedConfig, edit: { accountId, paused } };
      }
      if (Object.keys(edit).length === 1 && Array.isArray(edit.order) && edit.order.length <= PROVIDER_GROUP_STORAGE_MEMBER_CAP
        && edit.order.every(isProviderGroupProviderId) && new Set(edit.order).size === edit.order.length) {
        return { action: value.action, providerId, expectedConfig, edit: { order: edit.order } };
      }
      return throwIpcError('INVALID_PARAMS', 'Invalid mixed group allocation edit');
    }
    case 'remote-view': {
      if (typeof value.deviceId !== 'string' || !REMOTE_DEVICE_ID_PATTERN.test(value.deviceId)) {
        throwIpcError('INVALID_PARAMS', 'deviceId required');
      }
      return { action: 'remote-view', providerId, deviceId: value.deviceId as string,
        ...(value.display !== undefined ? { display: parseProviderGroupDisplayRead(value.display) } : {}) };
    }
    case 'save': {
      if (!value.config || typeof value.config !== 'object') throwIpcError('INVALID_PARAMS', 'config required');
      return { action: 'save', providerId, config: value.config as ProviderGroupConfig };
    }
    case 'save-if-current':
    case 'delete-if-current': {
      const expectedConfig = normalizeLocalProviderGroupConfig(value.expectedConfig, providerId);
      if (value.expectedConfig !== null && !expectedConfig) {
        throwIpcError('INVALID_PARAMS', 'expectedConfig must be a group snapshot or null');
      }
      if (value.action === 'delete-if-current') return { action: value.action, providerId, expectedConfig };
      if (!value.config || typeof value.config !== 'object' || Array.isArray(value.config)) {
        throwIpcError('INVALID_PARAMS', 'config required');
      }
      return { action: value.action, providerId, config: value.config as ProviderGroupConfig, expectedConfig };
    }
    default:
      throwIpcError('INVALID_PARAMS', 'unknown provider group action');
  }
}

export const PROVIDER_GROUP_REACHABILITY_CHECK_TIMEOUT_MS = 3_000;

function readsCatalog(
  directory: Pick<ProviderGroupDirectory, 'readDeviceCatalog'>,
  agentDeviceId: string,
): Promise<boolean | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    directory.readDeviceCatalog(agentDeviceId).then(() => true, () => false),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), PROVIDER_GROUP_REACHABILITY_CHECK_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

export async function markMembersUnreachableHere(
  view: ProviderGroupView,
  directory: Pick<ProviderGroupDirectory, 'readDeviceCatalog'>,
  selfDeviceId: string | null,
): Promise<ProviderGroupView> {
  if (!view.config || !selfDeviceId) return view;
  const usable = new Set(view.members.filter((m) => m.state === 'available' || m.state === 'full').map((m) => m.key));
  const direct = view.config.members.filter((m) =>
    (m.kind === 'device' || m.kind === 'share') && usable.has(m.key) && m.agentDeviceId !== null && m.agentDeviceId !== selfDeviceId);
  if (direct.length === 0) return view;
  const reads = await Promise.all(direct.map(async (m) => ({ key: m.key, ok: await readsCatalog(directory, m.agentDeviceId!) })));
  const unreachable = new Set(reads.filter((r) => r.ok === false).map((r) => r.key));
  if (unreachable.size === 0) return view;
  return {
    ...view,
    members: view.members.map((m) => (unreachable.has(m.key) ? { ...m, unreachableHere: true } : m)),
  };
}

export async function executeProviderGroupCommand(deps: ProviderGroupCommandDeps, command: ProviderGroupLocalCommand) {
  const assertCurrent = captureProviderManagementScope(deps.ownerKey);
  const result = await runProviderGroupCommand(deps, command, assertCurrent);
  assertCurrent();
  return result;
}

async function readAccountDirectory(deps: ProviderGroupCommandDeps) {
  const views = [...new Map((await deps.listLocalAccounts?.() ?? []).map(view => [view.id, view])).values()];
  return { views, groups: deps.listGroups() };
}

function accountDirectory(deps: ProviderGroupCommandDeps, groupId: string,
  { views, groups }: Awaited<ReturnType<typeof readAccountDirectory>>): OpenAiGroupAccount[] {
  const group = views.find(view => view.id === groupId && !view.subscriptionPoolAlias);
  const groupKind = group && openAiAccountGroupKind(group);
  if (!groupKind) return [];
  const config = Object.hasOwn(groups, groupId) ? groups[groupId] : null;
  const canonical = deps.mergeLocalAccounts ? apiKeyPoolMembers(groupId) : [];
  const included = new Set([groupId, ...config?.localAccountIds ?? [], ...canonical.map(member => member.connectionId)]);
  const list = views.flatMap((view): OpenAiGroupAccount[] => {
    const kind = openAiAccountGroupKind(view);
    if (!kind || view.subscriptionPoolAlias) return [];
    const connected = view.connected && !view.suspended && !view.removed
      && (kind === 'subscription' || selectOpenAiGroupProbe(view) !== undefined);
    if (!connected && !included.has(view.id)) return [];
    const canonicalGroup = deps.mergeLocalAccounts ? apiKeyMemberForConnection(view.id)?.providerId : undefined;
    const otherGroup = Object.entries(groups).find(([id, candidate]) => id !== groupId
      && candidate.localAccountIds?.length && (id === view.id || candidate.localAccountIds.includes(view.id)));
    const other = canonicalGroup && canonicalGroup !== view.id && canonicalGroup !== groupId ? canonicalGroup : otherGroup?.[0];
    return [{ id: view.id, name: view.name, kind, included: included.has(view.id), connected,
      ...(other ? { groupName: views.find(candidate => candidate.id === other)?.name ?? other } : {}),
      ...(connected && !included.has(view.id) && kind !== groupKind
        && (!deps.mergeLocalAccounts || (groupId !== 'openai' && (!canonicalGroup || canonicalGroup === view.id)))
        && !groups[view.id]?.localAccountIds?.includes(groupId) ? { mergeTarget: true as const } : {}),
      ...(kind === 'apiKey' ? deps.accountResult?.(view) : {}) }];
  });
  for (const id of config?.localAccountIds ?? []) {
    if (!list.some(account => account.id === id)) list.push({ id, name: id, kind: 'apiKey', included: true, connected: false });
  }
  return list;
}

async function accountDetail(deps: ProviderGroupCommandDeps, providerId: string): Promise<OpenAiGroupAccountDetail> {
  const directory = await readAccountDirectory(deps);
  const { groups, views } = directory;
  if (deps.migrateLocalAccounts && deps.allowsRepairWrites?.() !== false) {
    const legacy = Object.entries(groups).filter(([id, config]) => config.localAccountIds?.length
      && !migratedLocalAccountGroup(id) && (id === providerId || config.localAccountIds.includes(providerId)));
    for (const [id, config] of legacy) await deps.migrateLocalAccounts(id, config);
  }
  const accounts = accountDirectory(deps, providerId, directory);
  if (accounts.length === 0) return { accounts };
  const own = groups[providerId];
  if (own?.localAccountIds?.length && (!deps.migrateLocalAccounts || !migratedLocalAccountGroup(providerId))) {
    return { accounts, group: { providerId, config: own, members: accounts.filter(account => account.included) } };
  }
  const targets = views.filter(view => !view.subscriptionPoolAlias && openAiAccountGroupKind(view)
    && groups[view.id]?.localAccountIds?.includes(providerId));
  if (targets.length !== 1) return { accounts, ...(targets.length > 1 ? {
    targets: targets.map(({ id, name }) => ({ id, name })),
  } : {}) };
  const id = targets[0]!.id;
  return { accounts, group: { providerId: id, config: groups[id]!,
    members: accountDirectory(deps, id, directory).filter(account => account.included) } };
}

async function runProviderGroupCommand(
  deps: ProviderGroupCommandDeps,
  command: ProviderGroupLocalCommand,
  assertCurrent: () => void,
) {
  if (command.action === 'list') return deps.listGroups();
  if (command.action === 'session-group') return deps.sessionGroup(command.sessionId);
  if (command.action === 'rebalance-suggestion') return deps.rebalanceSuggestion(command.sessionId);
  if (command.action === 'rebalance-preference') {
    return { ok: await deps.rebalancePreference(command.sessionId, command.enabled) };
  }
  if (command.action === 'rebalance-decision') {
    return { ok: await deps.rebalanceDecision(command.sessionId, command.memberKey, command.remember, command.clientId) };
  }
  const { providerId } = command;
  switch (command.action) {
    case 'account-list':
      return accountDirectory(deps, providerId, await readAccountDirectory(deps));
    case 'account-detail':
      return accountDetail(deps, providerId);
    case 'account-quota': {
      const accounts = accountDirectory(deps, providerId, await readAccountDirectory(deps));
      assertCurrent();
      const account = accounts.find(item => item.id === command.accountId);
      if (!account?.included || account.kind !== 'subscription' || !deps.refreshAccountQuota) {
        throwIpcError('PRECONDITION_FAILED', 'Subscription account unavailable');
      }
      const view = await deps.refreshAccountQuota(account.id, true);
      return view.accounts.map(({ id, identity, usage }) => ({ id, identity, usage }));
    }
    case 'account-merge': {
      const { targetProviderId } = command;
      const readMergePair = async () => {
        const accounts = accountDirectory(deps, targetProviderId, await readAccountDirectory(deps));
        assertCurrent();
        const target = accounts.find(account => account.id === targetProviderId);
        const source = accounts.find(account => account.id === providerId);
        const prior = deps.readGroup(targetProviderId);
        if (providerId === 'openai' || !target?.connected || !source?.connected || source.included || source.kind === target.kind
          || deps.readGroup(providerId)?.localAccountIds?.includes(targetProviderId)) {
          throwIpcError('PRECONDITION_FAILED', 'Providers cannot be merged');
        }
        const memberCount = prior ? prior.members.length + (prior.localAccountIds?.length ?? 0)
          + Number(!prior.members.some(member => member.kind === 'local')) : 1;
        if (memberCount >= PROVIDER_GROUP_STORAGE_MEMBER_CAP) {
          throwIpcError('PRECONDITION_FAILED', 'Account group is full');
        }
        return { source, target, prior };
      };
      const { source, target, prior } = await readMergePair();
      if (!deps.probeAccount) throwIpcError('PRECONDITION_FAILED', 'Account unavailable for testing');
      const pair = JSON.stringify([deps.ownerKey(), ...[providerId, targetProviderId].sort()]);
      if (accountMergesInFlight.has(pair)) throwIpcError('PRECONDITION_FAILED', 'Provider merge already in progress');
      accountMergesInFlight.add(pair);
      try {
        const keyId = source.kind === 'apiKey' ? providerId : targetProviderId;
        const revision = getProviderRouteCredentialRevision(keyId);
        const assertMergeCurrent = () => {
          assertCurrent();
          if (isProviderRouteMutationInProgress(keyId) || getProviderRouteCredentialRevision(keyId) !== revision) {
            throwIpcError('PRECONDITION_FAILED', 'The API key changed during provider management');
          }
        };
        assertMergeCurrent();
        const test = await deps.probeAccount(keyId);
        assertMergeCurrent();
        if (!test.ok && !(test.code === 'QUOTA_EXCEEDED' && test.billingCode)) return test;
        const latest = await readMergePair();
        assertMergeCurrent();
        if (latest.source.kind !== source.kind || latest.target.kind !== target.kind) {
          throwIpcError('PRECONDITION_FAILED', 'Providers changed during account merge');
        }
        const merged = test.ok ? test : { ok: true, probe: test };
        if (deps.mergeLocalAccounts) {
          await deps.mergeLocalAccounts(providerId, targetProviderId, assertMergeCurrent);
          assertCurrent();
          deps.changed(targetProviderId);
          return merged;
        }
        const existing = prior ?? { strategy: DEFAULT_ROUTE_STRATEGY, autoSwitch: true, members: [{
          key: 'local', kind: 'local', agentDeviceId: null, providerId: targetProviderId,
          limit: PROVIDER_GROUP_DEFAULT_LIMIT, weight: PROVIDER_GROUP_DEFAULT_WEIGHT, paused: false,
        }] };
        assertMergeCurrent();
        const written = await deps.writeGroup(targetProviderId, { ...existing, localAccountIds: [...prior?.localAccountIds ?? [], providerId] }, prior);
        assertCurrent();
        if (!written) throwIpcError('PROVIDER_GROUP_CHANGED', 'The provider group changed while it was being edited');
        deps.changed(targetProviderId);
        return merged;
      } finally {
        accountMergesInFlight.delete(pair);
      }
    }
    case 'account-allocation': {
      const { edit, expectedConfig } = command;
      const accountIds = expectedConfig.localAccountIds;
      if (!accountIds?.length) throwIpcError('PRECONDITION_FAILED', 'Mixed account group unavailable');
      const ids = new Set([providerId, ...accountIds]);
      const settings = expectedConfig.localAccountSettings;
      let next: ProviderGroupConfig;
      if ('strategy' in edit) {
        next = { ...expectedConfig, strategy: edit.strategy };
      } else if ('accountId' in edit) {
        if (!ids.has(edit.accountId)) throwIpcError('PRECONDITION_FAILED', 'Account is not in this group');
        const id = edit.accountId;
        const memberSettings = 'weight' in edit ? { weights: { ...settings?.weights, [id]: edit.weight } }
          : 'limit' in edit ? { limits: { ...settings?.limits, [id]: edit.limit } }
            : { paused: edit.paused ? [...new Set([...settings?.paused ?? [], id])]
                : settings?.paused?.filter(accountId => accountId !== id) };
        next = { ...expectedConfig, localAccountSettings: { ...settings, ...memberSettings } };
      } else {
        if (edit.order.length !== ids.size || new Set(edit.order).size !== ids.size || edit.order.some(id => !ids.has(id))) {
          throwIpcError('PRECONDITION_FAILED', 'Order must match the current group accounts');
        }
        next = { ...expectedConfig, localAccountSettings: { ...settings, order: edit.order } };
      }
      const written = await deps.writeGroup(providerId, next, expectedConfig);
      assertCurrent();
      if (!written) throwIpcError('PROVIDER_GROUP_CHANGED', 'The provider group changed while it was being edited');
      deps.changed(providerId);
      return written;
    }
    case 'account-test':
    case 'account-remove': {
      const id = command.accountId;
      const member = command.action === 'account-test' && deps.mergeLocalAccounts ? apiKeyMemberForConnection(id) : undefined;
      if (member?.providerId === providerId && deps.probeAccount) {
        const result = await deps.probeAccount(id, command.action === 'account-test' ? command.agent : undefined);
        assertCurrent();
        return result;
      }
      const accounts = accountDirectory(deps, providerId, await readAccountDirectory(deps));
      assertCurrent();
      const account = accounts.find(item => item.id === id);
      if (!account) throwIpcError('PRECONDITION_FAILED', 'Account unavailable');
      const prior = deps.readGroup(providerId);
      if (command.action === 'account-remove') {
        if (!prior?.localAccountIds?.includes(id)) throwIpcError('PRECONDITION_FAILED', 'Account not in group');
        const next = await deps.writeGroup(providerId, {
          ...prior, localAccountIds: prior.localAccountIds.filter(value => value !== id),
        }, prior);
        assertCurrent();
        await deps.pruneBindings(providerId, next ? new Set(withLocalProviderGroupAccounts(next, providerId).members.map(member => member.key)) : null);
        deps.changed(providerId);
        return { ok: true };
      }
      if (!account.connected || !account.included || account.kind !== 'apiKey') {
        throwIpcError('PRECONDITION_FAILED', 'Account unavailable for this action');
      }
      if (!deps.probeAccount) throwIpcError('PRECONDITION_FAILED', 'Account unavailable for testing');
      const test = await deps.probeAccount(id, command.agent);
      assertCurrent();
      return test;
    }
    case 'get': {
      const view = await deps.router.view(providerId, { includeGuestSupport: true });
      assertCurrent();
      return withReshare(deps, view);
    }
    case 'remote-view': {
      const view = await deps.remoteView(command.deviceId, providerId, command.display);
      assertCurrent();
      return markMembersUnreachableHere(view, deps.directory, deps.localDeviceId());
    }
    case 'candidates':
      return deps.directory.listCandidates(providerId, deps.readGroup(providerId));
    case 'delete':
    case 'delete-if-current':
      if (command.action === 'delete-if-current') await deps.writeGroup(providerId, null, command.expectedConfig);
      else await deps.writeGroup(providerId, null);
      assertCurrent();
      try {
        if (!isPluginGroupProviderId(providerId)) await deps.syncFastPolicy?.(providerId);
      } finally {
        assertCurrent();
        await deps.pruneBindings(providerId, null);
        assertCurrent();
        deps.changed(providerId);
      }
      return deps.router.view(providerId, { includeGuestSupport: true });
    case 'save':
    case 'save-if-current': {
      const currentConfig = deps.readGroup(providerId);
      const localAccountIds = currentConfig?.localAccountIds;
      const localAccountSettings = currentConfig?.localAccountSettings;
      const rawConfig = { ...command.config, localAccountIds, localAccountSettings };
      if (localAccountIds?.length && !rawConfig.members?.length) {
        rawConfig.members = currentConfig!.members.filter(member => member.key === 'local');
      }
      const next = normalizeLocalProviderGroupConfig(rawConfig, providerId);
      if (isPluginGroupProviderId(providerId) && (!next || command.config.allowFast !== undefined
        || command.config.localAccountIds !== undefined || command.config.localAccountSettings !== undefined
        || next.members.length !== command.config.members?.length)) {
        throwIpcError('INVALID_PARAMS', 'Invalid plugin engine group configuration');
      }
      const expected = command.action === 'save-if-current' && command.expectedConfig && currentConfig
        ? { ...publicProviderGroupConfig(command.expectedConfig),
          ...(localAccountIds ? { localAccountIds } : {}), ...(localAccountSettings ? { localAccountSettings } : {}) }
        : undefined;
      if (next) {
        const stored = new Map(deps.readGroup(providerId)?.members.map((m) => [m.key, m]) ?? []);
        const previous = new Set(stored.keys());
        for (const member of next.members) {
          const host = stored.get(member.key)?.hostDeviceId;
          if (member.kind === 'share' && !member.hostDeviceId && host) member.hostDeviceId = host;
        }
        const added = next.members.filter((m) => m.kind !== 'local' && !previous.has(m.key));
        if (isPluginGroupProviderId(providerId) || added.length > 0 || next.members.some((m) => m.kind === 'share')) {
          const candidates = await (isPluginGroupProviderId(providerId)
            ? deps.directory.listCandidates(providerId, deps.readGroup(providerId), { fresh: true })
            : deps.directory.listCandidates(providerId, deps.readGroup(providerId)));
          assertCurrent();
          const byKey = new Map(candidates.map((c) => [c.key, c]));
          const allowed = new Set(candidates.filter((c) => !c.blocked).map((c) => c.key));
          const rejected = added.filter((m) => !allowed.has(m.key));
          if (rejected.length > 0) {
            throwIpcError('PRECONDITION_FAILED', 'Only the same provider that this computer can already use can join the group');
          }
          for (const member of next.members) {
            const candidate = byKey.get(member.key);
            if (candidate?.label) member.label = candidate.label;
            if (candidate?.providerName) member.providerName = candidate.providerName;
            if (member.kind === 'share') {
              if (candidate?.hostDeviceId) member.hostDeviceId = candidate.hostDeviceId;
              else if (stored.get(member.key)?.hostDeviceId) member.hostDeviceId = stored.get(member.key)?.hostDeviceId;
              else delete member.hostDeviceId;
            }
          }
        }
      }
      assertCurrent();
      const written = command.action === 'save-if-current'
        ? await deps.writeGroup(providerId, next, expected ?? command.expectedConfig)
        : await (localAccountIds?.length ? deps.writeGroup(providerId, next, currentConfig)
          : deps.writeGroup(providerId, next));
      assertCurrent();
      try {
        if (!isPluginGroupProviderId(providerId)) await deps.syncFastPolicy?.(providerId);
      } finally {
        assertCurrent();
        await deps.pruneBindings(providerId, written ? new Set(withLocalProviderGroupAccounts(written, providerId).members.map((m) => m.key)) : null);
        assertCurrent();
        deps.changed(providerId);
      }
      const view = await deps.router.view(providerId, { includeGuestSupport: true });
      assertCurrent();
      return withReshare(deps, view);
    }
  }
}
