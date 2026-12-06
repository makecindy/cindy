/**
 * configure_provider_group / configure_provider_policy 的调用方适配：只把 Agent 与插件的修改翻译成设置页用的
 * 管理命令(provider-group/management.ts)。数据、冲突检查与生效流程都属于原命令，这里只补设置页在界面上做的约束。
 */
import type { ProviderGroupChange, ProviderPolicyChange, ProviderSettingsRequest } from '@cindy/mcps';
import type {
  ProviderGroupManagementCommand,
  ProviderManagementRequest,
  ProviderShareManagementCommand,
} from '../../shared/providerManagement.js';
import {
  concurrencyLimitPatch,
  normalizeProviderGroupConfig,
  providerGroupPhysicalDeviceKey,
  PROVIDER_GROUP_DEFAULT_LIMIT,
  PROVIDER_GROUP_DEFAULT_WEIGHT,
  PROVIDER_GROUP_LOCAL_MEMBER_KEY,
  type ProviderGroupCandidate,
  type ProviderGroupConfig,
  type ProviderGroupMember,
  type ProviderGroupView,
} from '../../shared/providerGroup.js';
import type { ProviderShareVisibility } from '../../shared/providerShareInsights.js';
import { DEFAULT_ROUTE_STRATEGY } from '../../shared/routeStrategy.js';
import { withoutAccountName } from './providerReadTools.js';

export interface ProviderSettingsPorts {
  local(request: ProviderManagementRequest, assertCurrent: () => void): Promise<unknown>;
  remote(device: string, request: ProviderManagementRequest, assertCurrent: () => void): Promise<unknown>;
}

/** 提交前拒绝：与设置页不提供的操作一致，什么都没写。 */
function invalid(message: string): never {
  throw new Error(`[INVALID_CHANGE] ${message}`);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('[PRECONDITION_FAILED] Invalid provider management response');
  return value as Record<string, unknown>;
}

/** 回包里的组设置按存储规则校正一次，作为写回时的 expectedConfig。 */
function groupConfigOf(view: Record<string, unknown>, providerId: string): ProviderGroupConfig | null {
  if (view.config === null || view.config === undefined) return null;
  const config = normalizeProviderGroupConfig(view.config, providerId);
  if (!config) throw new Error('[PRECONDITION_FAILED] Invalid provider group configuration');
  return config;
}

/** 同一台电脑(分享来的按分享者那台)的成员按首次出现的位置成组，与设置页的列表一致。 */
function deviceBuckets(members: readonly ProviderGroupMember[]): Array<[string, ProviderGroupMember[]]> {
  const buckets = new Map<string, ProviderGroupMember[]>();
  for (const member of members) {
    const key = providerGroupPhysicalDeviceKey(member);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(member);
    else buckets.set(key, [member]);
  }
  return [...buckets];
}

function localDeviceIndex(buckets: ReadonlyArray<[string, ProviderGroupMember[]]>): number {
  return buckets.findIndex(([key]) => key === PROVIDER_GROUP_LOCAL_MEMBER_KEY);
}

/**
 * 设置页能做的组修改，按 ProviderGroupSection / ProviderGroupAddDialog 的规则套到读到的组上。
 * 返回要保存的完整组设置；不合规则时抛 INVALID_CHANGE。
 */
