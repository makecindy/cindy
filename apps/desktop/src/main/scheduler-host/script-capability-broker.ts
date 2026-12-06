import { projectForScheduledTask, type ScheduleProjectLookup } from './scheduleProject.js';
import type { ResidentLeaseStore } from './resident-lease-store.js';
import { readGithub } from '../git-context/githubReadRuntime';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';

import type { AgentKind, Schedule, ScriptCapability } from '@cindy/maker-scheduler';
import { AUTO_REVIEW_DELEGATED_CONTINUATION } from '@cindy/maker-core';
import { providerReadInputSchema, providerShareMembersInputSchema, providerShareModelAccessInputSchema,
  subscriptionUsageInputSchema, projectProviderReadError, projectProviderSharingError,
  projectSubscriptionUsageError, type ProviderSharingRequest } from '@cindy/mcps';

import type { GhostToolCallResult } from '../../shared/ghost.js';
import { hasDeliveryNamespace, installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { validateFsRelPath } from '../cindy-brain/fsSlot.js';
import { assertReviewSessionExternalInputAllowed } from '../reviewer/reviewSessionInputPolicy';
import { type ResidentStateStoreShape } from './resident-state-store.js';
import { isManagedScheduledTarget } from './restore-target';
import { runProviderSharingRequest, type ProviderSharingPorts } from '../mcp-integrations/providerSharingTools.js';
import { runProviderReadRequest, type ProviderReadPorts } from '../mcp-integrations/providerReadTools.js';
import { runSubscriptionUsageRequest, type SubscriptionUsageRemotePorts } from '../mcp-integrations/subscriptionUsageRemote.js';
import type { ProviderGroupLocalCommand } from '../../shared/providerGroup.js';
import type { ScriptCapabilityBroker, ScriptCapabilityCall } from './script-runner.desktop';
// model 兜底与 runner 同源(2026-06 曾因多份拷贝不同步导致 UI 显示与实跑模型不一致)

export interface SchedulerScriptRuntime {
  findTrustedXdGhostForScript: typeof import('../cindy-brain/index.js').findTrustedXdGhostForScript;
  getGhostCardService: typeof import('../cindy-brain/index.js').getGhostCardService;
  getGhostPipeDispatcher: typeof import('../cindy-brain/index.js').getGhostPipeDispatcher;
  tryGetOrcaCollabService: () => Pick<NonNullable<ReturnType<typeof import('../maker-ipc/register.js').tryGetOrcaCollabService>>, 'sendToSession'> | null;
  /** Host can omit the Desktop collaboration service without advertising dispatch. */
  sessionDispatchAvailable?: () => boolean;
  getSessionRowSnapshotStrict: typeof import('../localDb/sessionDispatchSnapshot.js').getSessionRowSnapshotStrict;
  restoreArchivedSessionForSend: typeof import('../localDb/ipc/sessions').restoreArchivedSessionForSend;
  /** 自动化自身状态文件存储（state.get/state.set）；未装配时两项能力不可用。 */
  residentStateStore?: ResidentStateStoreShape | (() => ResidentStateStoreShape | undefined);
  /** 代次凭证：能力调用必须持有当前租约代次（spec「代次凭证」）。 */
  residentLeaseStore?: ResidentLeaseStore | (() => ResidentLeaseStore | undefined);
  /** 用户通知通道（notify 能力）；未装配时 notify 不可用。 */
  notifyUser?: (input: { schedule: Schedule; title: string; body: string }) => void | Promise<void>;
  settings?: {
    captureScope(): () => void;
    deviceId(): string;
    usage: typeof import('../subscription-accounts/runtime.js').readSubscriptionUsage;
    remoteUsage?: SubscriptionUsageRemotePorts['remote'];
    shares: ProviderSharingPorts['command'];
    group(command: ProviderGroupLocalCommand): Promise<unknown>;
    remote: ProviderReadPorts['remote'];
  };
}

type DispatchEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

interface BrokerError extends Error {
  code: string;
}

function fail(code: string, message: string): never {
  const error = new Error(message) as BrokerError;
  error.code = code;
  throw error;
}

/** 惰性解析状态存储（可为实例或工厂；工厂结果不缓存，每态调用独立求值）。 */
const resolvedResidentStores = new WeakMap<
  object,
  ResidentStateStoreShape | null
>;

/**
 * 解析 runtime 上的状态存储：实例直接用；工厂函数解析一次并按 runtime 缓存，
 * 避免 available 检查与每次 call 重复构造（工厂可能有副作用）。
 */
function resolveResidentStateStore(
  runtime: Pick<SchedulerScriptRuntime, 'residentStateStore'>,
): ResidentStateStoreShape | undefined {
  const cached = resolvedResidentStores.get(runtime);
  if (cached !== undefined) return cached ?? undefined;
  const raw = runtime.residentStateStore;
  const store = typeof raw === 'function' ? raw() : raw;
  resolvedResidentStores.set(runtime, store ?? null);
  return store ?? undefined;
}

function requireCapability(
  granted: ReadonlySet<ScriptCapability>,
  capability: ScriptCapability,
): void {
  if (!granted.has(capability)) fail('CAPABILITY_DENIED', `capability not granted: ${capability}`);
}

function requireString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== 'string' || !value.trim()) fail('INVALID_ARGS', `${key} is required`);
  return value;
}

