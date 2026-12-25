import { isPluginGroupProviderId, pluginGroupIdentity, isPluginGroupMemberKey, isPluginGroupSwitchMemberKey } from './pluginGroupIdentity.js';
import { isProviderShareAgentDeviceId, PROVIDER_SHARE_AGENT_DEVICE_PREFIX } from './providerShare.js';
import type { ProviderManagementRequest, ProviderManagementResult } from './providerManagement';
import type { OpenAiGroupAccount, OpenAiGroupAccountDetail, OpenAiGroupApiAgent, OpenAiGroupMergeResult, OpenAiGroupProbeResult } from './openAiAccountGroup.js';
import type { SubscriptionAccountView } from './subscriptionAccounts.js';
import {
  parseRemoteAgentGroupCooling,
  readProviderMetadataContinuity,
  type ProviderMetadataContinuity,
  type PROVIDER_GROUP_CHANGED_CHANNEL,
  type RemoteAgentGroupCooling,
} from '@cindy/device-link';
import { providerGroupCoolingModel } from '@cindy/maker-shared/error-redaction';
import { legacyPoolStrategy, routeStrategyOf, type LegacyPoolStrategy, type RouteStrategy } from './routeStrategy.js';

export const PROVIDER_GROUP_IPC = {
  COMMAND: 'provider-group:command',
  CHANGED: 'provider-group:changed' satisfies typeof PROVIDER_GROUP_CHANGED_CHANNEL,
} as const;


export type ProviderGroupMemberKind = 'local' | 'device' | 'share';

export const PROVIDER_GROUP_DEFAULT_LIMIT = 4;
export const PROVIDER_GROUP_MAX_LIMIT = 16;

export function effectiveConcurrencyLimit(entry: { limit: number; limitSet?: boolean }): number {
  return entry.limitSet === true || entry.limit !== PROVIDER_GROUP_DEFAULT_LIMIT
    ? entry.limit
    : Number.POSITIVE_INFINITY;
}

export function concurrencyLimitPatch(limit: number | null): { limit: number; limitSet: true | undefined } {
  return limit === null ? { limit: PROVIDER_GROUP_DEFAULT_LIMIT, limitSet: undefined } : { limit, limitSet: true };
}

export const CONCURRENCY_LIMIT_UNLIMITED = 'unlimited';
export const CONCURRENCY_LIMIT_OPTIONS: readonly string[] = [
  CONCURRENCY_LIMIT_UNLIMITED,
  ...Array.from({ length: PROVIDER_GROUP_MAX_LIMIT }, (_, i) => String(i + 1)),
];
export function concurrencyLimitOptionValue(entry: { limit: number; limitSet?: boolean }): string {
  return Number.isFinite(effectiveConcurrencyLimit(entry)) ? String(entry.limit) : CONCURRENCY_LIMIT_UNLIMITED;
}
export function concurrencyLimitFromOption(value: string): number | null {
  return value === CONCURRENCY_LIMIT_UNLIMITED ? null : Number(value);
}
export const PROVIDER_GROUP_DEFAULT_WEIGHT = 1;
export const PROVIDER_GROUP_MAX_WEIGHT = 100;
export const PROVIDER_GROUP_STORAGE_MEMBER_CAP = 512;

export const PROVIDER_GROUP_LOCAL_MEMBER_KEY = 'local';

export interface ProviderGroupMember {
  key: string;
  kind: ProviderGroupMemberKind;
  agentDeviceId: string | null;
  providerId: string;
  label?: string;
  providerName?: string;
  hostDeviceId?: string;
  limit: number;
  limitSet?: true;
  weight: number;
  paused: boolean;
}

export const PROVIDER_GROUP_STALE_QUOTA_ACTIONS = ['allow', 'skip'] as const;
export type ProviderGroupStaleQuotaAction = (typeof PROVIDER_GROUP_STALE_QUOTA_ACTIONS)[number];

function isProviderGroupStaleQuotaAction(value: unknown): value is ProviderGroupStaleQuotaAction {
  return (PROVIDER_GROUP_STALE_QUOTA_ACTIONS as readonly string[]).includes(value as string);
}

export interface ProviderGroupConfig {
  allowFast?: boolean;
  staleQuotaAction?: ProviderGroupStaleQuotaAction;
  strategy: RouteStrategy;
  autoSwitch: boolean;
  members: ProviderGroupMember[];
  localAccountIds?: string[];
  localAccountSettings?: { weights?: Record<string, number>; order?: string[];
    limits?: Record<string, number | null>; paused?: string[] };
}

export type ProviderGroupAccountAllocation =
  | { strategy: RouteStrategy }
  | { accountId: string; weight: number }
  | { accountId: string; limit: number | null }
  | { accountId: string; paused: boolean }
  | { order: string[] };

export function providerGroupLocalAccountKey(providerId: string): string {
  return 'local:' + providerId;
}

export function withLocalProviderGroupAccounts(config: ProviderGroupConfig, groupProviderId: string): ProviderGroupConfig {
  if (!config.localAccountIds?.length) return config;
  const localMember = (providerId: string, key = providerGroupLocalAccountKey(providerId)): ProviderGroupMember => ({
    key, kind: 'local', agentDeviceId: null, providerId,
    limit: PROVIDER_GROUP_DEFAULT_LIMIT, weight: PROVIDER_GROUP_DEFAULT_WEIGHT, paused: false,
  });
  const members = config.members.some(member => member.kind === 'local') ? [...config.members]
    : [localMember(groupProviderId, PROVIDER_GROUP_LOCAL_MEMBER_KEY), ...config.members];
  members.push(...config.localAccountIds.map(id => localMember(id)));
  const settings = config.localAccountSettings;
  const byId = new Map(members.filter(member => member.kind === 'local').map(member => [member.providerId, member]));
  const order = (settings?.order ?? [...byId.keys()]).map(id => byId.get(id)!);
  const paused = new Set(settings?.paused);
  let index = 0;
  return { ...config, members: members.map(member => {
    if (member.kind !== 'local') return member;
    const local = order[index++]!;
    const id = local.providerId;
    const limits = settings?.limits;
    const limit = limits && Object.hasOwn(limits, id) ? limits[id] : undefined;
    return { ...local, ...(limit !== undefined ? concurrencyLimitPatch(limit) : {}),
      weight: settings?.weights?.[id] ?? local.weight, paused: paused.has(id) };
  }) };
}