export function applyProviderGroupPatch(
  providerId: string,
  current: ProviderGroupConfig | null,
  change: Extract<ProviderGroupChange, { action: 'save' }>,
  candidates: readonly ProviderGroupCandidate[] = [],
): ProviderGroupConfig {
  if (!current && !change.add?.length) invalid('这个供应商还没有供应组；先用 candidates 查可加入项，再用 add 新建。');
  // 第一次建组：本机默认在组里(ProviderGroupAddDialog)。
  const next: ProviderGroupConfig = current
    ? { ...current, members: current.members.map(member => ({ ...member })) }
    : { strategy: DEFAULT_ROUTE_STRATEGY, autoSwitch: true, members: [{
      key: PROVIDER_GROUP_LOCAL_MEMBER_KEY, kind: 'local', agentDeviceId: null, providerId,
      limit: PROVIDER_GROUP_DEFAULT_LIMIT, weight: PROVIDER_GROUP_DEFAULT_WEIGHT, paused: false,
    }] };
  if (change.add && change.remove?.some(key => change.add!.includes(key))) invalid('同一成员不能同时加入和移出。');
  if (change.add) {
    const byKey = new Map(candidates.map(candidate => [candidate.key, candidate]));
    for (const key of change.add) {
      if (next.members.some(member => member.key === key)) invalid('要加入的成员已经在组里。');
      const candidate = byKey.get(key);
      if (!candidate || candidate.blocked) invalid('只能加入 candidates 里未被 blocked 的同一供应商。');
      next.members.push({
        key: candidate.key, kind: candidate.kind, agentDeviceId: candidate.agentDeviceId, providerId: candidate.providerId,
        label: candidate.label, providerName: candidate.providerName,
        ...(candidate.hostDeviceId ? { hostDeviceId: candidate.hostDeviceId } : {}),
        limit: PROVIDER_GROUP_DEFAULT_LIMIT, weight: PROVIDER_GROUP_DEFAULT_WEIGHT, paused: false,
      });
    }
  }
  if (change.remove) {
    for (const key of change.remove) {
      const member = next.members.find(entry => entry.key === key);
      if (!member) invalid('要移出的成员不在组里。');
      if (member.kind === 'local') invalid('本机不能移出组；不想让它接外部任务可用 update 暂停。');
    }
    next.members = next.members.filter(member => !change.remove!.includes(member.key));
    if (next.members.length === 0) invalid('移出后组里没有成员；删除整个组请用 delete。');
  }
  if (change.strategy) next.strategy = change.strategy;
  if (change.autoSwitch !== undefined) next.autoSwitch = change.autoSwitch;
  if (change.allowFast !== undefined) next.allowFast = change.allowFast;
  for (const update of change.update ?? []) {
    const member = next.members.find(entry => entry.key === update.key);
    if (!member) invalid('要修改的成员不在组里。');
    if (update.weight !== undefined && next.strategy !== 'weighted') {
      invalid('权重只在组选法为 weighted 时生效，设置页也只在这时提供。');
    }
    if (update.paused !== undefined) member.paused = update.paused;
    if (update.weight !== undefined) member.weight = update.weight;
    if (update.limit !== undefined) {
      const patch = concurrencyLimitPatch(update.limit);
      member.limit = patch.limit;
      if (patch.limitSet) member.limitSet = true;
      else delete member.limitSet;
    }
  }
  if (change.order) {
    const byKey = new Map(next.members.map(member => [member.key, member]));
    if (change.order.length !== byKey.size || change.order.some(key => !byKey.has(key))) {
      invalid('order 必须恰好列出保存后组里的全部成员 key。');
    }
    const before = deviceBuckets(next.members);
    const after = deviceBuckets(change.order.map(key => byKey.get(key)!));
    // 设置页拖动时本机与别的电脑各占各的位置(ProviderGroupSection reorderDevices)。
    if (localDeviceIndex(before) !== localDeviceIndex(after)) invalid('本机所在的位置不能和其它电脑互换。');
    next.members = after.flatMap(([, members]) => members);
  }
  return next;
}

function redactView(view: Record<string, unknown>, redact: boolean): Record<string, unknown> {
  if (!redact) return view;
  const group = view as unknown as ProviderGroupView;
  return { ...view, members: Array.isArray(group.members) ? group.members.map(withoutAccountName) : group.members,
    config: group.config ? { ...group.config, members: group.config.members.map(withoutAccountName) } : group.config };
}

const PUBLIC_READ_CODES = new Set(['UNSUPPORTED_CAPABILITY', 'NOT_FOUND', 'PERMISSION_DENIED', 'PRECONDITION_FAILED',
  'HOST_NOT_READY', 'INVALID_PARAMS', 'DEVICE_LINK_NOT_CONNECTED', 'DEVICE_LINK_DEVICE_OFFLINE', 'DEVICE_LINK_TIMEOUT',
  'REMOTE_AGENT_UNAVAILABLE']);
function readErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  const code = /^\[([A-Z_]+)\]/.exec(message)?.[1] ?? message;
  return PUBLIC_READ_CODES.has(code) ? code : 'UNAVAILABLE';
}