function optionalStringArray(params: Record<string, unknown>, key: string): string[] | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    fail('INVALID_ARGS', `${key} must be a string array`);
  }
  return value as string[];
}

function rejectHostOwnedParams(params: Record<string, unknown>, keys: string[]): void {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(params, key)) {
      fail('INVALID_ARGS', `${key} is host-owned and cannot be set by scripts`);
    }
  }
}

/**
 * 脚本通道的意识调用包装(2026-08-04):自铸 callId 并向 cardService 登记
 * scriptWorkdir(= schedule.workingDir)——意识在调用内经 fs 槽 root:'workdir'
 * 泄洪落盘(如大结果 out_file)时,主机凭这个 callId 把写入钳在该目录内;
 * 交卷后 finalize 记账,条目随宽限窗+懒清扫失效(在途有效、用完即废,与
 * 会话通道同一本账)。不 finalize 的话条目永驻,callId 永久有效——绝不允许。
 *
 * active 登记簿(runId → 在途 callId):供 runner 在本轮 fire 终结(放弃等待
 * 在途调用)时按 run finalize——否则 runner 的 30s drain 截止后,调用要等
 * pipeDispatcher 超时(上限 GHOST_PIPE_CALL_MAX_TOTAL_MS = 30min)才交卷,
 * 这段 gap 里旧 callId 仍有写权而下一轮 fire 可能已开始(review P1)。
 * runId 缺省(非 runner 调用方)归入共享桶,保持原行为。
 */
async function callGhostForScript(
  runtime: SchedulerScriptRuntime,
  request: { ghostId: string; tool: string; args: Record<string, unknown> },
  schedule: Pick<Schedule, 'workingDir'>,
  runId: string,
  active: Map<string, Set<string>>,
  writePath: string | null,
): Promise<GhostToolCallResult> {
  const ghost = runtime.findTrustedXdGhostForScript(request.ghostId);
  const pendingLegacy = ghost?.namespaceState === 'pending'
    && !hasDeliveryNamespace(ghost) && ghost.approval.state === 'approved';
  // Unconfirmed still projects the last namespace. That is not a grant.
  if (!ghost || ghost.manifest.id !== request.ghostId || ghost.namespaceState === 'unconfirmed' ||
      (ghost.namespace !== 'xd' && !pendingLegacy)) {
    fail('GHOST_NOT_FOUND', 'XD plugin ' + request.ghostId + ' is not available in the current session');
  }
  const ghostId = installedGhostStoragePart(ghost);
  const callId = randomUUID();
  // 登记值与 script-runner 的 spawn cwd 严格同源(同一字符串,不 trim 改写):
  // POSIX 允许首尾空白的目录名,trim 后登记会让授权根与脚本实际 cwd 分叉
  // (review)。trim 只用于「全空白 = 未配置」判空;相对/畸形按 null 登记
  // (fs 槽会以「脚本通道未配置有效的工作目录」拒写,查询本身不受影响)。
  // writePath(= 脚本显式声明的 out_file)是唯一可写目标:只有显式带 out_file
  // 的调用才挂写窗,且 fs 槽只放行恰好等于它的路径——调用在途期间插件也
  // 写不了根内其它文件(经四轮 review 收敛的最小授权口径)。纯写方法
  // (add_comment)与无 out_file 契约的 feishu 方法传 null:不挂写窗;读调用
  // 不带 out_file 时若触发插件自动泄洪,只是回落 truncated,无回归。
  const rawWorkdir = typeof schedule.workingDir === 'string' ? schedule.workingDir : '';
  const scriptWorkdir = writePath !== null && rawWorkdir.trim() && isAbsolute(rawWorkdir) ? rawWorkdir : null;
  const cardService = runtime.getGhostCardService();
  cardService.registerCall(callId, {
    ghostId,
    toolUseId: null,
    sessionId: null,
    scriptWorkdir,
    scriptWritePath: scriptWorkdir === null ? null : writePath,
    channel: 'script',
  });
  let bucket = active.get(runId);
  if (!bucket) {
    bucket = new Set();
    active.set(runId, bucket);
  }
  bucket.add(callId);
  try {
    return await runtime.getGhostPipeDispatcher().callGhostTool({ ...request, ghostId, callId });
  } finally {
    bucket.delete(callId);
    // 只删自己那一份:同一代次的执行体在取消后仍存活,新调用 B 会以同一
    // runId 建新集合;旧调用 A 收尾时若无条件 delete(runId),会把 B 的
    // 集合一起删掉,B 就再也收不回来(带 out_file 的 B 能在事件结束后
    // 继续写文件)。比较后删除让 A 只清理自己的桶(review P1)。
    if (bucket.size === 0 && active.get(runId) === bucket) active.delete(runId);
    cardService.finalizeCall(callId);
  }
}