export type ProviderGroupMemberState =
  | 'available'
  | 'full'
  | 'paused'
  | 'cooling'
  | 'offline'
  | 'unavailable';

export type ProviderGroupUnavailableReason =
  | 'provider-off'
  | 'disconnected'
  | 'share-paused'
  | 'share-removed';

export type PluginGroupUnavailableReason = 'peer-too-old' | 'ambiguous-engine' | 'engine-unavailable' | 'read-failed';

export interface ProviderGroupMemberStatus {
  key: string;
  kind: ProviderGroupMemberKind;
  label: string;
  providerName?: string;
  ownerName?: string;
  appVersion?: string;
  guestSupport?: ProviderGroupGuestSupport;
  state: ProviderGroupMemberState;
  reason?: ProviderGroupUnavailableReason;
  pluginGroupReason?: PluginGroupUnavailableReason;
  running: number;
  limit: number;
  limitSet?: true;
  weight: number;
  paused: boolean;
  coolingUntil?: number;
  usageLimit?: ProviderGroupUsageLimit;
  quota?: ProviderGroupMemberQuota;
  belowReserve?: true;
  quotaSnapshotStale?: true;
  fiveHourTight?: true;
  unreachableHere?: boolean;
  reshare?: ProviderGroupReshareSummary;
}

export interface ProviderGroupMemberQuota {
  usedPercent: number;
  resetAtMs: number | null;
  windowMs: number;
}

const MAX_QUOTA_WINDOW_MS = 31 * 86_400_000;

export function readProviderGroupMemberQuota(value: unknown): ProviderGroupMemberQuota | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { usedPercent, resetAtMs, windowMs } = value as Record<string, unknown>;
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)) return undefined;
  if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0 || windowMs > MAX_QUOTA_WINDOW_MS) return undefined;
  if (resetAtMs !== null && (typeof resetAtMs !== 'number' || !Number.isFinite(resetAtMs) || resetAtMs <= 0)) return undefined;
  return { usedPercent: Math.min(100, Math.max(0, usedPercent)), resetAtMs, windowMs };
}

export type ProviderGroupRebalanceSuggestion =
  | { kind: 'ask' | 'auto'; memberKey: string; label: string; quota: ProviderGroupMemberQuota }
  | { kind: 'plugin-switch'; memberKey: string; label: string }
  | null;

const REBALANCE_MEMBER_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,300}$/;
export const PROVIDER_GROUP_REBALANCE_LABEL_MAX_LENGTH = 128 * 2 + 3;

export function parseProviderGroupRebalanceSuggestion(raw: unknown): ProviderGroupRebalanceSuggestion {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.kind === 'plugin-switch') {
    if (!isPluginGroupSwitchMemberKey(value.memberKey)) return null;
    const label = normalizeLabel(value.label, PROVIDER_GROUP_REBALANCE_LABEL_MAX_LENGTH);
    return label ? { kind: 'plugin-switch', memberKey: value.memberKey, label } : null;
  }
  if (value.kind !== 'ask' && value.kind !== 'auto') return null;
  if (typeof value.memberKey !== 'string' || !REBALANCE_MEMBER_KEY_PATTERN.test(value.memberKey)) return null;
  const label = normalizeLabel(value.label, PROVIDER_GROUP_REBALANCE_LABEL_MAX_LENGTH);
  const quota = readProviderGroupMemberQuota(value.quota);
  return label && quota ? { kind: value.kind, memberKey: value.memberKey, label, quota } : null;
}

export interface ProviderGroupReshareGuest {
  memberId: string;
  displayName: string;
  avatarUrl: string | null;
  state: 'approved' | 'pending' | 'rejected' | 'unknown';
}

export interface ProviderGroupReshareSummary {
  support: 'supported' | 'needs-update' | 'unknown';
  guests: ProviderGroupReshareGuest[];
}

export type ProviderGroupDisplayRead = 'roster' | { memberKey: string; details?: true };

export function parseProviderGroupDisplayRead(raw: unknown): ProviderGroupDisplayRead | undefined {
  if (raw === undefined || raw === 'roster') return raw;
  const value = remoteRecord(raw);
  return { memberKey: remoteMemberKey(value.memberKey), ...(value.details === true ? { details: true } : {}) };
}

export interface ProviderGroupView {
  rosterOnly?: true;
  providerContinuity?: ProviderMetadataContinuity;
  fastPolicyPending?: boolean;
  providerId: string;
  config: ProviderGroupConfig | null;
  members: ProviderGroupMemberStatus[];
  model?: string;
}

export type ProviderGroupGuestSupport = 'supported' | 'needs-update' | 'unknown';

export function readProviderGroupAppVersion(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 64 && /^[0-9]+[.][0-9]+[.][0-9]+(?:[-+][0-9A-Za-z.+-]+)?$/.test(value)
    ? value : undefined;
}

export type ProviderGroupCandidateBlock =
  | 'member'
  | 'offline'
  | 'mismatch';

export interface ProviderGroupCandidate {
  key: string;
  kind: 'device' | 'share';
  agentDeviceId: string;
  providerId: string;
  label: string;
  providerName: string;
  ownerName?: string;
  hostDeviceId?: string;
  blocked?: ProviderGroupCandidateBlock;
  pluginGroupReason?: PluginGroupUnavailableReason;
}

