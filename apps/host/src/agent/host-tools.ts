import { AsyncLocalStorage } from 'node:async_hooks';
import { DeviceLinkError } from '@cindy/device-link';
import { createHostImOutboundProvider, type HostImOutboundPorts } from '../assembly/im-outbound.js';
import { createHostProviderSettings, type HostProviderSettingsCommands } from '../assembly/provider-settings.js';
import { createHostImChannelMcpProviders, type HostImChannelMcpPorts } from '../assembly/im-channel-mcps.js';
import { createHostFeishuMcpProviders, type HostFeishuMcpPorts } from '../assembly/im-feishu-mcps.js';
import { buildSessionDeepLink } from '../../../desktop/src/main/sessionDeepLink.js';
import { captureFeishuPlanOwner } from '../../../desktop/src/main/scheduler-host/feishuDelivery.js';
import {
  captureCindyGroupPlanOwner,
  resolveActiveCompanionBotIdForSession,
} from '../../../desktop/src/main/scheduler-host/cindyGroupDelivery.js';
import { runFeishuCard } from '../../../desktop/src/main/im/feishu/personalCards.js';
import { readChannelToolScope } from '../../../desktop/src/main/im/shared/channelToolScope.js';
import fs from 'node:fs';
import { holdError, holdRefusal, type ProfileHold } from './profile-hold.js';
import { hostModelPriceOverrides } from './modelPriceOverridesCore.js';
import type { createHostSessionControl } from './session-control.js';
import { coerceStringArrayParam, createLiziMcpProviders, createSendToSessionCreateBreaker, createSendToSessionCreateDeduplicator, type HostDiagnosticsToolCallbacks, type OrcaMcpDeps, type SchedulerMcpDeps, type ToolCallAuthorizer, type TurnNotificationCallbacks, type XdtHelperMcpDeps } from '@cindy/mcps';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { readSessionDelegationDepth } from '../../../desktop/src/main/maker-ipc/sessionDelegationDepthCore.js';
import { readAgentResourceSettings } from '../../../desktop/src/main/maker-host/agent-resource-settings-store.js';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import type { Session } from '@cindy/maker-core';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { handlePluginHostToolRequest, resolvePendingGhostCallSessionIds, type PluginHostToolGhost } from '../../../desktop/src/main/cindy-brain/hostToolSlot.js';
import { withPluginSchedulerApproval } from '../../../desktop/src/main/cindy-brain/pluginSchedulerApproval.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { createProviderHostToolRuntime, authorizePluginHostToolCall, getPluginHostToolCaller } from '../../../desktop/src/main/mcp-integrations/hostToolCaller.js';
import { createTaskToolCallAuthorizer } from '../../../desktop/src/main/maker-ipc/taskToolCallAuthorizer.js';
import { createDesktopTaskActionAuthorizer } from '../../../desktop/src/main/maker-ipc/taskActionHost.js';
import { createTaskActionConfirmation } from '../../../desktop/src/main/maker-ipc/taskActionConfirmation.js';
import { createHistoryRemoteDeps } from '../../../desktop/src/main/mcp-integrations/historyDevices.js';
import { createHistoryToolCallbacks } from '../../../desktop/src/main/mcp-integrations/historyToolCallbacks.js';
import type { CompanionCloudHistoryDeps } from '../../../desktop/src/main/mcp-integrations/companionCloudHistory.js';
import { createSessionActivityReader } from '../../../desktop/src/main/maker-ipc/sessionActivityReader.js';
import { isSessionProjectMutedSync } from '../../../desktop/src/main/projectNotificationMuteStore.js';
import { createGroupChatToolCallbacks, type GroupChatToolCallbackDeps } from '../../../desktop/src/main/mcp-integrations/groupChatToolCallbacks.js';
import type { GroupChatAgentService } from '../../../desktop/src/main/maker-ipc/chatServerAgentTools.js';
import { createProjectToolCallbacks, type ProjectToolPorts } from '../../../desktop/src/main/mcp-integrations/projectToolCallbacks.js';
import { createProject } from '../../../desktop/src/main/mcp-integrations/createProjectCore.js';
import { readCurrentSessionProject, renameProject, removeProject } from '../../../desktop/src/main/mcp-integrations/projectManagementCore.js';
import { scheduleRefusalLabel } from '../../../desktop/src/main/mcp-integrations/scheduleRefusalLabelsCore.js';
import { updateProjectInfo } from '../../../desktop/src/main/projectInfoCore.js';
import { resolveHelperSurface } from '../../../desktop/src/main/mcp-integrations/helperSurface.js';
import type { ChatHistoryReaderDeps } from '../../../desktop/src/main/mcp-integrations/remoteChatHistory.js';
import { getCurrentDbClientSnapshot, tryGetDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { HostTerminalService } from '../../../desktop/src/main/terminal/hostTerminalService.js';
import { createTerminalToolExecutor } from '../../../desktop/src/main/terminal/terminalToolAccess.js';
import { createFileToolExecutor } from '../../../desktop/src/main/cindy-brain/fileToolAccess.js';
import type { GhostFsSlot } from '../../../desktop/src/main/cindy-brain/fsSlot.js';
import type { HostStorageService } from '../../../desktop/src/main/cindy-brain/storageService.js';
import { createStorageToolExecutor } from '../../../desktop/src/main/cindy-brain/storageToolAccess.js';
import { HostServiceCatalog, createHostServiceToolExecutor } from '../../../desktop/src/main/cindy-brain/hostServiceCatalog.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { HELP_KNOWLEDGE } from '../../../desktop/src/main/maker-ipc/helpKnowledge.generated.js';
import type { createHostConfirmations } from '../host-confirmations.js';
import { parseTypedError } from '../typed-error.mjs';
import { HOST_PROFILE_IN_USE_BY_DESKTOP } from './profile-coexistence.js';
import { createHostHelperSessionTools, type HostHelperSessionToolsPorts } from './hostHelperSessionToolsCore.js';
import { createHostSubscriptionUsageTool, type HostSubscriptionUsageToolPorts } from './hostSubscriptionUsageToolCore.js';

const HISTORY_QUERIES = new Set(['list_sessions', 'list_tasks', 'list_teammates', 'search_chat_history']);
const PROFILE_WRITE_TOOLS = new Set([
  'ensure_dm_thread', 'create_project', 'update_project_info', 'rename_project', 'remove_project',
  'hibernate_task_worktree', 'set_current_session_title', 'rename_sessions', 'archive_sessions',
  'unarchive_sessions', 'complete_sessions', 'pin_sessions', 'unpin_sessions', 'snooze_sessions',
  'delete_session', 'move_session', 'create_task_worktree', 'create_task_tag', 'update_task_tag',
  'add_task_tags', 'remove_task_tags', 'reorder_task_tags', 'delete_task_tag',
]);
const SESSION_LIFECYCLE_TOOLS = new Set([
  'set_current_session_title', 'rename_sessions', 'archive_sessions', 'unarchive_sessions',
  'complete_sessions', 'pin_sessions', 'unpin_sessions', 'snooze_sessions', 'delete_session',
  'move_session', 'create_task_worktree', 'list_task_tags', 'get_task_tags', 'find_tasks_by_tag',
  'create_task_tag', 'update_task_tag', 'add_task_tags', 'remove_task_tags', 'reorder_task_tags',
  'delete_task_tag',
]);

interface Options {
  profileDir: string;
  ownerId: string;
  owner(): DataOwnerPushStamp;
  current(): boolean;
  profileHold?(): ProfileHold | null;
  profileHoldGeneration?(): number;
  hasFeishuConnection?(): boolean;
  deviceId?(): string;
  onProjectsChanged?(catalogChanged: boolean): void;
  getGhost(id: string): InstalledGhost | null;
  onActionAdmitted?(id: string): void;
  getHostToolGhost?(id: string): PluginHostToolGhost | null;
  getSession(id: string): Session | undefined;
  confirmations: ReturnType<typeof createHostConfirmations>;
  learn?: ReturnType<typeof import('./learn-runtime.js').createHostLearnRuntime>['tools'];
  scheduler?: Pick<SchedulerMcpDeps, 'getScheduler' | 'listModels' | 'supportsScheduleDesktopNotification' | 'hookScript' | 'provisionDedicatedSession' | 'pluginEventSources' | 'webhookStatus'>;
  getPluginPendingCallLookup?: () => {
    pendingCallSessionIdFor(ghostId: string, callId: string): string | null;
    pendingCallSessionIdsFor(ghostId: string): readonly string[];
    isSessionCardActionBusy?(sessionId: string): boolean;
  } | null;
  terminal?: HostTerminalService;
  assertNewWork?: () => void;
  files?: () => GhostFsSlot;
  storage?: () => HostStorageService;
  invokeRemote?: ChatHistoryReaderDeps['invokeRemote'];
  historyDeviceLink?(): Pick<ReturnType<typeof import('../device-link.js').createHostDeviceLink>,
    'listAccountDevices' | 'invokeHistoryRead' | 'isStopped' | 'remoteControlAccessGeneration'> | null;
  isSessionCallerBlocked?: (sessionId: string) => boolean;
  companionHistory?: Pick<CompanionCloudHistoryDeps, 'getRuntime' | 'isCallerBlocked' | 'authorizeGroupOwner'>;
  orca?: OrcaMcpDeps;
  providerSettings?: HostProviderSettingsCommands;
  taskModels?: NonNullable<XdtHelperMcpDeps['listAvailableModels']>;
  taskActions?: Omit<Parameters<typeof createDesktopTaskActionAuthorizer>[0], 'getSession' | 'confirm'>;
  sessionControl?: ReturnType<typeof createHostSessionControl>;
  turnNotification?: TurnNotificationCallbacks;
  hostDiagnostics?: HostDiagnosticsToolCallbacks;
  withInputAttempt?<T>(run: () => Promise<T>): Promise<T>;
  groupTasks?: ReturnType<typeof import('./group-task-tool.js').createHostGroupTaskTool>;
  listActiveSessionIds?: () => Iterable<string>;
  groupChat?: Omit<GroupChatToolCallbackDeps, 'withAccountDataAccess'> | GroupChatAgentService;
  botDmThreads?: XdtHelperMcpDeps['botDmThreads'];
  hibernateTaskWorktree?: XdtHelperMcpDeps['hibernateTaskWorktree'];
  sessionTools?: Omit<HostHelperSessionToolsPorts, 'current' | 'owner' | 'profileHold' | 'withAccountDataAccess'>;
  asyncQuestions?: Pick<XdtHelperMcpDeps, 'askUserQuestionAsync' | 'manageUserQuestions'>;
  subscriptionUsage?: Omit<HostSubscriptionUsageToolPorts, 'current' | 'deviceId' | 'withAccountDataAccess'>;
  imChannels?: Omit<HostImChannelMcpPorts, 'current' | 'profileHold' | 'getSession'>;
  imOutbound?: HostImOutboundPorts;
  t(key: string): string;
}

export function createHostToolService(options: Options) {
  const sendToSessionCreateDeduplicator = createSendToSessionCreateDeduplicator({
    getScopeKey: () => activeOwnerScopeKey(),
  });
  const createBreakerLogger = createLogger('host-tools:create-breaker');
  const sendToSessionCreateBreaker = createSendToSessionCreateBreaker({
    getScopeKey: () => activeOwnerScopeKey(),
    listActiveSessionIds: options.listActiveSessionIds,
    readDelegationDepth: (sessionId, maxHops) => {
      const db = current() ? tryGetDbClient() : null;
      return readSessionDelegationDepth(db, sessionId, maxHops);
    },
    limits: {
      maxDelegationDepth: () => readAgentResourceSettings().maxDelegationDepth,
    },
    onCheckDegraded: (event) => createBreakerLogger.warn('send_to_session create circuit breaker check degraded', { ...event }),
    onTripped: (event) => {
      createBreakerLogger.warn('send_to_session create circuit breaker tripped', {
        reason: event.reason,
        callerKey: event.callerKey,
        current: event.current,
        limit: event.limit,
        isLocalTarget: event.isLocalTarget,
        ...(event.retryAfterSeconds !== undefined ? { retryAfterSeconds: event.retryAfterSeconds } : {}),
      });
    },
  });
  const terminal = options.terminal ?? new HostTerminalService({ assertNewWork: options.assertNewWork, trackDisposedExits: true });
  let closed = false;
  const current = () => !closed && options.current();
  const authorizeTaskCall = createTaskToolCallAuthorizer({
    getDb: () => current() ? tryGetDbClient() : null,
    isScopeCurrent: db => current() && db === tryGetDbClient(),
    authorizePluginCall: authorizePluginHostToolCall,
    authorizeAction: options.taskActions ? createDesktopTaskActionAuthorizer({ ...options.taskActions,
      getSession: options.getSession, confirm: createTaskActionConfirmation({ getSession: options.getSession, t: options.t }),
    }) : async () => ({ ok: false, errorCode: 'HOST_NOT_READY', message: 'Task input authority is unavailable.' }),
  });
  const isSessionLifecycleBlocked = (sessionId: string): boolean => {
    if (options.sessionTools?.isCallerBlocked) {
      if (options.sessionTools.isCallerBlocked(sessionId)) return true;
    } else if (options.isSessionCallerBlocked?.(sessionId)) {
      return true;
    }
    const sessionInstanceId = options.getSession(sessionId)?.instanceId;
    const scope = readChannelToolScope({ sessionId, sessionInstanceId });
    if (!scope) return false;
    if (scope.requesterIsOwner === false) return true;
    try {
      scope.assertCurrent?.();
      return false;
    } catch {
      return true;
    }
  };
  const historyCaller = new AsyncLocalStorage<string | undefined>();
  const historyBlocked = (id: string | undefined) => !id || options.isSessionCallerBlocked?.(id)
    || options.companionHistory?.isCallerBlocked?.(id);
  const refusalForHold = (held: ProfileHold): { ok: false; errorCode: string; message: string; reason?: string } => {
    const { code, ...detail } = holdRefusal(held);
    return { ok: false, errorCode: code, ...detail };
  };
  const authorizeCall: ToolCallAuthorizer = async call => {
    if (
      call.server === 'cindy_helper' && call.sessionId &&
      SESSION_LIFECYCLE_TOOLS.has(call.tool) && isSessionLifecycleBlocked(call.sessionId)
    ) {
      return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Caller is not authorized for this tool.' };
    }
    const args = call.args as { device?: unknown; session_ids?: unknown } | null;
    const device = args?.device;
    const remoteQuery = call.tool === 'list_history_devices' ||
      (HISTORY_QUERIES.has(call.tool) && typeof device === 'string' && device !== 'local');
    const sessionIds = coerceStringArrayParam(args?.session_ids);
    const single = Array.isArray(sessionIds) && sessionIds.length === 1 && typeof sessionIds[0] === 'string'
      ? sessionIds[0] : undefined;
    const separator = single?.indexOf('::') ?? -1;
    const remoteChat = call.tool === 'get_chat_history' &&
      separator > 0 && separator < (single?.length ?? 0) - 2;
    const historyCall = Boolean(options.historyDeviceLink) && call.server === 'cindy_helper' &&
      (remoteQuery || call.tool === 'get_chat_history');
    const writesProfile = call.server === 'cindy_scheduler' ||
      (call.server === 'cindy_helper' && PROFILE_WRITE_TOOLS.has(call.tool));
    const profileHold = () => writesProfile || (historyCall && (remoteQuery || remoteChat)) ? options.profileHold?.() : null;
    let held = profileHold();
    if (held) return refusalForHold(held);

    const database = getCurrentDbClientSnapshot();
    const decision = await authorizeTaskCall(call);
    if (!decision.ok) return decision;
    if (historyCall && remoteQuery && historyBlocked(call.sessionId))
      return { ok: false, errorCode: 'PERMISSION_DENIED', message: '当前任务无权查询其它电脑的历史。' };
    held = profileHold();
    if (held) return refusalForHold(held);
    const assertCurrent = () => {
      if (!current() || !database || database !== getCurrentDbClientSnapshot()) throw new Error('OWNER_SCOPE_CHANGED');
    };
    try { assertCurrent(); }
    catch { return { ok: false, errorCode: 'OWNER_SCOPE_CHANGED', message: 'Host account changed.' }; }
    return { ok: true, run: operation => {
      const run = async () => {
        assertCurrent();
        const occupied = profileHold();
        if (occupied) throw holdError(occupied);
        const result = historyCall ? await historyCaller.run(call.sessionId, operation) : await operation();
        assertCurrent();
        return result;
      };
      return decision.run ? decision.run(run) : run();
    } };
  };
  const services = new HostServiceCatalog();
  const withAccountDataAccess: ProjectToolPorts['withAccountDataAccess'] = async (sessionId, operation) => {
    const database = current() ? getCurrentDbClientSnapshot() : null;
    const plugin = sessionId ? undefined : getPluginHostToolCaller();
    const assertScopeCurrent = () => {
      if (!current() || !database || database !== getCurrentDbClientSnapshot()) throw new Error('OWNER_SCOPE_CHANGED');
    };
    const assertCurrentSync = () => {
      plugin?.assertCurrent();
      assertScopeCurrent();
    };
    const assertCurrent = async () => {
      assertCurrentSync();
      const db = tryGetDbClient();
      if (!db || (!sessionId && !plugin))
        throw new Error('Account data is unavailable for this task');
      if (sessionId) {
        if (await resolveHelperSurface(db, sessionId) === 'restricted')
          throw new Error('Account data is unavailable for this task');
        assertCurrentSync();
      }
    };
    if (sessionId) {
      await assertCurrent();
    } else {
      assertScopeCurrent();
      if (!tryGetDbClient() || !plugin) throw new Error('Account data is unavailable for this task');
    }
    const result = await operation(assertCurrent, assertCurrentSync);
    await assertCurrent();
    return result;
  };
  const historyLifetime = new AbortController();
  const captureHistoryAccess = (preSend?: () => void) => {
    const id = historyCaller.getStore();
    const database = getCurrentDbClientSnapshot();
    const link = options.historyDeviceLink?.();
    const controlGeneration = link?.remoteControlAccessGeneration();
    const holdGeneration = options.profileHoldGeneration?.() ?? 0;
    const assertCurrent = () => {
      if (!current() || !database || database !== getCurrentDbClientSnapshot() ||
          link !== options.historyDeviceLink?.()) throw new Error('History owner changed');
      const held = options.profileHold?.();
      if (held) throw holdError(held);
      if (holdGeneration !== (options.profileHoldGeneration?.() ?? 0))
        throw new DeviceLinkError('ACCESS_REVOKED', '宿主配置占用状态已变化，跨设备历史读取已失效。');
      preSend?.();
      if (controlGeneration !== link?.remoteControlAccessGeneration())
        throw new DeviceLinkError('ACCESS_REVOKED', '远程控制状态已变化，跨设备历史读取已失效。');
      if (historyBlocked(id))
        throw new DeviceLinkError('ACCESS_REVOKED', '当前任务无权查询其它电脑的历史。');
    };
    assertCurrent();
    return assertCurrent;
  };
  const historyGuard = (preSend?: () => void) => ({
    signal: historyLifetime.signal,
    assertCurrent: captureHistoryAccess(preSend),
  });
  const historyLink = () => {
    const link = options.historyDeviceLink?.();
    if (!link) throw new Error('Device Link is unavailable');
    return link;
  };
  const invokeHistory = (device: string, channel: string, args: unknown[], request?: { preSend?: () => void }) =>
    historyLink().invokeHistoryRead(device, channel, args, historyGuard(request?.preSend));
  const historyRemote = options.historyDeviceLink ? {
    ...createHistoryRemoteDeps({
      captureAccess: captureHistoryAccess,
      getLocalDeviceId: options.deviceId,
      async listDevices() {
        const { devices } = await historyLink().listAccountDevices(historyGuard());
        const selfId = options.deviceId?.();
        if (!selfId || selfId === 'local') return { devices };
        return { devices: devices.map(device => ({ ...device, isSelf: device.deviceId === selfId })) };
      },
      invoke: invokeHistory,
    }),
    available: () => {
      const link = options.historyDeviceLink?.();
      return link != null && !link.isStopped();
    },
  } : undefined;
  const projectTools = createProjectToolCallbacks({
    beginProjectImportWait: id => options.getSession(id)?.beginProjectImportWait(),
    deviceId: () => options.deviceId?.() ?? 'local',
    withAccountDataAccess,
    ...(options.invokeRemote ? {
      invokeRemote: async (device, channel, args, request) => {
        request?.preSend?.();
        return options.invokeRemote!(device, channel, args);
      },
    } : {}),
    local: {
      createProject: async input => {
        const result = await createProject(input);
        if (result.ok && current()) options.onProjectsChanged?.(true);
        return result;
      },
      updateProjectInfo: async (input, authorization) => {
        const result = await updateProjectInfo(input, authorization && {
          ...authorization,
          assertCurrent() {
            authorization.assertCurrent?.();
            const held = options.profileHold?.();
            if (held) throw holdError(held);
          },
        });
        if (current()) options.onProjectsChanged?.(false);
        return result;
      },
      renameProject: async input => {
        const result = await renameProject(input);
        if (result.ok && current()) options.onProjectsChanged?.(false);
        return result;
      },
      removeProject: async input => {
        const result = await removeProject(input);
        if (result.ok && current()) options.onProjectsChanged?.(true);
        return result;
      },
    },
  });
  const updateProjectTool = projectTools.projectManagement!.updateInfo!;
  projectTools.projectManagement!.updateInfo = async request => {
    try {
      return await updateProjectTool(request);
    } catch (error) {
      const refusal = parseTypedError(error);
      if (refusal?.reason === 'HOST_PROFILE_RELEASE_FAILED') {
        return { ok: false, errorCode: refusal.code, reason: refusal.reason, message: refusal.message };
      }
      if (refusal?.code !== 'PRECONDITION_FAILED' || !refusal.message.startsWith(HOST_PROFILE_IN_USE_BY_DESKTOP)) throw error;
      return { ok: false, errorCode: refusal.code, message: refusal.message };
    }
  };
  const supportsPluginServer = (server: string) => server !== 'cindy_computer';
  const feishuInteractiveCard: HostFeishuMcpPorts['interactiveCard'] = async (input, session) => {
    if (!current() || options.profileHold?.() || !session.sessionId || !session.sessionInstanceId ||
        options.imChannels?.isSharedGuestTurnActive(session.sessionId) ||
        options.imChannels?.isSessionSharedTaskActive(session.sessionId) ||
        options.getSession(session.sessionId)?.instanceId !== session.sessionInstanceId) throw new Error('CARD_SCOPE_UNAVAILABLE');
    return runFeishuCard(input, session);
  };
  const providers = createLiziMcpProviders({
    ...(options.imChannels ? {} : {
      feishuInteractiveCardEnabled: () => current() && options.hasFeishuConnection?.() === true,
      feishuInteractiveCard,
    }),
    ...(options.scheduler ? { scheduler: {
      captureFeishuDeliveryOwner: context => captureFeishuPlanOwner(context, () => current() && !options.profileHold?.()),
      captureCindyGroupDeliveryOwner: context => {
        const groupChat = options.groupChat;
        const getService = () =>
          !groupChat ? undefined : 'getService' in groupChat ? groupChat.getService() : groupChat;
        const readLiveGroupSource =
          groupChat && 'readLiveGroupSource' in groupChat ? groupChat.readLiveGroupSource : undefined;
        return captureCindyGroupPlanOwner(context, {
          getService,
          readLiveGroupSource,
          getInputState: options.taskActions ? sessionId => options.taskActions!.input(sessionId) : undefined,
          getSessionInstanceId: sessionId => options.getSession(sessionId)?.instanceId,
          isCurrent: () => current() && !options.profileHold?.(),
        });
      },
      resolveCallerCompanionBotId: resolveActiveCompanionBotIdForSession,
      isWechatCaller: context => {
        const sessionInstanceId = context.sessionInstanceId
          ?? (context.sessionId ? options.getSession(context.sessionId)?.instanceId : undefined);
        return readChannelToolScope({ sessionId: context.sessionId, sessionInstanceId })?.channel === 'wechat';
      },
      ...options.scheduler,
      ...(options.getPluginPendingCallLookup ? {
        getPluginPendingCallSessionIds: (pluginId: string) => {
          const lookup = options.getPluginPendingCallLookup!();
          if (!lookup) return [];
          return resolvePendingGhostCallSessionIds(pluginId, getPluginHostToolCaller()?.callId, lookup);
        },
      } : {}),
      getLocalDeviceId: options.deviceId,
      getApprovedScheduleGuard: () => getPluginHostToolCaller()?.scheduleGuard,
      describeUnsupportedReason: reason => scheduleRefusalLabel(reason, options.t),
      authorizeCall,
      withAccountDataAccess,
      getSessionProject: readCurrentSessionProject,
    } } : {}),
    ...(options.orca ? { orca: { ...options.orca, authorizeCall } } : {}),
    xdtHelper: { authorizeCall, withInputAttempt: options.withInputAttempt, ...projectTools, ...options.learn,
      ...(options.sessionTools
        ? createHostHelperSessionTools({
            ...options.sessionTools,
            current,
            owner: options.owner,
            profileHold: options.profileHold,
            isCallerBlocked: isSessionLifecycleBlocked,
            withAccountDataAccess,
          })
        : {}),
      ...options.asyncQuestions,
      ...(options.subscriptionUsage
        ? {
            subscriptionUsage: createHostSubscriptionUsageTool({
              ...options.subscriptionUsage,
              current,
              deviceId: options.deviceId,
              isCallerBlocked: (sessionId: string) => {
                if (options.subscriptionUsage!.isCallerBlocked) {
                  if (options.subscriptionUsage!.isCallerBlocked(sessionId)) return true;
                } else if (options.isSessionCallerBlocked?.(sessionId)) {
                  return true;
                }
                const sessionInstanceId = options.getSession(sessionId)?.instanceId;
                return readChannelToolScope({ sessionId, sessionInstanceId })?.requesterIsOwner === false;
              },
              withAccountDataAccess,
            }),
          }
        : {}),
      getSessionProject: readCurrentSessionProject,
      sessionUrl: (rawId: string) => {
        const sep = rawId.indexOf('::');
        if (sep > 0) {
          const targetDevice = rawId.slice(0, sep);
          return buildSessionDeepLink(rawId.slice(sep + 2), {
            deviceId: targetDevice && targetDevice !== 'local' ? targetDevice : undefined,
          });
        }
        const selfDevice = options.deviceId?.();
        return buildSessionDeepLink(rawId, { deviceId: selfDevice && selfDevice !== 'local' ? selfDevice : undefined });
      },
      logger: createLogger('host-xdt-helper'),
      ...(options.providerSettings ? { providerSettings: createHostProviderSettings(options.providerSettings, options, withAccountDataAccess) } : {}),
      ...(options.taskModels ? { listAvailableModels: params => withAccountDataAccess(params.callerSessionId,
        () => options.taskModels!(params)) } : {}),
      ...(options.hibernateTaskWorktree ? { hibernateTaskWorktree: options.hibernateTaskWorktree } : {}),
      ...(options.groupTasks
        ? {
            sendToSession: options.groupTasks,
            sendToSessionCreateDeduplicator,
            sendToSessionCreateBreaker,
            ...(options.deviceId ? { isLocalTaskDevice: (device: string) => device === options.deviceId?.() } : {}),
          }
        : {}),
      ...(options.groupChat
        ? {
            groupChat: createGroupChatToolCallbacks(
              'getService' in options.groupChat
                ? { ...options.groupChat, withAccountDataAccess }
                : { getService: () => options.groupChat as GroupChatAgentService, withAccountDataAccess },
            ),
          }
        : {}),
      ...(options.sessionControl ? { sessionControl: { ...options.sessionControl, crossDeviceAvailable: false },
        sessionQueue: {
          crossDeviceAvailable: false,
          listSessionQueue: (id: string, callerSessionId?: string) => options.sessionControl!.listSessionQueue(id, callerSessionId),
          listSessionQueuedCounts: async (ids: string[]) => {
            const counts: Record<string, number> = {};
            for (const id of ids) {
              const result = await options.sessionControl!.listSessionQueue(id);
              if (result.ok) counts[id] = result.messages.length;
            }
            return { ok: true as const, counts };
          },
        },
      } : {}),
      ...(options.turnNotification ? { turnNotification: options.turnNotification } : {}),
      hostServices: createHostServiceToolExecutor(services, {
        pluginCall: getPluginHostToolCaller,
        getGhost: options.getGhost,
        supportsPluginServer,
        crossDeviceAvailable: false,
        listDevices: async (context) => {
          const assertNotBlocked = () => {
            if (
              context.sessionId
              && (options.isSessionCallerBlocked?.(context.sessionId)
                || options.companionHistory?.isCallerBlocked?.(context.sessionId))
            ) {
              throw new Error('PERMISSION_DENIED');
            }
          };
          try {
            return await withAccountDataAccess(context.sessionId, async (assertCurrent) => {
              await assertCurrent();
              assertNotBlocked();
              return {
                devices: [{ deviceId: 'local', deviceName: 'Local', local: true, online: true, available: true }],
                crossDeviceAvailable: false,
              };
            });
          } catch (error) {
            const message = error instanceof Error ? error.message : '';
            if (
              message === 'PERMISSION_DENIED'
              || message === 'OWNER_SCOPE_CHANGED'
              || message === 'Account data is unavailable for this task'
            ) {
              throw new Error('PERMISSION_DENIED');
            }
            throw error;
          }
        },
      }),
      ...(options.hostDiagnostics ? { hostDiagnostics: options.hostDiagnostics } : {}),
      botDmThreads: options.botDmThreads && {
        ...options.botDmThreads,
        sessionUrl: (id: string) => buildSessionDeepLink(id, { deviceId: options.deviceId?.() }),
      },
      productHelpDocs: HELP_KNOWLEDGE,
      resolveSurface: async ({ sessionId }) => {
        const db = current() ? tryGetDbClient() : null;
        return db ? resolveHelperSurface(db, sessionId) : 'restricted';
      },
      history: { ...createHistoryToolCallbacks({
        authorizeCall,
        invokeRemote: historyRemote ? invokeHistory : options.invokeRemote,
        available: historyRemote?.available,
        ...(options.companionHistory ? {
          companionCloud: {
            ...options.companionHistory,
            getDb: () => current() ? tryGetDbClient() : null,
            isScopeCurrent: db => current() && db === tryGetDbClient(),
          },
        } : {}),
        taskInbox: {
          createActivityReader: (persisted, rows) => {
            const terminalErrors = new Map(rows.map((row) => [row.id, row.terminalErrorAt]));
            return createSessionActivityReader({
              getLiveSnapshot: (sessionId) => options.sessionControl?.getLiveActivity?.(sessionId) ?? null,
              getPersistedFacts: async (sessionId) => persisted.get(sessionId) ?? null,
              getLatestTerminal: async (sessionId) => {
                const createdAt = terminalErrors.get(sessionId);
                return createdAt == null ? undefined : { status: 'error', createdAt };
              },
              isTurnRunning: (sessionId) => options.getSession(sessionId)?.isTurnRunning() === true,
            });
          },
          getLiveSession: options.getSession,
          isProjectMuted: isSessionProjectMutedSync,
          listQueuedCounts: options.sessionControl?.listQueuedCounts
            ? async (sessionIds) => {
                try {
                  return await options.sessionControl!.listQueuedCounts!(sessionIds);
                } catch {
                  return null;
                }
              }
            : undefined,
          getUserDataDir: () => ownerScopedPath(options.profileDir, options.ownerId),
        },
      }), remote: historyRemote },
      ...(options.files ? { files: createFileToolExecutor(options.files, getPluginHostToolCaller) } : {}),
      ...(options.storage ? { storage: createStorageToolExecutor(options.storage, getPluginHostToolCaller) } : {}),
      terminal: createTerminalToolExecutor({ service: terminal, owner: options.owner,
        pending: () => !current(), pluginCall: getPluginHostToolCaller, getGhost: options.getGhost,
        getSession: options.getSession, pluginDirectory: id => ownerScopedPath(options.profileDir, options.ownerId, 'ghost-fs', id) }),
    },
  });

  const imChannelMcps = options.imChannels
    ? createHostImChannelMcpProviders({
        ...options.imChannels,
        current,
        profileHold: () => options.profileHold?.() ?? null,
        getSession: options.getSession,
      })
    : null;
  if (imChannelMcps) {
    providers.push(
      ...imChannelMcps.providers,
      ...createHostFeishuMcpProviders({
        caller: imChannelMcps.caller,
        interactiveCard: feishuInteractiveCard,
        getPluginRegistry: options.imChannels?.getPluginRegistry,
      }),
    );
  }
  if (imChannelMcps && options.imOutbound) {
    providers.push(createHostImOutboundProvider(imChannelMcps.caller, options.imOutbound));
  }

  services.replace(providers);
  return {
    providers, terminal, services,
    imChannelCaller: imChannelMcps?.caller ?? null,
    catalogServicesForCapabilities: () => services.projectForCapabilities(supportsPluginServer),
    hasScheduler: Boolean(options.scheduler),
    hasModelRegistry: () => (getActiveCatalog().modelRegistry ?? null) !== null,
    async readsAccountHistory(sessionId: string | undefined): Promise<boolean> {
      if (!sessionId && getPluginHostToolCaller()) return true;
      return (await authorizeCall({ sessionId, server: 'cindy_helper', tool: 'history', args: {} })).ok;
    },
    request(id: string, payload: unknown, pageCurrent: () => boolean) {
      return handlePluginHostToolRequest(id, payload, () => current() && pageCurrent(), withPluginSchedulerApproval(id, {
        onActionAdmitted: options.onActionAdmitted,
        owner: options.owner, getGhost: options.getHostToolGhost ?? options.getGhost,
        modelRegistry: () => getActiveCatalog().modelRegistry ?? null,
        modelPriceOverrides: hostModelPriceOverrides,
        createRuntime: (server, caller) => {
          if (!supportsPluginServer(server)) return null;
          const root = server === 'cindy_docs' ? ownerScopedPath(options.profileDir, options.ownerId, 'ghost-fs', caller.pluginId) : '';
          const runtime = createProviderHostToolRuntime(providers, server, caller, root);
          if (!runtime || !root) return runtime;
          return {
            describe: tool => runtime.describe(tool),
            close: () => runtime.close(),
            call: async (tool, args) => {
              if (!current() || !pageCurrent()) throw new Error('PERMISSION_DENIED');
              const held = options.profileHold?.();
              if (held) throw holdError(held);
              await fs.promises.mkdir(root, { recursive: true });
              if (!current() || !pageCurrent()) throw new Error('PERMISSION_DENIED');
              return runtime.call(tool, args);
            },
          };
        },
        unavailableRuntimeError: { errorCode: 'UNSUPPORTED_CAPABILITY',
          message: payload && typeof payload === 'object' && 'server' in payload && payload.server === 'cindy_computer'
            ? 'Computer control is not connected to this Node plugin runtime.'
            : 'This execution environment does not support the requested Host service.' },
      }));
    },
    stopPlugin(id: string) { options.confirmations.cancelPlugin(id); terminal.disposePlugin(id); },
    close() {
      closed = true;
      historyLifetime.abort();
      sendToSessionCreateDeduplicator.clear();
      sendToSessionCreateBreaker.clear();
      services.replace([]);
      terminal.disposeScoped();
    },
  };
}