/**
 * out_file 可选参数校验:脚本指定的大结果落盘相对路径(相对 schedule 工作
 * 目录)。与 fs 槽同一口径(validateFsRelPath),拒绝原因原样回给脚本。
 */
function optionalOutFile(params: Record<string, unknown>): string | undefined {
  const value = params.out_file;
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) fail('INVALID_ARGS', 'out_file must be a non-empty string');
  const reason = validateFsRelPath(value);
  if (reason) fail('INVALID_ARGS', `out_file ${reason}`);
  return value;
}

/**
 * 飞书能力走 xd-feishu 意识 ghost pipe(2026-07-17 起,与 callJira 同套路):
 * 主机飞书 token 链已随 refresh-feishu 退役,工具真身与凭证(OAuth broker)
 * 都在意识侧。意识 call_tool 的交付形状是 { data } 包裹(超大结果为
 * saved_to / truncated 形态)——这里解开 data,保持脚本可见形状与老
 * registry 直调一致;非 data 形态原样透传(自带 hint,脚本能看懂)。
 */
async function callFeishu(
  runtime: SchedulerScriptRuntime,
  name: string,
  args: Record<string, unknown>,
  schedule: Pick<Schedule, 'workingDir'>,
  runId: string,
  active: Map<string, Set<string>>,
): Promise<unknown> {
  const result = await callGhostForScript(
    runtime,
    { ghostId: 'xd-feishu', tool: 'call_tool', args: { name, args } },
    schedule,
    runId,
    active,
    // feishu 方法没有 out_file 契约,不挂写窗(收窄口径见 callGhostForScript
    // 头注释;插件若自动泄洪会回落 truncated,与未挂写窗前的行为一致)。
    null,
  );
  if (!result.ok) fail(result.errorCode, result.message);
  const payload = result.result as { data?: unknown } | null | undefined;
  return payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload;
}

async function callJira(
  runtime: SchedulerScriptRuntime,
  args: Record<string, unknown>,
  schedule: Pick<Schedule, 'workingDir'>,
  runId: string,
  active: Map<string, Set<string>>,
  writePath: string | null,
): Promise<unknown> {
  const result = await callGhostForScript(
    runtime,
    { ghostId: 'xd-atlassian', tool: 'jira_issues', args },
    schedule,
    runId,
    active,
    writePath,
  );
  if (!result.ok) fail(result.errorCode, result.message);
  return result.result;
}

/**
 * 方法目录(单一来源):host.capabilities 的自省输出,脚本靠它"先发现再调用"。
 * 新增方法时同步补一行——目录漏登记 = 脚本发现不了(broker case 才是执行真身)。
 */