export type ProviderGroupLocalCommand =
  | { action: 'get'; providerId: string }
  | { action: 'account-list'; providerId: string }
  | { action: 'account-detail'; providerId: string }
  | { action: 'account-quota'; providerId: string; accountId: string }
  | { action: 'account-merge'; providerId: string; targetProviderId: string }
  | { action: 'account-remove'; providerId: string; accountId: string }
  | { action: 'account-test'; providerId: string; accountId: string; agent?: OpenAiGroupApiAgent }
  | { action: 'account-allocation'; providerId: string; expectedConfig: ProviderGroupConfig; edit: ProviderGroupAccountAllocation }
  | { action: 'candidates'; providerId: string }
  | { action: 'save'; providerId: string; config: ProviderGroupConfig }
  | { action: 'delete'; providerId: string }
  | { action: 'save-if-current'; providerId: string; config: ProviderGroupConfig; expectedConfig: ProviderGroupConfig | null }
  | { action: 'delete-if-current'; providerId: string; expectedConfig: ProviderGroupConfig | null }
  | { action: 'remote-view'; providerId: string; deviceId: string; display?: ProviderGroupDisplayRead }
  | { action: 'list'; includeKeyChecks?: true }
  | { action: 'session-group'; sessionId: string }
  | { action: 'rebalance-suggestion'; sessionId: string }
  | { action: 'rebalance-decision'; sessionId: string; memberKey: string; remember: boolean; clientId?: string }
  | { action: 'rebalance-preference'; sessionId: string; enabled: boolean };

export type ProviderGroupCommand = ProviderGroupLocalCommand
  | { action: 'remote-manage'; deviceId: string; request: ProviderManagementRequest };

export type ProviderGroupSessionGroup = { groupDeviceId: string | null; providerId: string } | null;

export interface LocalProviderKeyChecks {
  providerId: string;
  checks: { agent: OpenAiGroupApiAgent; hold?: 'QUOTA_EXCEEDED' | 'AUTH_INVALID' }[];
}

export interface LocalProviderGroupList {
  groups: Record<string, ProviderGroupConfig>;
  keyChecks: LocalProviderKeyChecks[];
}

export type ProviderGroupCommandResult<C extends ProviderGroupCommand> =
  C extends { action: 'remote-manage'; request: infer R extends ProviderManagementRequest } ? ProviderManagementResult<R>
  : C extends { action: 'account-list' } ? OpenAiGroupAccount[]
  : C extends { action: 'account-detail' } ? OpenAiGroupAccountDetail
  : C extends { action: 'account-quota' } ? Pick<SubscriptionAccountView, 'id' | 'identity' | 'usage'>[]
  : C extends { action: 'account-merge' } ? OpenAiGroupMergeResult
  : C extends { action: 'account-test' | 'account-remove' } ? OpenAiGroupProbeResult
  : C extends { action: 'account-allocation' } ? ProviderGroupConfig
  : C extends { action: 'list'; includeKeyChecks: true } ? LocalProviderGroupList | Record<string, ProviderGroupConfig>
  : C extends { action: 'list' } ? Record<string, ProviderGroupConfig>
  : C extends { action: 'get' } ? ProviderGroupView
    : C extends { action: 'candidates' } ? ProviderGroupCandidate[]
      : C extends { action: 'save' | 'save-if-current' } ? ProviderGroupView
        : C extends { action: 'delete' | 'delete-if-current' } ? ProviderGroupView
          : C extends { action: 'remote-view' } ? ProviderGroupView
            : C extends { action: 'session-group' } ? ProviderGroupSessionGroup
              : C extends { action: 'rebalance-suggestion' } ? ProviderGroupRebalanceSuggestion
                : C extends { action: 'rebalance-decision' | 'rebalance-preference' } ? { ok: boolean }
                  : never;

const PROVIDER_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
const SHARE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function isProviderGroupProviderId(value: unknown): value is string {
  return typeof value === 'string' && PROVIDER_ID_PATTERN.test(value);
}

export function isLocalProviderGroupId(value: unknown): value is string {
  return isProviderGroupProviderId(value) || isPluginGroupProviderId(value);
}

export function isLocalProviderGroupMemberKey(providerId: string, value: unknown): value is string {
  return isPluginGroupProviderId(providerId)
    ? isPluginGroupMemberKey(providerId, value)
    : typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,300}$/.test(value);
}

export function providerGroupMemberKey(agentDeviceId: string | null, providerId: string): string {
  if (agentDeviceId === null) return PROVIDER_GROUP_LOCAL_MEMBER_KEY;
  if (isProviderShareAgentDeviceId(agentDeviceId)) {
    return `share:${agentDeviceId.slice(PROVIDER_SHARE_AGENT_DEVICE_PREFIX.length)}:${providerId}`;
  }
  return `device:${agentDeviceId}:${providerId}`;
}

export function providerGroupBindingMatchesLocation(
  binding: { providerId: string; memberKey: string; groupDeviceId?: string | null },
  location: { agentDeviceId: string | null; providerId: string | null },
  localDeviceId?: string | null,
): boolean {
  if (!location.providerId) return false;
  const ownerDeviceId = binding.groupDeviceId ?? null;
  if (location.agentDeviceId === ownerDeviceId) {
    if (location.providerId === binding.providerId) return binding.memberKey === PROVIDER_GROUP_LOCAL_MEMBER_KEY;
    return ownerDeviceId === null && binding.memberKey === providerGroupLocalAccountKey(location.providerId);
  }
  if (location.agentDeviceId !== null) {
    return binding.memberKey === providerGroupMemberKey(location.agentDeviceId, location.providerId);
  }
  if (!localDeviceId) return false;
  return binding.memberKey === providerGroupMemberKey(localDeviceId, location.providerId);
}