/** Caller adapter only: the settings page's management commands own data and business rules. */
export async function runProviderSettingsRequest(request: ProviderSettingsRequest, ports: ProviderSettingsPorts,
  assertCurrent: () => void, redactAccountNames = false): Promise<Record<string, unknown>> {
  const deviceId = request.device ?? 'local';
  const remote = deviceId !== 'local';
  const { providerId } = request;
  const scope = { scope: remote ? 'remote' : 'local', deviceId, providerId };
  const call = async (command: ProviderManagementRequest) => {
    assertCurrent();
    const result = remote ? await ports.remote(deviceId, command, assertCurrent) : await ports.local(command, assertCurrent);
    assertCurrent();
    return result;
  };
  const group = (command: ProviderGroupManagementCommand) => call({ action: 'manage-group', command });
  const share = (command: ProviderShareManagementCommand) => call({ action: 'manage-share', command });
  const fastPolicy = async () => {
    const policy = record(await share({ action: 'get-fast-policy', providerId }));
    return { supported: policy.supported === true, allowFast: policy.allowFast !== false };
  };

  if (request.target === 'policy') return { ...scope, ...await runPolicy(request.change) };
  const change = request.change;
  if (change.action === 'candidates') {
    const list = await group({ action: 'candidates', providerId });
    if (!Array.isArray(list)) throw new Error('[PRECONDITION_FAILED] Invalid provider group candidates');
    const candidates = list as ProviderGroupCandidate[];
    return { ...scope, candidates: redactAccountNames ? candidates.map(withoutAccountName) : candidates };
  }
  const view = record(await group({ action: 'get', providerId }));
  if (change.action === 'get') return { ...scope, group: redactView(view, redactAccountNames) };
  const current = groupConfigOf(view, providerId);
  if (change.action === 'delete') {
    if (!current) throw new Error('[NOT_FOUND] This provider has no group');
    const result = record(await group({ action: 'delete-if-current', providerId, expectedConfig: current }));
    return { ...scope, deleted: true, group: redactView(result, redactAccountNames) };
  }
  // 设置页只在供应商支持 Fast 开关时显示组级开关(ProviderShareManagePage fastPolicySupported)。
  if (change.allowFast !== undefined && !(await fastPolicy()).supported) {
    throw new Error('[UNSUPPORTED_CAPABILITY] Fast policy is not available for this provider');
  }
  let candidates: ProviderGroupCandidate[] = [];
  if (change.add?.length) {
    const list = await group({ action: 'candidates', providerId });
    if (!Array.isArray(list)) throw new Error('[PRECONDITION_FAILED] Invalid provider group candidates');
    candidates = list as ProviderGroupCandidate[];
  }
  const config = applyProviderGroupPatch(providerId, current, change, candidates);
  // expectedConfig 是这次读到的组：读后被设置页或其他电脑改过时，原命令拒绝写入(PROVIDER_GROUP_CHANGED)。
  const saved = record(await group({ action: 'save-if-current', providerId, config, expectedConfig: current }));
  return { ...scope, saved: true, group: redactView(saved, redactAccountNames) };

  async function runPolicy(change: ProviderPolicyChange): Promise<Record<string, unknown>> {
    if (change.action === 'get') {
      // 两个开关在设置页各自读取、各自失败；一个读不到不影响另一个。
      const settle = async <T>(read: () => Promise<T>): Promise<T | { error: string }> => {
        try {
          return await read();
        } catch (error) {
          assertCurrent();
          return { error: readErrorCode(error) };
        }
      };
      const allowFast = await settle(fastPolicy);
      const shareVisibility = await settle(async () => {
        const visibility = record(await share({ action: 'get-visibility', providerId }));
        return { quota: visibility.quota === true, usage: visibility.usage === true };
      });
      return {
        allowFast: 'error' in allowFast || allowFast.supported ? allowFast : { supported: false },
        shareVisibility,
      };
    }
    if (change.setting === 'allowFast') {
      if (!(await fastPolicy()).supported) throw new Error('[UNSUPPORTED_CAPABILITY] Fast policy is not available for this provider');
      const result = record(await share({ action: 'set-fast-policy', providerId, allowFast: change.value }));
      return { setting: 'allowFast', allowFast: { supported: true, allowFast: result.allowFast !== false } };
    }
    const visibility: Partial<ProviderShareVisibility> = {
      ...(change.value.quota !== undefined ? { quota: change.value.quota } : {}),
      ...(change.value.usage !== undefined ? { usage: change.value.usage } : {}),
    };
    const result = record(await share({ action: 'set-visibility', providerId, visibility }));
    return { setting: 'shareVisibility', shareVisibility: { quota: result.quota === true, usage: result.usage === true } };
  }
}