const SCRIPT_METHOD_CATALOG: ReadonlyArray<{
  method: string;
  capability: ScriptCapability | null;
  params: string;
  description: string;
}> = [
  ...(['get_pr_status', 'get_pr_changes', 'get_pr_details'] as const).map(name => ({ method: `github.${name}`, capability: 'github.read' as const, params: '{pr:{url}|{repo,number},freshness?,kind?,after?,limit?,item?}', description: '读取与界面共用的 GitHub 状态/变化/详情；不关联任务、不启动监听，读取不确认投递' })),
  { method: 'host.capabilities', capability: null, params: '{}', description: '自省:返回协议版本、本任务已授予的能力、可用方法目录' },
  { method: 'settings.list_provider_share_members', capability: 'settings.read', params: '{providerId?,device?}', description: '读取自己分享的成员；沿原无用量名单入口，不激活页面轮询' },
  { method: 'settings.get_provider_share_model_access', capability: 'settings.read', params: '{providerId,memberId,device?}', description: '读取分享成员的模型范围' },
  { method: 'usage.get_subscription_usage', capability: 'usage.read', params: '{providerId?,device?}', description: '只读本机或同账号已授权电脑的订阅额度白名单投影；含套餐和额度窗口，不含登录邮箱、目录、账号指纹或凭证' },
  { method: 'usage.get_provider_usage_history', capability: 'usage.read', params: '{providerId,device?}', description: '读取本机或同账号已授权电脑的原 usage-history 与 coverageStart；缺失不是零，筛选汇总由脚本完成' },
  { method: 'usage.get_provider_group', capability: 'usage.read', params: '{providerId,device?}', description: '读取本机或同账号已授权电脑的原组状态和已知额度；自动名称沿原投影去订阅身份，缺少额度表示未知' },
  { method: 'jira.get', capability: 'jira.read', params: '{issue_key, fields?, out_file?}', description: '按 key 读单条 Jira issue(out_file = 结果落盘到工作目录的相对路径)' },
  { method: 'jira.search_jql', capability: 'jira.read', params: '{jql, fields?, max_results?≤100, next_page_token?, out_file?}', description: 'JQL 搜索(大结果集用 next_page_token 分页,或 out_file 落盘后自行读回)' },
  { method: 'jira.add_comment', capability: 'jira.comment', params: '{issue_key, body_text | body_adf}', description: '向 Jira issue 添加评论;body_text 纯文本与 body_adf(ADF 文档对象,支持 @mention)恰好二选一' },
  { method: 'feishu.recent_chats', capability: 'feishu.read', params: '{count?≤50}', description: '按活跃时间倒序列最近飞书会话' },
  { method: 'feishu.recent_messages', capability: 'feishu.read', params: '{chat_id, count?≤50, start_time?}', description: '拉指定飞书会话最近消息(新→旧,start_time 增量)' },
  { method: 'sessions.dispatch', capability: 'sessions.dispatch', params: '{message, title?, target_session_id?, idempotency_key?, silent?}', description: '创建或唤醒 Cindy 会话并投递消息（silent=true 时本轮静默，正常完成不进收件箱待处理）' },
  { method: 'state.get', capability: 'state.get', params: '{key}', description: '读本自动化自己状态文件里的一个键（文件缺失或键不存在返回 null）；与其他自动化完全隔离' },
  { method: 'state.set', capability: 'state.set', params: '{key,value}', description: '合并写入本自动化状态文件的一个键；原子写入，整个文件上限 256 KB，超限整体拒绝且原状态不变' },
  { method: 'notify', capability: 'notify', params: '{title,body}', description: '经桌面通知通道发一条用户通知，标题里标明自动化名称；每个执行体每小时最多 10 条，超出拒绝' },
];

/**
 * Narrow host capability broker for scheduler scripts. It maps stable script
 * methods to current host APIs and rejects every method/action not listed here.
 */
export class SchedulerScriptCapabilityBroker implements ScriptCapabilityBroker {
  /** 在途脚本通道调用登记簿:runId → callId 集(runner 按 run 收口用)。 */
  private readonly activeScriptCallIds = new Map<string, Set<string>>();
  /** notify 限流：执行体键 → 最近一小时内的发送时刻（滑动窗口）。 */
  private readonly notifyTimestamps = new Map<string, number[]>();

  constructor(private readonly deps: {
    projectForNewTask?: ScheduleProjectLookup;
    resolveDefaultModelRoute?: (
      agent: AgentKind,
      preferredProviderId?: string | null,
    ) => Promise<{ model: string; providerId: string | null; catalogKnown?: boolean } | null>;
  }, private readonly runtime: SchedulerScriptRuntime) {}

  /** 新建任务的配置:模型留空时按新建任务口径实时解析,不写死型号。 */
  private async createDefaultsFor(schedule: Schedule) {
    const modelGroup = schedule.modelGroup?.trim() || undefined;
    const hasRemoteFallback = Boolean(schedule.modelAgentDeviceId ?? schedule.agentDeviceId);
    if (!modelGroup && hasRemoteFallback) {
      fail('PRECONDITION_FAILED', 'script execution does not support remote model sources; select a local model before switching modes');
    }
    const scheduleAgentKind = schedule.modelAgentKind ?? schedule.agentKind;
    // 插件引擎不用于脚本执行(保存时已拒绝)；旧数据走到这里也明确拒绝，不当成内置引擎。
    if (!modelGroup && scheduleAgentKind === 'acp') fail('PRECONDITION_FAILED', 'script execution does not support plugin engines');
    const fallbackAgentKind: AgentKind | null = scheduleAgentKind === 'acp' ? null : scheduleAgentKind;
    const canUseSavedFallback = !hasRemoteFallback && fallbackAgentKind !== null;
    const explicitProviderId = canUseSavedFallback ? (schedule.providerId?.trim() || null) : null;
    const savedModel = canUseSavedFallback ? (schedule.model?.trim() || '') : '';
    const dynamicDefaultRoute = !savedModel && canUseSavedFallback
      ? await this.deps.resolveDefaultModelRoute?.(fallbackAgentKind, explicitProviderId) ?? null
      : null;
    const model = savedModel || dynamicDefaultRoute?.model || '';
    if (!model && !modelGroup) fail('PRECONDITION_FAILED', `${scheduleAgentKind} has no connected model source`);
    return {
      agentKind: fallbackAgentKind ?? 'codex',
      model,
      providerId: explicitProviderId ?? dynamicDefaultRoute?.providerId ?? null,
      effort: canUseSavedFallback ? (schedule.effort as DispatchEffort | undefined) : undefined,
      fastMode: canUseSavedFallback ? (schedule.fastMode ?? false) : false,
      workingDir: schedule.workingDir ?? '',
      ...await projectForScheduledTask(schedule, this.deps.projectForNewTask),
      permissionMode: 'bypassPermissions' as const,
      ...(modelGroup && schedule.primaryHostKey?.trim() ? { modelGroupLocalOnly: true as const } : {}),
    };
  }