function isAgentDeviceIdFor(kind: ProviderGroupMemberKind, value: unknown): boolean {
  if (kind === 'local') return value === null;
  if (typeof value !== 'string') return false;
  if (kind === 'share') {
    return isProviderShareAgentDeviceId(value)
      && SHARE_ID_PATTERN.test(value.slice(PROVIDER_SHARE_AGENT_DEVICE_PREFIX.length));
  }
  return !isProviderShareAgentDeviceId(value) && DEVICE_ID_PATTERN.test(value);
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function normalizeLabel(value: unknown, maxLength = 128): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  // eslint-disable-next-line no-control-regex -- 控制字符是显式拒绝目标
  if (!trimmed || trimmed.length > maxLength || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return trimmed;
}

function normalizeMember(raw: unknown, groupProviderId: string, pluginGroup = false): ProviderGroupMember | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const kind = value.kind;
  if (kind !== 'local' && kind !== 'device' && kind !== 'share') return null;
  const agentDeviceId = kind === 'local' ? null : value.agentDeviceId;
  if (!isAgentDeviceIdFor(kind, agentDeviceId)) return null;
  const providerId = kind === 'local' ? groupProviderId : value.providerId;
  if (pluginGroup) {
    if (kind === 'share' || typeof providerId !== 'string' || pluginGroupIdentity(providerId) !== pluginGroupIdentity(groupProviderId)) return null;
  } else if (!isProviderGroupProviderId(providerId)) return null;
  const label = normalizeLabel(value.label);
  const providerName = normalizeLabel(value.providerName);
  const hostDeviceId = kind === 'share' ? normalizeShareHostDeviceId(value.hostDeviceId) : undefined;
  return {
    key: providerGroupMemberKey(agentDeviceId as string | null, providerId),
    kind,
    agentDeviceId: agentDeviceId as string | null,
    providerId,
    ...(label ? { label } : {}),
    ...(providerName ? { providerName } : {}),
    ...(hostDeviceId ? { hostDeviceId } : {}),
    limit: clampInt(value.limit, 1, PROVIDER_GROUP_MAX_LIMIT, PROVIDER_GROUP_DEFAULT_LIMIT),
    ...(value.limitSet === true ? { limitSet: true as const } : {}),
    weight: clampInt(value.weight, 1, PROVIDER_GROUP_MAX_WEIGHT, PROVIDER_GROUP_DEFAULT_WEIGHT),
    paused: value.paused === true,
  };
}

function normalizeShareHostDeviceId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    ? value
    : undefined;
}

export type ProviderGroupPhysicalMember = Pick<ProviderGroupMember, 'kind' | 'agentDeviceId' | 'hostDeviceId'>;

export function providerGroupPhysicalDeviceKey(member: ProviderGroupPhysicalMember): string {
  if (member.kind === 'local') return PROVIDER_GROUP_LOCAL_MEMBER_KEY;
  if (member.kind === 'share' && member.hostDeviceId) return `share-host:${member.hostDeviceId}`;
  return `${member.kind}:${member.agentDeviceId ?? ''}`;
}

export function providerGroupDeviceCount(members: readonly ProviderGroupPhysicalMember[]): number {
  return new Set(members.map(providerGroupPhysicalDeviceKey)).size;
}

export function normalizeProviderGroupConfig(raw: unknown, groupProviderId: string): ProviderGroupConfig | null {
  if (!isProviderGroupProviderId(groupProviderId)) return null;
  return normalizeGroupConfig(raw, groupProviderId, false);
}

export function normalizeLocalProviderGroupConfig(raw: unknown, groupProviderId: string): ProviderGroupConfig | null {
  if (!isLocalProviderGroupId(groupProviderId)) return null;
  return normalizeGroupConfig(raw, groupProviderId, isPluginGroupProviderId(groupProviderId));
}

function normalizeGroupConfig(raw: unknown, groupProviderId: string, pluginGroup: boolean): ProviderGroupConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const strategy = routeStrategyOf(value.pick ?? value.strategy);
  const members: ProviderGroupMember[] = [];
  const seen = new Set<string>();
  const devices = new Set<string | null>();
  for (const entry of Array.isArray(value.members) ? value.members : []) {
    if (members.length >= PROVIDER_GROUP_STORAGE_MEMBER_CAP) break;
    const member = normalizeMember(entry, groupProviderId, pluginGroup);
    if (!member || seen.has(member.key)) continue;
    if (pluginGroup && devices.has(member.agentDeviceId)) return null;
    devices.add(member.agentDeviceId);
    seen.add(member.key);
    members.push(member);
  }
  if (members.length === 0) return null;
  const staleQuotaAction = isProviderGroupStaleQuotaAction(value.staleQuotaAction)
    ? value.staleQuotaAction : undefined;
  if (pluginGroup) return { strategy, autoSwitch: value.autoSwitch !== false, members };
  const localAccountIds = Array.isArray(value.localAccountIds)
    ? [...new Set(value.localAccountIds.filter((id): id is string => isProviderGroupProviderId(id) && id !== groupProviderId))]
      .slice(0, PROVIDER_GROUP_STORAGE_MEMBER_CAP - members.length)
    : [];
  const settings = value.localAccountSettings as ProviderGroupConfig['localAccountSettings'];
  const localIds = [groupProviderId, ...localAccountIds];
  const weights = Object.fromEntries(localIds.flatMap(id => {
    const weight = settings?.weights && Object.hasOwn(settings.weights, id) ? settings.weights[id] : undefined;
    return typeof weight === 'number' && Number.isFinite(weight)
      ? [[id, clampInt(weight, 1, PROVIDER_GROUP_MAX_WEIGHT, PROVIDER_GROUP_DEFAULT_WEIGHT)]] : [];
  }));
  const savedOrder = Array.isArray(settings?.order)
    ? [...new Set(settings.order.slice(0, PROVIDER_GROUP_STORAGE_MEMBER_CAP).filter(id => localIds.includes(id)))] : [];
  const order = savedOrder.length ? [...savedOrder, ...localIds.filter(id => !savedOrder.includes(id))] : [];
  const limits = Object.fromEntries(localIds.flatMap(id => {
    const limit = settings?.limits && Object.hasOwn(settings.limits, id) ? settings.limits[id] : undefined;
    return limit === null || (typeof limit === 'number' && Number.isFinite(limit))
      ? [[id, limit === null ? null : clampInt(limit, 1, PROVIDER_GROUP_MAX_LIMIT, PROVIDER_GROUP_DEFAULT_LIMIT)]] : [];
  }));
  const paused = Array.isArray(settings?.paused)
    ? localIds.filter(id => settings.paused!.includes(id)) : [];
  const localAccountSettings = localAccountIds.length && (Object.keys(weights).length || order.length || Object.keys(limits).length || paused.length)
    ? { ...(Object.keys(weights).length ? { weights } : {}), ...(order.length ? { order } : {}),
      ...(Object.keys(limits).length ? { limits } : {}), ...(paused.length ? { paused } : {}) } : undefined;
  return { strategy, autoSwitch: value.autoSwitch !== false, members,
    ...(staleQuotaAction !== undefined ? { staleQuotaAction } : {}),
    ...(localAccountIds.length > 0 ? { localAccountIds } : {}),
    ...(localAccountSettings ? { localAccountSettings } : {}),
    ...(typeof value.allowFast === 'boolean' ? { allowFast: value.allowFast } : {}) };
}

