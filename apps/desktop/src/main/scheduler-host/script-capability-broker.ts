import { projectForScheduledTask, type ScheduleProjectLookup } from './scheduleProject.js';
import type { ResidentLeaseStore } from './resident-lease-store.js';
import { residentCreationFence } from '../localDb/residentCreationFence.js';
import { readGithub } from '../git-context/githubReadRuntime';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';

import type { AgentKind, Schedule, ScriptCapability } from '@cindy/maker-scheduler';
import { AUTO_REVIEW_DELEGATED_CONTINUATION } from '@cindy/maker-core';
import { providerReadInputSchema, providerShareMembersInputSchema, providerShareModelAccessInputSchema,
  subscriptionUsageInputSchema, projectProviderReadError, projectProviderSharingError,
  projectSubscriptionUsageError, type ProviderSharingRequest } from '@cindy/mcps';

import type { GhostToolCallResult } from '../../shared/ghost.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { validateFsRelPath } from '../cindy-brain/fsSlot.js';
import { assertReviewSessionExternalInputAllowed } from '../reviewer/reviewSessionInputPolicy';
import { type ResidentStateStoreShape } from './resident-state-store.js';
import { isManagedScheduledTarget } from './restore-target';
import { runProviderSharingRequest, type ProviderSharingPorts } from '../mcp-integrations/providerSharingTools.js';
import { runProviderReadRequest, type ProviderReadPorts } from '../mcp-integrations/providerReadTools.js';
import { runSubscriptionUsageRequest, type SubscriptionUsageRemotePorts } from '../mcp-integrations/subscriptionUsageRemote.js';
import type { ProviderGroupLocalCommand } from '../../shared/providerGroup.js';
import type { ScriptCapabilityBroker, ScriptCapabilityCall } from './script-runner.desktop';
import {
  FEISHU_SCRIPT_GHOST_IDS, JIRA_SCRIPT_GHOST_IDS, resolveScriptGhost, scriptGhostUnavailableMessage,
  type ScriptGhostIds, type ScriptGhostResolverRuntime,
} from './script-capability-ghosts.js';

export interface SchedulerScriptRuntime extends ScriptGhostResolverRuntime {
  findTrustedXdGhostForScript: typeof import('../cindy-brain/index.js').findTrustedXdGhostForScript;
  getGhostCardService: typeof import('../cindy-brain/index.js').getGhostCardService;
  getGhostPipeDispatcher: typeof import('../cindy-brain/index.js').getGhostPipeDispatcher;
  tryGetOrcaCollabService: () => Pick<NonNullable<ReturnType<typeof import('../maker-ipc/register.js').tryGetOrcaCollabService>>, 'sendToSession'> | null;
  sessionDispatchAvailable?: () => boolean;
  readInputDeliveryReceipts?: typeof import('../localDb/agentInputQueueSnapshots.js').readInputDeliveryReceipts;
  getSessionRowSnapshotStrict: typeof import('../localDb/sessionDispatchSnapshot.js').getSessionRowSnapshotStrict;
  restoreArchivedSessionForSend: typeof import('../localDb/ipc/sessions').restoreArchivedSessionForSend;
  residentStateStore?: ResidentStateStoreShape | (() => ResidentStateStoreShape | undefined);
  residentLeaseStore?: ResidentLeaseStore | (() => ResidentLeaseStore | undefined);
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

type DispatchEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';

interface BrokerError extends Error {
  code: string;
}

function fail(code: string, message: string): never {
  const error = new Error(message) as BrokerError;
  error.code = code;
  throw error;
}

const resolvedResidentStores = new WeakMap<
  object,
  ResidentStateStoreShape | null
>;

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

async function callGhostForScript(
  runtime: SchedulerScriptRuntime,
  request: { ghostIds: ScriptGhostIds; tool: string; args: Record<string, unknown> },
  schedule: Pick<Schedule, 'workingDir'>,
  runId: string,
  active: Map<string, Set<string>>,
  writePath: string | null,
): Promise<GhostToolCallResult> {
  const ghost = resolveScriptGhost(runtime, request.ghostIds).dispatchTarget;
  if (!ghost) fail('GHOST_NOT_FOUND', scriptGhostUnavailableMessage(request.ghostIds));
  const ghostId = installedGhostStoragePart(ghost);
  const callId = randomUUID();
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
    return await runtime.getGhostPipeDispatcher().callGhostTool({
      ghostId, tool: request.tool, args: request.args, callId,
    });
  } finally {
    bucket.delete(callId);
    if (bucket.size === 0 && active.get(runId) === bucket) active.delete(runId);
    cardService.finalizeCall(callId);
  }
}