  /**
   * runner 判定本轮 fire 终结(drain 截止/abort/超时放弃等待在途调用)时调用:
   * 让**本 run** 的残留脚本通道 callId 立即失去写盘授权,不等 pipeDispatcher
   * 超时(上限 30min)——runId 维度隔离:broker 是单例而 scheduler 可并发跑
   * 多个 schedule(DEFAULT_MAX_CONCURRENT_RUNS=8),误清并发 run 的在途 callId
   * 会把别家插件的合法写盘拒成「已过期」(review P1 第二轮)。
   * cardService.finalizeCall 幂等:被提前 finalize 的调用之后正常交卷不受影响
   * (dispatcher 配对账本独立)。
   */
  /** 代次校验：调用方声明的代次必须等于当前租约；不符即拒（旧代次调不动任何工具）。 */
  private async assertResidentGeneration(context: { schedule: Schedule; generation?: number }): Promise<void> {
    if (context.generation === undefined) return;
    const raw = this.runtime.residentLeaseStore;
    const store = typeof raw === 'function' ? raw() : raw;
    if (!store) return;
    const lease = await store.read(context.schedule.id);
    if (!lease || lease.generation !== context.generation) {
      fail('STALE_GENERATION', `resident generation ${context.generation} is no longer current`);
    }
  }

  finalizeActiveCalls(runId: string): void {
    const bucket = this.activeScriptCallIds.get(runId);
    if (!bucket || bucket.size === 0) return;
    const cardService = this.runtime.getGhostCardService();
    for (const callId of bucket) cardService.finalizeCall(callId);
    // 与 callGhostForScript 的收尾同一口径:只移除本次读到的桶,别把同一
    // runId 下后来新建的登记集合一起丢掉。
    if (this.activeScriptCallIds.get(runId) === bucket) this.activeScriptCallIds.delete(runId);
  }