export interface ProviderGroupWireSummary {
  allowFast?: boolean;
  staleQuotaAction?: ProviderGroupStaleQuotaAction;
  strategy: LegacyPoolStrategy;
  pick?: RouteStrategy;
  autoSwitch: boolean;
  members: Array<Pick<ProviderGroupMember,
    'key' | 'kind' | 'agentDeviceId' | 'providerId' | 'label' | 'providerName' | 'hostDeviceId' | 'paused'>>;
}

export function providerGroupSummaryForWire(config: ProviderGroupConfig): ProviderGroupWireSummary {
  return {
    ...(config.allowFast !== undefined ? { allowFast: config.allowFast } : {}),
    ...(config.staleQuotaAction !== undefined ? { staleQuotaAction: config.staleQuotaAction } : {}),
    strategy: legacyPoolStrategy(config.strategy),
    pick: config.strategy,
    autoSwitch: config.autoSwitch,
    members: config.members.map((m) => ({
      key: m.key,
      kind: m.kind,
      agentDeviceId: m.agentDeviceId,
      providerId: m.providerId,
      ...(m.label && m.kind !== 'share' ? { label: m.label } : {}),
      ...(m.providerName ? { providerName: m.providerName } : {}),
      ...(m.hostDeviceId ? { hostDeviceId: m.hostDeviceId } : {}),
      paused: m.paused,
    })),
  };
}

export function readProviderGroupSummary(raw: unknown, groupProviderId: string): ProviderGroupConfig | null {
  const config = normalizeProviderGroupConfig(raw, groupProviderId);
  if (!config) return null;
  return publicProviderGroupConfig(config);
}

export function publicProviderGroupConfig(config: ProviderGroupConfig): ProviderGroupConfig {
  if (!config.localAccountIds && !config.localAccountSettings) return config;
  const publicConfig = { ...config };
  delete publicConfig.localAccountIds;
  delete publicConfig.localAccountSettings;
  return publicConfig;
}

export type ProviderGroupRemoteCoolCause = 'usage-limit' | 'auth' | 'overload';
const REMOTE_COOL_CAUSES: readonly ProviderGroupRemoteCoolCause[] = ['usage-limit', 'auth', 'overload'];

export interface ProviderGroupRemoteLease {
  sessionId: string;
  providerId: string;
  memberKey: string;
}

export interface ProviderGroupRemoteUsageRow {
  day: string;
  providerId: string;
  memberKey: string;
  kind: string;
  model: string;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  sdkCostUsd: number;
  lastAt: number;
}

export const PROVIDER_GROUP_REMOTE_MAX_USAGE_ROWS = 3_000;
export const PROVIDER_GROUP_REMOTE_MAX_USAGE_REPORT_ROWS = 20_000;

export interface ProviderGroupUsagePartAck {
  seq: number;
  received: number;
  committed: boolean;
}

export type ProviderGroupRemoteRequest =
  | { action: 'pick'; sessionId: string; providerId: string; agentKind: 'claude-code' | 'codex' | 'pi'; model: string; exclude: string[]; quotaRebalance?: string; reservePercent?: number }
  | { action: 'cool' | 'cool-model'; providerId: string; memberKey: string; cause: ProviderGroupRemoteCoolCause; resetAt?: number; model?: string }
  | { action: 'leases'; seq: number; entries: ProviderGroupRemoteLease[] }
  | { action: 'view'; providerId: string; model?: string; agentKind?: 'claude-code' | 'codex' | 'pi'; includeGuestSupport?: true; display?: ProviderGroupDisplayRead; reservePercent?: number }
  | { action: 'bound-reserve'; providerId: string; sessionId: string; model: string; reservePercent: number }
  | { action: 'usage'; seq: number; sinceDay: string | null; rows: ProviderGroupRemoteUsageRow[] }
  | { action: 'usage-part'; seq: number; sinceDay: string | null; offset: number; total: number; rows: ProviderGroupRemoteUsageRow[] }
  | { action: 'session-group'; sessionId: string }
  | { action: 'rebalance-suggestion'; sessionId: string }
  | { action: 'rebalance-decision'; sessionId: string; memberKey: string; remember: boolean; clientId?: string }
  | { action: 'rebalance-preference'; sessionId: string; enabled: boolean };

export interface ProviderGroupRemoteSessionGroup {
  group: ProviderGroupSessionGroup;
}

export interface ProviderGroupUsageLimit {
  resetAtMs: number | null;
}

export type ProviderGroupCoolingInfo = RemoteAgentGroupCooling;

export function readProviderGroupCoolingInfo(value: unknown): ProviderGroupCoolingInfo | undefined {
  const cooling = parseRemoteAgentGroupCooling(value);
  return cooling && providerGroupCoolingModel(cooling.model) ? cooling : undefined;
}