function optionalOutFile(params: Record<string, unknown>): string | undefined {
  const value = params.out_file;
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) fail('INVALID_ARGS', 'out_file must be a non-empty string');
  const reason = validateFsRelPath(value);
  if (reason) fail('INVALID_ARGS', `out_file ${reason}`);
  return value;
}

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
    { ghostIds: FEISHU_SCRIPT_GHOST_IDS, tool: 'call_tool', args: { name, args } },
    schedule,
    runId,
    active,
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
    { ghostIds: JIRA_SCRIPT_GHOST_IDS, tool: 'jira_issues', args },
    schedule,
    runId,
    active,
    writePath,
  );
  if (!result.ok) fail(result.errorCode, result.message);
  return result.result;
}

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
  { method: 'sessions.delivery_status', capability: 'sessions.dispatch', params: '{idempotency_key, target_session_id?, delivery_id?}', description: '只读查询本自动化向指定任务投递的记录，unknown 不代表可以重发' },
  { method: 'sessions.dispatch', capability: 'sessions.dispatch', params: '{message, title?, target_session_id?, idempotency_key?, silent?}', description: '创建或唤醒 Cindy 会话并投递消息（silent=true 时本轮静默，正常完成不进收件箱待处理）' },
  { method: 'state.get', capability: 'state.get', params: '{key}', description: '读本自动化自己状态文件里的一个键（文件缺失或键不存在返回 null）；与其他自动化完全隔离' },
  { method: 'state.set', capability: 'state.set', params: '{key,value}', description: '合并写入本自动化状态文件的一个键；原子写入，整个文件上限 256 KB，超限整体拒绝且原状态不变' },
  { method: 'notify', capability: 'notify', params: '{title,body}', description: '经桌面通知通道发一条用户通知，标题里标明自动化名称；每个执行体每小时最多 10 条，超出拒绝' },
];

export class SchedulerScriptCapabilityBroker implements ScriptCapabilityBroker {
  private readonly activeScriptCallIds = new Map<string, Set<string>>();
  private readonly notifyTimestamps = new Map<string, number[]>();

  constructor(private readonly deps: {
    projectForNewTask?: ScheduleProjectLookup;
    resolveDefaultModelRoute?: (
      agent: AgentKind,
      preferredProviderId?: string | null,
    ) => Promise<{ model: string; providerId: string | null; catalogKnown?: boolean } | null>;
  }, private readonly runtime: SchedulerScriptRuntime) {}