  async call(
    request: ScriptCapabilityCall,
    granted: ReadonlySet<ScriptCapability>,
    context: { schedule: Schedule; runId?: string; generation?: number },
  ): Promise<unknown> {
    const params = request.params;
    // 代次门卫放在所有方法之前：旧执行体的通道连元方法和只读工具都不该再触达。
    // 非 resident 调用保持同步登记（无代次时不插入微任务边界，既有通道时序不变）。
    if (context.generation !== undefined) await this.assertResidentGeneration(context);
    // runId 维度隔离:scheduler 并发跑多个 schedule 时,broker 单例的在途
    // 登记簿按 run 分桶,finalizeActiveCalls 只收本 run(缺省进共享桶)。
    const runId = context.runId ?? '';
    switch (request.method) {
      case 'host.capabilities':
        // 元方法,免授权(纯自省、无副作用、不触达外部系统):脚本先 list 再决定怎么 call。
        return {
          protocol: 'cindy-script/1',
          granted: [...granted].sort(),
          methods: SCRIPT_METHOD_CATALOG.map((entry) => ({
            ...entry,
            available: entry.capability === null || (granted.has(entry.capability)
              && ((entry.capability !== 'settings.read' && entry.capability !== 'usage.read') || !!this.runtime.settings)
              && (entry.capability !== 'sessions.dispatch' || this.runtime.sessionDispatchAvailable?.() !== false)
              && (!entry.capability.startsWith('state.') || !!resolveResidentStateStore(this.runtime))
              && (entry.capability !== 'notify' || !!this.runtime.notifyUser)),
          })),
        };
      case 'settings.list_provider_share_members':
      case 'settings.get_provider_share_model_access':
      case 'usage.get_subscription_usage':
      case 'usage.get_provider_usage_history':
      case 'usage.get_provider_group': {
        requireCapability(granted, request.method.startsWith('usage.') ? 'usage.read' : 'settings.read');
        const settings = this.runtime.settings;
        if (!settings) fail('UNSUPPORTED_CAPABILITY', 'Host reads are unavailable on this host');
        const assertCurrent = settings.captureScope();
        if (request.method === 'usage.get_subscription_usage') {
          const input = subscriptionUsageInputSchema.safeParse(params);
          if (!input.success) fail('INVALID_ARGS', input.error.message);
          try {
            return await runSubscriptionUsageRequest(
              {
                ...input.data,
                device: input.data.device === settings.deviceId() ? 'local' : input.data.device,
              },
              {
                local: settings.usage,
                remote: settings.remoteUsage,
              },
              assertCurrent,
              assertCurrent,
            );
          } catch (error) {
            const failure = projectSubscriptionUsageError(error);
            fail(failure.code, failure.message);
          }
        }
        if (request.method === 'settings.list_provider_share_members' || request.method === 'settings.get_provider_share_model_access') {
          let input: ProviderSharingRequest;
          if (request.method === 'settings.list_provider_share_members') {
            const parsed = providerShareMembersInputSchema.safeParse(params);
            if (!parsed.success) fail('INVALID_ARGS', parsed.error.message);
            input = { action: 'members', ...parsed.data };
          } else {
            const parsed = providerShareModelAccessInputSchema.safeParse(params);
            if (!parsed.success) fail('INVALID_ARGS', parsed.error.message);
            input = { action: 'get-models', ...parsed.data };
          }
          input.device = input.device === settings.deviceId() ? 'local' : input.device;
          return runProviderSharingRequest(input, {
            command: settings.shares,
            remote: (deviceId, command, guard) => settings.remote(deviceId, { action: 'manage-share', command }, guard),
          }, assertCurrent).catch(error => {
            const failure = projectProviderSharingError(error);
            fail(failure.code, failure.message);
          });
        }
        const input = providerReadInputSchema.safeParse(params);
        if (!input.success) fail('INVALID_ARGS', input.error.message);
        return runProviderReadRequest({ action: request.method === 'usage.get_provider_group' ? 'group' : 'usage-history',
          ...input.data, device: input.data.device === settings.deviceId() ? 'local' : input.data.device }, {
          local: (input, guard) => {
            guard();
            return input.action === 'manage-share' ? settings.shares(input.command, guard) : settings.group(input.command);
          },
          remote: settings.remote,
        }, assertCurrent, true).catch(error => {
          const failure = projectProviderReadError(error);
          fail(failure.code, failure.message);
        });
      }
      case 'github.get_pr_status':
      case 'github.get_pr_changes':
      case 'github.get_pr_details': {
        requireCapability(granted, 'github.read');
        if (params.device && params.device !== 'local') fail('INVALID_ARGS', 'Scripts read GitHub on their execution computer');
        return readGithub(request.method.slice(7) as 'get_pr_status' | 'get_pr_changes' | 'get_pr_details', params);
      }
      case 'jira.get': {
        requireCapability(granted, 'jira.read');
        const fields = optionalStringArray(params, 'fields');
        const outFile = optionalOutFile(params);
        return callJira(this.runtime, {
          action: 'get',
          issue_key: requireString(params, 'issue_key'),
          ...(fields ? { fields } : {}),
          ...(outFile ? { out_file: outFile } : {}),
        }, context.schedule, runId, this.activeScriptCallIds, outFile ?? null);
      }
      case 'jira.search_jql': {
        requireCapability(granted, 'jira.read');
        const maxResults = params.max_results;
        if (
          maxResults !== undefined &&
          (typeof maxResults !== 'number' || !Number.isInteger(maxResults) || maxResults <= 0 || maxResults > 100)
        ) {
          fail('INVALID_ARGS', 'max_results must be an integer between 1 and 100');
        }
        const nextPageToken = params.next_page_token;
        if (nextPageToken !== undefined && (typeof nextPageToken !== 'string' || !nextPageToken.trim())) {
          fail('INVALID_ARGS', 'next_page_token must be a non-empty string');
        }
        const fields = optionalStringArray(params, 'fields');
        const outFile = optionalOutFile(params);
        return callJira(this.runtime, {
          action: 'search_jql',
          jql: requireString(params, 'jql'),
          ...(fields ? { fields } : {}),
          ...(maxResults === undefined ? {} : { max_results: maxResults }),
          // 大结果集意识侧会整包截断(deliver 50K chars),脚本靠分页拿全量;
          // 或传 out_file 让意识把整包落盘到 schedule 工作目录,脚本自己读回。
          ...(nextPageToken === undefined ? {} : { next_page_token: nextPageToken }),
          ...(outFile ? { out_file: outFile } : {}),
        }, context.schedule, runId, this.activeScriptCallIds, outFile ?? null);
      }
      case 'jira.add_comment': {
        requireCapability(granted, 'jira.comment');
        const issueKey = requireString(params, 'issue_key');
        // body_text / body_adf 恰好二选一。body_adf 校验「非 null、非数组的
        // object」:经 JSONL 协议到达的 object 必为 plain object(JSON.parse
        // 产物,Date/Map/class 实例穿不过协议边界),无需更严;文档结构由
        // Jira 侧把关(下游 xd-atlassian add_comment 本就支持 body_adf)。
        const hasBodyText = params.body_text !== undefined;
        const hasBodyAdf = params.body_adf !== undefined;
        if (hasBodyText === hasBodyAdf) {
          fail('INVALID_ARGS', 'provide exactly one of body_text or body_adf (both or neither given)');
        }
        if (hasBodyAdf) {
          const bodyAdf = params.body_adf;
          if (typeof bodyAdf !== 'object' || bodyAdf === null || Array.isArray(bodyAdf)) {
            fail('INVALID_ARGS', 'body_adf must be an ADF document object');
          }
          return callJira(this.runtime, { action: 'add_comment', issue_key: issueKey, body_adf: bodyAdf }, context.schedule, runId, this.activeScriptCallIds, null);
        }
        return callJira(this.runtime, {
          action: 'add_comment',
          issue_key: issueKey,
          body_text: requireString(params, 'body_text'),
        }, context.schedule, runId, this.activeScriptCallIds, null);
      }
      case 'feishu.recent_chats': {
        // 按活跃时间倒序列最近会话(群/单聊)。配合 feishu.recent_messages 的
        // start_time 可拼出"扫最近发给我的任意新消息"的 bot 入口轮询:
        // recent_chats → 逐会话增量拉取 → 本地游标去重 → 匹配关键指令。
        requireCapability(granted, 'feishu.read');
        const chatCount = params.count;
        if (
          chatCount !== undefined &&
          (typeof chatCount !== 'number' || !Number.isInteger(chatCount) || chatCount <= 0 || chatCount > 50)
        ) {
          fail('INVALID_ARGS', 'count must be an integer between 1 and 50');
        }
        return callFeishu(this.runtime, 'im_list_chats', {
          sort_type: 'ByActiveTimeDesc',
          page_size: chatCount ?? 20,
        }, context.schedule, runId, this.activeScriptCallIds);
      }
      case 'feishu.recent_messages': {
        // 拉某个飞书会话(群/单聊)最近 N 条消息,新→旧;实现走 xd-feishu 意识
        // 的 im_read_messages(含 sender_name 解析),供轮询型脚本按消息驱动后续动作。
        requireCapability(granted, 'feishu.read');
        const count = params.count;
        if (
          count !== undefined &&
          (typeof count !== 'number' || !Number.isInteger(count) || count <= 0 || count > 50)
        ) {
          fail('INVALID_ARGS', 'count must be an integer between 1 and 50');
        }
        const startTime = params.start_time;
        if (startTime !== undefined && typeof startTime !== 'string' && typeof startTime !== 'number') {
          fail('INVALID_ARGS', 'start_time must be a Unix timestamp or ISO string');
        }
        return callFeishu(this.runtime, 'im_read_messages', {
          container_id: requireString(params, 'chat_id'),
          ...(count === undefined ? {} : { page_size: count }),
          // 增量扫描游标:只取该时刻之后的消息(配本地已处理游标去重)
          ...(startTime === undefined ? {} : { start_time: String(startTime) }),
        }, context.schedule, runId, this.activeScriptCallIds);
      }
      case 'sessions.dispatch': {
        requireCapability(granted, 'sessions.dispatch');
        if (this.runtime.sessionDispatchAvailable?.() === false)
          fail('UNSUPPORTED_CAPABILITY', 'Session dispatch is unavailable on this device');
        rejectHostOwnedParams(params, [
          'agent_kind',
          'dispatcher_session_id',
          'effort',
          'fast_mode',
          'model',
          'model_group',
          'origin',
          'permission_mode',
          'provider_id',
          'use_worktree',
          'working_dir',
        ]);
        const service = this.runtime.tryGetOrcaCollabService();
        if (!service) fail('HOST_NOT_READY', 'session dispatch service is not ready');
        const schedule = context.schedule;
        const requestedTarget = typeof params.target_session_id === 'string'
          && params.target_session_id.trim() ? params.target_session_id : undefined;
        if (schedule.targetSessionId && requestedTarget && requestedTarget !== schedule.targetSessionId) {
          fail('INVALID_ARGS', 'bound scripts can only dispatch to their target session');
        }
        const targetSessionId = schedule.targetSessionId ?? requestedTarget;
        const message = requireString(params, 'message');
        const rawSilent = params.silent;
        if (rawSilent !== undefined && typeof rawSilent !== 'boolean') {
          fail('INVALID_ARGS', 'silent must be a boolean');
        }
        const silent = rawSilent === true;
        const deliveryKey = params.idempotency_key;
        if (deliveryKey !== undefined && (typeof deliveryKey !== 'string' || !deliveryKey.trim() || deliveryKey.length > 512 || !targetSessionId))
          fail('INVALID_ARGS', 'idempotency_key requires a target and 1–512 characters');
        const deliveryClientId = typeof deliveryKey === 'string'
          ? `schedule-delivery:${createHash('sha256').update(JSON.stringify([schedule.id, targetSessionId, deliveryKey])).digest('hex')}` : undefined;
        // Bound owners are restored once at fire admission. A later archive must
        // not be undone by the same run. Unbound scripts first choose their target here.
        let restoredFromArchive: { startedAtMs: number; priorArchivedAt: number | null } | undefined;
        if (targetSessionId && !schedule.targetSessionId) {
          const target = await this.runtime.getSessionRowSnapshotStrict(targetSessionId);
          // Use the dispatcher's Review policy before any lifecycle mutation.
          await assertReviewSessionExternalInputAllowed(targetSessionId, () => target?.source ?? null);
          if (target && !isManagedScheduledTarget(target)) {
            if (silent && target.status === 'archived') {
              restoredFromArchive = {
                startedAtMs: Date.now(),
                priorArchivedAt: target.archivedAt ?? null,
              };
            }
            await this.runtime.restoreArchivedSessionForSend(targetSessionId);
          }
        }
        const modelGroup = !targetSessionId ? schedule.modelGroup?.trim() || undefined : undefined;
        // 脚本轮次会在派发后立即收口且可一次派发多个会话，不附带 runId，避免把
        // 独立会话的限额/断链恢复错绑到已结束的脚本 run 上。
        const origin = {
          kind: 'scheduler' as const,
          scheduleId: schedule.id,
          scheduleName: schedule.name,
        };
        const result = await service.sendToSession({
          targetSessionId,
          deliveryClientId,
          message,
          title: typeof params.title === 'string' ? params.title : undefined,
          useWorktree: false,
          origin,
          ...(silent ? { silent: true } : {}),
          ...(restoredFromArchive
            ? {
                quietArchiveOnSilentComplete: {
                  startedAtMs: restoredFromArchive.startedAtMs,
                  createdForSilentDispatch: false,
                  priorArchivedAt: restoredFromArchive.priorArchivedAt,
                },
              }
            : {}),
          ...(modelGroup ? { modelGroup } : {}),
          // 投递到已有任务时沿用该任务自己的配置,只有新建任务才需要默认路由。
          ...(targetSessionId
            ? { [AUTO_REVIEW_DELEGATED_CONTINUATION]: true as const }
            : { createDefaults: await this.createDefaultsFor(schedule) }),
        });
        if (!result.ok) fail(result.errorCode, result.message);
        return {
          target_session_id: result.targetSessionId,
          ...(deliveryClientId ? { delivery_id: deliveryClientId } : {}),
          agent_kind: result.agentKind,
          wake_kind: result.wakeKind,
          target_title: result.targetTitle,
          target_last_user_send_at: result.targetLastUserSendAt,
          worktree_path: result.worktreePath,
        };
      }
      case 'state.get': {
        requireCapability(granted, 'state.get');
        const store = resolveResidentStateStore(this.runtime);
        if (!store) fail('UNSUPPORTED_CAPABILITY', 'Automation state is unavailable on this host');
        const key = requireString(params, 'key');
        const state = store.read(context.schedule.id);
        const found = Object.prototype.hasOwnProperty.call(state, key);
        return { key, found, value: found ? (state[key] ?? null) : null };
      }
      case 'notify': {
        requireCapability(granted, 'notify');
        const notifyUser = this.runtime.notifyUser;
        if (!notifyUser) fail('UNSUPPORTED_CAPABILITY', 'Notifications are unavailable on this host');
        const title = requireString(params, 'title').trim();
        const body = requireString(params, 'body');
        if (!title) fail('INVALID_ARGS', 'title must not be empty');
        // 限流按执行体（schedule + 代次）计；一次性脚本按 run 计，避免并发 run 互相吃额度。
        const bucket = `${context.schedule.id}:${context.generation !== undefined ? `g${context.generation}` : context.runId ?? 'shared'}`;
        const now = Date.now();
        const recent = (this.notifyTimestamps.get(bucket) ?? []).filter((at) => now - at < 3_600_000);
        if (recent.length >= 10) {
          this.notifyTimestamps.set(bucket, recent);
          fail('RATE_LIMITED', 'notify limit exceeded: at most 10 notifications per executor per hour');
        }
        recent.push(now);
        this.notifyTimestamps.set(bucket, recent);
        await notifyUser({ schedule: context.schedule, title, body });
        return { delivered: true, remaining: 10 - recent.length };
      }
      case 'state.set': {
        requireCapability(granted, 'state.set');
        const store = resolveResidentStateStore(this.runtime);
        if (!store) fail('UNSUPPORTED_CAPABILITY', 'Automation state is unavailable on this host');
        const key = requireString(params, 'key');
        if (!('value' in params)) fail('INVALID_ARGS', 'value is required');
        store.set(context.schedule.id, key, params.value);
        return { key, written: true };
      }
      default:
        fail('METHOD_NOT_FOUND', `script capability method not available: ${request.method}`);
    }
  }
}