export const PROVIDER_GROUP_COOLING_REASON = 'provider group members for this model are cooling down';

export function providerGroupCoolingMessage(cooling: ProviderGroupCoolingInfo): string {
  return '[REMOTE_AGENT_GROUP_COOLING] ' + PROVIDER_GROUP_COOLING_REASON
    + '\nmodel=' + cooling.model + '\nresetAtMs=' + cooling.resetAtMs;
}

export type ProviderGroupRemotePick =
  | { kind: 'none' }
  | { kind: 'member'; member: Pick<ProviderGroupMember, 'key' | 'kind' | 'agentDeviceId' | 'providerId'>; label: string;
      continuity?: { id: string; remainingMs: number; config: ProviderGroupConfig } }
  | { kind: 'unavailable'; usageLimit?: ProviderGroupUsageLimit; cooling?: ProviderGroupCoolingInfo; full?: true };

export const PROVIDER_GROUP_REMOTE_MAX_LEASES = 512;
const REMOTE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const REMOTE_MEMBER_KEY = /^[A-Za-z0-9_.:-]{1,300}$/;
const REMOTE_AGENT_KINDS = new Set(['claude-code', 'codex', 'pi']);

function invalidRemote(message: string): never {
  throw new Error(`[INVALID_PARAMS] ${message}`);
}

function remoteRecord(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalidRemote('provider group request must be an object');
  return raw as Record<string, unknown>;
}

function remoteProviderId(value: unknown): string {
  if (!isProviderGroupProviderId(value)) invalidRemote('invalid provider id');
  return value;
}

function remoteMemberKey(value: unknown): string {
  if (typeof value !== 'string' || !REMOTE_MEMBER_KEY.test(value)) invalidRemote('invalid member key');
  return value;
}

function remoteSessionId(value: unknown): string {
  if (typeof value !== 'string' || !REMOTE_SESSION_ID.test(value)) invalidRemote('invalid session id');
  return value;
}

const REMOTE_DAY = /^\d{4}-\d{2}-\d{2}$/;
const USAGE_NUMBER_FIELDS = ['turns', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens', 'sdkCostUsd', 'lastAt'] as const;

export function providerGroupUsageRowsForWire(rows: readonly ProviderGroupRemoteUsageRow[]): unknown[][] {
  return rows.map((row) => [
    row.day, row.providerId, row.memberKey, row.kind, row.model, ...USAGE_NUMBER_FIELDS.map((field) => row[field]),
  ]);
}

function remoteUsageRow(raw: unknown): ProviderGroupRemoteUsageRow {
  if (!Array.isArray(raw) || raw.length !== 5 + USAGE_NUMBER_FIELDS.length) invalidRemote('invalid usage row');
  const [day, providerId, memberKey, kind, model] = raw;
  if (typeof day !== 'string' || !REMOTE_DAY.test(day)) invalidRemote('invalid usage day');
  if (typeof kind !== 'string' || !REMOTE_AGENT_KINDS.has(kind)) invalidRemote('invalid agent');
  if (typeof model !== 'string' || model.length > 512) invalidRemote('invalid model');
  const row = { day, providerId: remoteProviderId(providerId), memberKey: remoteMemberKey(memberKey), kind, model } as ProviderGroupRemoteUsageRow;
  USAGE_NUMBER_FIELDS.forEach((field, index) => {
    const value = raw[5 + index];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) invalidRemote('invalid usage number');
    row[field] = value;
  });
  return row;
}