  private async createDefaultsFor(schedule: Schedule) {
    const modelGroup = schedule.modelGroup?.trim() || undefined;
    const hasRemoteFallback = Boolean(schedule.modelAgentDeviceId ?? schedule.agentDeviceId);
    if (!modelGroup && hasRemoteFallback) {
      fail('PRECONDITION_FAILED', 'script execution does not support remote model sources; select a local model before switching modes');
    }
    const scheduleAgentKind = schedule.modelAgentKind ?? schedule.agentKind;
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

  private async assertResidentGeneration(scheduleId: string, generation: number): Promise<void> {
    const raw = this.runtime.residentLeaseStore;
    const store = typeof raw === 'function' ? raw() : raw;
    const lease = await store?.read(scheduleId);
    if (!lease || lease.generation !== generation) {
      fail('STALE_GENERATION', `resident generation ${generation} cannot be verified as current`);
    }
  }

  finalizeActiveCalls(runId: string): void {
    const bucket = this.activeScriptCallIds.get(runId);
    if (!bucket || bucket.size === 0) return;
    const cardService = this.runtime.getGhostCardService();
    for (const callId of bucket) cardService.finalizeCall(callId);
    if (this.activeScriptCallIds.get(runId) === bucket) this.activeScriptCallIds.delete(runId);
  }

  async call(
    request: ScriptCapabilityCall,
    granted: ReadonlySet<ScriptCapability>,
    context: { schedule: Schedule; runId?: string; generation?: number; signal?: AbortSignal },
  ): Promise<unknown> {
    const params = request.params;
    const assertActive = () => {
      if (context.signal?.aborted) fail('EVENT_FINISHED', 'Resident capability call has been cancelled');
    };
    const assertCurrent = async () => {
      assertActive();
      if (context.generation !== undefined) await this.assertResidentGeneration(context.schedule.id, context.generation);
      assertActive();
    };
    if (context.generation !== undefined) await assertCurrent();
    assertActive();
    const runId = context.runId ?? '';
    switch (request.method) {
      case 'host.capabilities':
        return {
          protocol: 'cindy-script/1',
          granted: [...granted].sort(),
          methods: SCRIPT_METHOD_CATALOG.map((entry) => ({
            ...entry,
            available: entry.capability === null || (granted.has(entry.capability)
              && ((entry.capability !== 'settings.read' && entry.capability !== 'usage.read') || !!this.runtime.settings)
              && (entry.method !== 'sessions.delivery_status' || !!this.runtime.readInputDeliveryReceipts)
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
        const assertScope = settings.captureScope();
        const assertCurrent = () => { assertActive(); assertScope(); };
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
          ...(nextPageToken === undefined ? {} : { next_page_token: nextPageToken }),
          ...(outFile ? { out_file: outFile } : {}),
        }, context.schedule, runId, this.activeScriptCallIds, outFile ?? null);
      }
      case 'jira.add_comment': {
        requireCapability(granted, 'jira.comment');
        const issueKey = requireString(params, 'issue_key');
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
          ...(startTime === undefined ? {} : { start_time: String(startTime) }),
        }, context.schedule, runId, this.activeScriptCallIds);
      }
      case 'sessions.delivery_status':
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
        const schedule = context.schedule;
        const requestedTarget = typeof params.target_session_id === 'string'
          && params.target_session_id.trim() ? params.target_session_id : undefined;
        if (schedule.targetSessionId && requestedTarget && requestedTarget !== schedule.targetSessionId) {
          fail('INVALID_ARGS', 'bound scripts can only dispatch to their target session');
        }
        const targetSessionId = schedule.targetSessionId ?? requestedTarget;
        const deliveryKey = params.idempotency_key;
        if (deliveryKey !== undefined && (typeof deliveryKey !== 'string' || !deliveryKey.trim() || deliveryKey.length > 512 || !targetSessionId))
          fail('INVALID_ARGS', 'idempotency_key requires a target and 1–512 characters');
        const deliveryClientId = typeof deliveryKey === 'string'
          ? `schedule-delivery:${createHash('sha256').update(JSON.stringify([schedule.id, targetSessionId, deliveryKey])).digest('hex')}` : undefined;
        if (request.method === 'sessions.delivery_status') {
          if (!targetSessionId || !deliveryClientId || (params.delivery_id !== undefined && params.delivery_id !== deliveryClientId)) {
            fail('INVALID_ARGS', 'A matching target and idempotency_key are required');
          }
          if (!this.runtime.readInputDeliveryReceipts) fail('UNSUPPORTED_CAPABILITY', 'Delivery status is unavailable on this device');
          const [receipt] = await this.runtime.readInputDeliveryReceipts(targetSessionId, [deliveryClientId], {
            readOnly: true, supportsUnsentInputs: true,
          });
          return { target_session_id: targetSessionId, delivery_id: deliveryClientId, state: receipt?.state ?? 'unknown' };
        }
        const service = this.runtime.tryGetOrcaCollabService();
        if (!service) fail('HOST_NOT_READY', 'session dispatch service is not ready');
        const message = requireString(params, 'message');
        const rawSilent = params.silent;
        if (rawSilent !== undefined && typeof rawSilent !== 'boolean') {
          fail('INVALID_ARGS', 'silent must be a boolean');
        }
        const silent = rawSilent === true;
        let restoredFromArchive: { startedAtMs: number; priorArchivedAt: number | null } | undefined;
        if (targetSessionId && !schedule.targetSessionId) {
          const target = await this.runtime.getSessionRowSnapshotStrict(targetSessionId);
          await assertCurrent();
          assertActive();
          await assertReviewSessionExternalInputAllowed(targetSessionId, () => target?.source ?? null);
          await assertCurrent();
          assertActive();
          if (target && !isManagedScheduledTarget(target)) {
            if (silent && target.status === 'archived') {
              restoredFromArchive = {
                startedAtMs: Date.now(),
                priorArchivedAt: target.archivedAt ?? null,
              };
            }
            if (context.signal || context.generation !== undefined) {
              await this.runtime.restoreArchivedSessionForSend(targetSessionId, {
                signal: context.signal,
                beforeWrite: assertActive,
                ...(context.generation !== undefined ? { residentFence: { scheduleId: schedule.id, generation: context.generation } } : {}),
              });
            } else {
              await this.runtime.restoreArchivedSessionForSend(targetSessionId);
            }
            await assertCurrent();
          }
        }
        const modelGroup = !targetSessionId ? schedule.modelGroup?.trim() || undefined : undefined;
        const origin = {
          kind: 'scheduler' as const,
          scheduleId: schedule.id,
          scheduleName: schedule.name,
        };
        const createDefaults = targetSessionId ? undefined : await this.createDefaultsFor(schedule);
        await assertCurrent();
        assertActive();
        const send = () => service.sendToSession({
          targetSessionId,
          deliveryClientId,
          message,
          title: typeof params.title === 'string' ? params.title : undefined,
          useWorktree: false,
          origin,
          ...(context.generation !== undefined ? { residentFence: { scheduleId: schedule.id, generation: context.generation } } : {}),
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
          ...(targetSessionId
            ? { [AUTO_REVIEW_DELEGATED_CONTINUATION]: true as const }
            : { createDefaults }),
        });
        const result = context.generation !== undefined
          ? await residentCreationFence.run({ scheduleId: schedule.id, generation: context.generation, signal: context.signal }, send)
          : await send();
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