export function parseProviderGroupRemoteRequest(raw: unknown): ProviderGroupRemoteRequest {
  const value = remoteRecord(raw);
  switch (value.action) {
    case 'pick': {
      const agentKind = value.agentKind;
      if (typeof agentKind !== 'string' || !REMOTE_AGENT_KINDS.has(agentKind)) invalidRemote('invalid agent');
      if (typeof value.model !== 'string' || !value.model || value.model.length > 512) invalidRemote('invalid model');
      const exclude = value.exclude === undefined ? [] : value.exclude;
      if (!Array.isArray(exclude) || exclude.length > PROVIDER_GROUP_STORAGE_MEMBER_CAP) invalidRemote('invalid exclude');
      const reservePercent = value.reservePercent;
      if (reservePercent !== undefined && (typeof reservePercent !== 'number' || !Number.isInteger(reservePercent)
        || reservePercent < 1 || reservePercent > 99)) invalidRemote('invalid reserve');
      return {
        action: 'pick',
        sessionId: remoteSessionId(value.sessionId),
        providerId: remoteProviderId(value.providerId),
        agentKind: agentKind as 'claude-code' | 'codex' | 'pi',
        model: value.model,
        exclude: exclude.map(remoteMemberKey),
        ...(typeof reservePercent === 'number' ? { reservePercent } : {}),
        ...(value.quotaRebalance !== undefined ? { quotaRebalance: remoteMemberKey(value.quotaRebalance) } : {}),
      };
    }
    case 'cool':
    case 'cool-model': {
      if (value.model !== undefined && (typeof value.model !== 'string' || !value.model.trim() || value.model.length > 512)) invalidRemote('invalid model');
      if (value.action === 'cool-model' && (typeof value.model !== 'string' || value.cause !== 'usage-limit')) invalidRemote('invalid model cooldown');
      const cause = value.cause;
      if (!REMOTE_COOL_CAUSES.includes(cause as ProviderGroupRemoteCoolCause)) invalidRemote('invalid cause');
      const resetAt = typeof value.resetAt === 'number' && Number.isFinite(value.resetAt) && value.resetAt > 0
        ? value.resetAt
        : undefined;
      return {
        action: value.action,
        providerId: remoteProviderId(value.providerId),
        memberKey: remoteMemberKey(value.memberKey),
        cause: cause as ProviderGroupRemoteCoolCause,
        ...(typeof value.model === 'string' ? { model: value.model } : {}),
        ...(resetAt !== undefined ? { resetAt } : {}),
      };
    }
    case 'leases': {
      if (!Number.isSafeInteger(value.seq) || (value.seq as number) < 0) invalidRemote('invalid seq');
      if (!Array.isArray(value.entries) || value.entries.length > PROVIDER_GROUP_REMOTE_MAX_LEASES) invalidRemote('invalid leases');
      return {
        action: 'leases',
        seq: value.seq as number,
        entries: value.entries.map((entry) => {
          const lease = remoteRecord(entry);
          return {
            sessionId: remoteSessionId(lease.sessionId),
            providerId: remoteProviderId(lease.providerId),
            memberKey: remoteMemberKey(lease.memberKey),
          };
        }),
      };
    }
    case 'bound-reserve': {
      const { model, reservePercent } = value;
      if (typeof model !== 'string' || !model || model.length > 512) invalidRemote('invalid model');
      if (typeof reservePercent !== 'number' || !Number.isInteger(reservePercent)
        || reservePercent < 1 || reservePercent > 99) invalidRemote('invalid reserve');
      return { action: 'bound-reserve', providerId: remoteProviderId(value.providerId),
        sessionId: remoteSessionId(value.sessionId), model, reservePercent };
    }
    case 'view': {
      if (value.agentKind !== undefined && (typeof value.agentKind !== 'string' || !REMOTE_AGENT_KINDS.has(value.agentKind))) {
        invalidRemote('invalid agent');
      }
      if (value.model !== undefined && (typeof value.model !== 'string' || !value.model || value.model.length > 512)) {
        invalidRemote('invalid model');
      }
      const reservePercent = value.reservePercent;
      if (reservePercent !== undefined && (!value.model || value.display !== undefined
        || typeof reservePercent !== 'number' || !Number.isInteger(reservePercent)
        || reservePercent < 1 || reservePercent > 99)) invalidRemote('invalid reserve');
      return {
        action: 'view',
        providerId: remoteProviderId(value.providerId),
        ...(value.model !== undefined ? { model: value.model } : {}),
        ...(typeof reservePercent === 'number' ? { reservePercent } : {}),
        ...(value.agentKind !== undefined ? { agentKind: value.agentKind as 'claude-code' | 'codex' | 'pi' } : {}),
        ...(value.display !== undefined ? { display: parseProviderGroupDisplayRead(value.display) } : {}),
        ...(value.includeGuestSupport === true ? { includeGuestSupport: true } : {}),
      };
    }
    case 'usage':
    case 'usage-part': {
      if (!Number.isSafeInteger(value.seq) || (value.seq as number) < 0) invalidRemote('invalid seq');
      const sinceDay = value.sinceDay ?? null;
      if (sinceDay !== null && (typeof sinceDay !== 'string' || !REMOTE_DAY.test(sinceDay))) invalidRemote('invalid since day');
      if (!Array.isArray(value.rows) || value.rows.length > PROVIDER_GROUP_REMOTE_MAX_USAGE_ROWS) invalidRemote('invalid usage rows');
      const report = { seq: value.seq as number, sinceDay: sinceDay as string | null, rows: value.rows.map(remoteUsageRow) };
      if (value.action === 'usage') return { action: 'usage', ...report };
      if (!Number.isSafeInteger(value.total) || (value.total as number) < 1
        || (value.total as number) > PROVIDER_GROUP_REMOTE_MAX_USAGE_REPORT_ROWS) invalidRemote('invalid usage total');
      if (!Number.isSafeInteger(value.offset) || (value.offset as number) < 0
        || report.rows.length === 0 || (value.offset as number) + report.rows.length > (value.total as number)) invalidRemote('invalid usage offset');
      return { action: 'usage-part', ...report, offset: value.offset as number, total: value.total as number };
    }
    case 'session-group':
      return { action: 'session-group', sessionId: remoteSessionId(value.sessionId) };
    case 'rebalance-suggestion':
      return { action: 'rebalance-suggestion', sessionId: remoteSessionId(value.sessionId) };
    case 'rebalance-preference':
      if (typeof value.enabled !== 'boolean') invalidRemote('invalid enabled');
      return { action: 'rebalance-preference', sessionId: remoteSessionId(value.sessionId), enabled: value.enabled as boolean };
    case 'rebalance-decision':
      if (typeof value.remember !== 'boolean') invalidRemote('invalid remember');
      return {
        action: 'rebalance-decision',
        sessionId: remoteSessionId(value.sessionId),
        memberKey: value.remember === false && value.clientId === undefined && isPluginGroupSwitchMemberKey(value.memberKey)
          ? value.memberKey : remoteMemberKey(value.memberKey),
        remember: value.remember as boolean,
        ...(value.clientId !== undefined ? { clientId: remoteSessionId(value.clientId) } : {}),
      };
    default:
      invalidRemote('unknown provider group action');
  }
}

export function parseProviderGroupRemotePick(raw: unknown, groupProviderId: string): ProviderGroupRemotePick {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'none' };
  const value = raw as Record<string, unknown>;
  if (value.kind === 'unavailable') {
    const limit = value.usageLimit as Partial<ProviderGroupUsageLimit> | null | undefined;
    const reset = limit?.resetAtMs;
    const valid = limit && (reset === null || (typeof reset === 'number' && Number.isSafeInteger(reset) && reset > 0));
    if (value.full === true) return { kind: 'unavailable', full: true };
    if (valid) return { kind: 'unavailable', usageLimit: { resetAtMs: reset } as ProviderGroupUsageLimit };
    const cooling = readProviderGroupCoolingInfo(value.cooling);
    return cooling ? { kind: 'unavailable', cooling } : { kind: 'unavailable' };
  }
  if (value.kind !== 'member') return { kind: 'none' };
  const member = normalizeMember(value.member, groupProviderId);
  if (!member) return { kind: 'none' };
  const label = normalizeLabel(value.label) ?? member.label ?? member.key;
  const rawContinuity = value.continuity as { id?: unknown; remainingMs?: unknown; config?: unknown } | undefined;
  const config = rawContinuity ? normalizeProviderGroupConfig(rawContinuity.config, groupProviderId) : null;
  const continuity = member.kind === 'device' && config?.members.some(row => row.key === member.key && !row.paused
    && row.agentDeviceId === member.agentDeviceId && row.providerId === member.providerId)
    && typeof rawContinuity?.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(rawContinuity.id)
    && typeof rawContinuity.remainingMs === 'number' && Number.isFinite(rawContinuity.remainingMs)
    && rawContinuity.remainingMs > 0 && rawContinuity.remainingMs <= 30 * 60_000
    ? { id: rawContinuity.id, remainingMs: rawContinuity.remainingMs, config } : undefined;
  return {
    kind: 'member',
    member: { key: member.key, kind: member.kind, agentDeviceId: member.agentDeviceId, providerId: member.providerId },
    label,
    ...(continuity ? { continuity } : {}),
  };
}

export function parseProviderGroupRemoteSessionGroup(raw: unknown): ProviderGroupSessionGroup {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const group = (raw as Record<string, unknown>).group;
  if (!group || typeof group !== 'object' || Array.isArray(group)) return null;
  const value = group as Record<string, unknown>;
  const groupDeviceId = value.groupDeviceId ?? null;
  if (groupDeviceId !== null && (
    typeof groupDeviceId !== 'string'
    || !DEVICE_ID_PATTERN.test(groupDeviceId)
    || isProviderShareAgentDeviceId(groupDeviceId)
  )) return null;
  if (!isProviderGroupProviderId(value.providerId)) return null;
  return { groupDeviceId, providerId: value.providerId };
}

const MEMBER_STATES: readonly ProviderGroupMemberState[] = ['available', 'full', 'paused', 'cooling', 'offline', 'unavailable'];
const UNAVAILABLE_REASONS: readonly ProviderGroupUnavailableReason[] = ['provider-off', 'disconnected', 'share-paused', 'share-removed'];

export function parseProviderGroupRemoteView(raw: unknown, groupProviderId: string): ProviderGroupView {
  const empty: ProviderGroupView = { providerId: groupProviderId, config: null, members: [] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
  const value = raw as Record<string, unknown>;
  const model = typeof value.model === 'string' && value.model.length > 0 && value.model.length <= 512
    ? value.model
    : undefined;
  const config = readProviderGroupSummary(value.config, groupProviderId);
  if (!config) return empty;
  const keys = new Set(config.members.map((m) => m.key));
  const count = (v: unknown, max: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(0, Math.round(v))) : 0;
  const members = (Array.isArray(value.members) ? value.members : []).flatMap((entry): ProviderGroupMemberStatus[] => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const item = entry as Record<string, unknown>;
    const key = typeof item.key === 'string' && keys.has(item.key) ? item.key : null;
    const state = MEMBER_STATES.includes(item.state as ProviderGroupMemberState) ? item.state as ProviderGroupMemberState : null;
    const member = key ? config.members.find((m) => m.key === key)! : null;
    if (!member || !state) return [];
    const reason = UNAVAILABLE_REASONS.includes(item.reason as ProviderGroupUnavailableReason)
      ? item.reason as ProviderGroupUnavailableReason
      : undefined;
    const ownerName = normalizeLabel(item.ownerName);
    const providerName = normalizeLabel(item.providerName) ?? member.providerName;
    const appVersion = readProviderGroupAppVersion(item.appVersion);
    const guestSupport = ['supported', 'needs-update', 'unknown'].includes(item.guestSupport as string)
      ? item.guestSupport as ProviderGroupGuestSupport : undefined;
    const coolingUntil = typeof item.coolingUntil === 'number' && Number.isFinite(item.coolingUntil) ? item.coolingUntil : undefined;
    const limit = item.usageLimit as Partial<ProviderGroupUsageLimit> | null | undefined;
    const reset = limit?.resetAtMs;
    const usageLimit = member.kind !== 'share' && state === 'cooling' && limit
      && (reset === null || (typeof reset === 'number' && Number.isSafeInteger(reset) && reset > 0))
      ? { resetAtMs: reset } as ProviderGroupUsageLimit : undefined;
    const quota = member.kind === 'share' ? undefined : readProviderGroupMemberQuota(item.quota);
    const fiveHourTight = quota !== undefined && item.fiveHourTight === true;
    return [{
      key: member.key,
      kind: member.kind,
      label: normalizeLabel(item.label) ?? member.label ?? member.key,
      ...(providerName ? { providerName } : {}),
      ...(ownerName ? { ownerName } : {}),
      ...(appVersion ? { appVersion } : {}),
      ...(guestSupport ? { guestSupport } : {}),
      state,
      ...(reason ? { reason } : {}),
      running: count(item.running, 10_000),
      limit: member.limit,
      ...(member.limitSet ? { limitSet: true as const } : {}),
      weight: member.weight,
      paused: member.paused,
      ...(coolingUntil !== undefined ? { coolingUntil } : {}),
      ...(usageLimit ? { usageLimit } : {}),
      ...(quota ? { quota } : {}),
      ...(model && item.belowReserve === true ? { belowReserve: true as const } : {}),
      ...(item.quotaSnapshotStale === true ? { quotaSnapshotStale: true as const } : {}),
      ...(fiveHourTight ? { fiveHourTight: true as const } : {}),
    }];
  });
  return { providerId: groupProviderId, config, members, ...(value.rosterOnly === true ? { rosterOnly: true as const } : {}), ...(model ? { model } : {}),
    ...(readProviderMetadataContinuity(raw) ? { providerContinuity: readProviderMetadataContinuity(raw) } : {}),
    ...(value.fastPolicyPending === true ? { fastPolicyPending: true } : {}) };
}
