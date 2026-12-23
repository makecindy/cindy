import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, ne, or } from 'drizzle-orm';
import type { MessageSourceGroup } from '@cindy/maker-shared/message-source';
import { normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import { permissionModeOrAsk } from '@cindy/maker-shared/permission-mode';
import { buildSessionDeepLink } from '../../../desktop/src/main/sessionDeepLink.js';
import { captureFeishuPlanOwner } from '../../../desktop/src/main/scheduler-host/feishuDelivery.js';
import {
  captureCindyGroupPlanOwner,
  resolveActiveCompanionBotIdForSession,
} from '../../../desktop/src/main/scheduler-host/cindyGroupDelivery.js';
import { runFeishuCard } from '../../../desktop/src/main/im/feishu/personalCards.js';
import { holdError, holdRefusal, type ProfileHold } from './profile-hold.js';
import type { createHostSessionControl } from './session-control.js';
import {
  createLiziMcpProviders,
  createSendToSessionCreateBreaker,
  createSendToSessionCreateDeduplicator,
  isTeammateManagementWriteAction,
  type HostDiagnosticsToolCallbacks,
  type OrcaMcpDeps,
  type SchedulerMcpDeps,
  type TeammateManagementCallbacks,
  type ToolCallAuthorizer,
  type TurnNotificationCallbacks,
  type XdtHelperMcpDeps,
} from '@cindy/mcps';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { listMessagesForAgentHandoff } from '../../../desktop/src/main/localDb/agentHandoffHistory.js';
import type { AutoReviewHistoryMessage } from '../../../desktop/src/main/maker-ipc/autoReviewUserIntent.js';
import { captureAgentRequest, type RequestInputEvidence } from '../../../desktop/src/main/maker-ipc/forwardedRequest.js';
import { readSessionDelegationDepth } from '../../../desktop/src/main/maker-ipc/sessionDelegationDepthCore.js';
import {
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import type { GroupTaskCreated } from '../../../desktop/src/main/maker-ipc/botGroupToolAuthorizationCore.js';
import { setTaskResponsibility } from '../../../desktop/src/main/maker-ipc/botTaskResponsibility.js';
import { SESSION_STATUS_PROJECTION } from '../../../desktop/src/shared/pluginObserve.js';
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
import {
  assertTaskActionCurrent,
  captureTaskActionSyncGuard,
} from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.js';
import { readExplicitBotModelChain } from '../../../desktop/src/main/maker-host/bot-model-chain-settingsCore.js';
import type { BotModelRoute } from '../../../desktop/src/shared/botModelChain.js';
import { readBotProjectMode } from '../../../desktop/src/shared/botProjectMode.js';
import type { CompanionCloudSnapshot } from '../../../desktop/src/shared/companionCloud.js';
import { extractIpcError } from '../../../desktop/src/shared/ipcError.js';
import type { CompanionProfileSyncOptions } from './companion-local.js';
import type { CompanionProfileSyncResult } from './companion-runtime.js';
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
import { DeviceLinkError, DL_SESSION_HANDOFF_CHANNEL, type InvokeResultPayload } from '@cindy/device-link';
import {
  createDesktopHostDevicesReader,
  createHistoryRemoteDeps,
  projectHostDevices,
  type HostDeviceDirectorySnapshot,
} from '../../../desktop/src/main/mcp-integrations/historyDevices.js';
import {
  createRemoteSessionHandoff,
  type RemoteSessionHandoffRequest,
  type ReplyAccessBlock,
  type TaskMovedTo,
} from '../../../desktop/src/main/mcp-integrations/sessionHandoffRemote.js';
import { setTaskActionLeaseTransport } from '../../../desktop/src/main/maker-ipc/remoteTaskActionReceipt.js';
import type { CapturedAgentRequest } from '../../../desktop/src/main/maker-ipc/forwardedRequest.js';
import { readSessionSenderMessageAnchor } from '../../../desktop/src/main/maker-ipc/senderMessageAnchor.js';
import { readTeammateDirectory } from '../../../desktop/src/main/localDb/teammateDirectory.js';
import { botProfiles, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { parseSessionCreatedBy } from '../../../desktop/src/shared/sessionOrigin.js';
import { pluginEngineKeyFromProviderId } from '../../../desktop/src/shared/pluginEngines.js';
import { checkWorktreeBaseRefArg } from '../../../desktop/src/main/worktree/sourceRef.js';
import { createSchedulerRemoteDeps } from '../../../desktop/src/main/mcp-integrations/schedulerDevices.js';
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
import {
  createHostCompanionSelfProfileService,
  type HostCompanionSelfProfileExternalPorts,
} from './companion-self-profile.js';
import { HOST_PROFILE_IN_USE_BY_DESKTOP } from './profile-coexistence.js';

const PROFILE_WRITE_TOOLS = new Set([
  'ensure_dm_thread',
  'create_project',
  'update_project_info',
  'rename_project',
  'remove_project',
  'hibernate_task_worktree',
  'update_teammate_profile',
  'update_bot_profile',
]);
let activeLeaseTransport: ((deviceId: string, request: Record<string, unknown>) => Promise<InvokeResultPayload>) | null = null;

interface Options {
  profileDir: string;
  ownerId: string;
  owner(): DataOwnerPushStamp;
  current(): boolean;
  profileHold?(): ProfileHold | null;
  hasFeishuConnection?(): boolean;
  deviceId?(): string;
  onProjectsChanged?(catalogChanged: boolean): void;
  getGhost(id: string): InstalledGhost | null;
  getHostToolGhost?(id: string): PluginHostToolGhost | null;
  getSession(id: string): Session | undefined;
  confirmations: ReturnType<typeof createHostConfirmations>;
  learn?: ReturnType<typeof import('./learn-runtime.js').createHostLearnRuntime>['tools'];
  scheduler?: Pick<SchedulerMcpDeps, 'getScheduler' | 'listModels' | 'supportsScheduleDesktopNotification' | 'hookScript' | 'provisionDedicatedSession'>;
  getPluginPendingCallLookup?: () => {
    pendingCallSessionIdFor(ghostId: string, callId: string): string | null;
    pendingCallSessionIdsFor(ghostId: string): readonly string[];
  } | null;
  terminal?: HostTerminalService;
  assertNewWork?: () => void;
  files?: () => GhostFsSlot;
  storage?: () => HostStorageService;
  invokeRemote?: (
    deviceId: string,
    channel: string,
    args: unknown[],
    options?: { preSend?: () => void },
  ) => Promise<InvokeResultPayload>;
  crossDevice?: {
    canUseDeviceLink(): boolean;
    isBoundaryPending?(): boolean;
    listDeviceDirectory(): Promise<HostDeviceDirectorySnapshot>;
    captureAccess(): () => void;
    invokeScheduleRead?(
      deviceId: string,
      channel: string,
      args: unknown[],
      options?: { preSend?: () => void },
    ): Promise<InvokeResultPayload>;
    invokeScheduleCall?(
      deviceId: string,
      channel: string,
      args: unknown[],
      options?: { preSend?: () => void },
    ): Promise<InvokeResultPayload>;
    invokeTool?(
      deviceId: string,
      channel: string,
      args: unknown[],
      options?: { preSend?: () => void; onRequestWritten?: () => void },
    ): Promise<InvokeResultPayload>;
    inboundAccessBlock?(deviceId: string): ReplyAccessBlock | null;
    captureRequest?: (sessionId: string, supplement: string, target?: { sessionId?: string }) => Promise<CapturedAgentRequest>;
  };
  isSessionCallerBlocked?: (sessionId: string) => boolean;
  companionHistory?: Pick<CompanionCloudHistoryDeps, 'getRuntime' | 'isCallerBlocked' | 'authorizeGroupOwner'>;
  orca?: OrcaMcpDeps;
  taskModels?: NonNullable<XdtHelperMcpDeps['listAvailableModels']>;
  taskActions?: Omit<Parameters<typeof createDesktopTaskActionAuthorizer>[0], 'getSession' | 'confirm'>;
  sessionControl?: ReturnType<typeof createHostSessionControl>;
  turnNotification?: TurnNotificationCallbacks;
  hostDiagnostics?: HostDiagnosticsToolCallbacks;
  withInputAttempt?<T>(run: () => Promise<T>): Promise<T>;
  groupTasks?: ReturnType<typeof import('./group-task-tool.js').createHostGroupTaskTool>;
  groupTaskReporting?: {
    activeGroupInput(sessionId: string): string | undefined;
    reportTaskCreated(sessionId: string, clientId: string, task: GroupTaskCreated): void;
    readOwnerSource(sessionId: string, clientId: string): MessageSourceGroup | undefined;
  };
  onBotResponsibilityChanged?(botId: string): void;
  listActiveSessionIds?: () => Iterable<string>;
  groupChat?: Omit<GroupChatToolCallbackDeps, 'withAccountDataAccess'> | GroupChatAgentService;
  botDmThreads?: XdtHelperMcpDeps['botDmThreads'];
  companionSelfProfile?: HostCompanionSelfProfileExternalPorts;
  hibernateTaskWorktree?: XdtHelperMcpDeps['hibernateTaskWorktree'];
  teammateProfile?: {
    readProfile(botId: string): Promise<{
      id: string;
      name: string;
      description: string;
      identitySource: string;
      userContextSource?: string;
      avatar: string;
      avatarColor: string;
      status: string;
      currentVersion: number;
      canonicalSessionId?: string | null;
      skills: string[];
      capabilities: Record<string, unknown>;
    } | null>;
    updateProfile(
      input: Record<string, unknown>,
      expectedVersion?: number,
      assertExternal?: () => void,
      options?: { skipImmediateCloudSync?: boolean },
    ): Promise<{ id: string; currentVersion: number }>;
    readEffectiveModelChain(config: Record<string, unknown>): Promise<BotModelRoute[]>;
    cloudSnapshot(): CompanionCloudSnapshot;
    isShadowed(botId: string): boolean;
    isLocalOnly(botId: string): boolean;
    syncCloudProfile?(botId: string, options?: CompanionProfileSyncOptions): Promise<CompanionProfileSyncResult>;
  };
  t(key: string): string;
}

function extractCrossDeviceStringArgs(value: unknown, depth = 0): string[] {
  if (depth > 6 || value === null || value === undefined) return [];
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const entry of value) {
      out.push(...extractCrossDeviceStringArgs(entry, depth + 1));
    }
    return out;
  }
  if (typeof value === 'object' && 'item' in (value as Record<string, unknown>)) {
    return extractCrossDeviceStringArgs((value as { item?: unknown }).item, depth + 1);
  }
  return [];
}

export function createHostCrossDeviceRequestCapturer(ports: {
  getAcceptedInputProvenance(sessionId: string): RequestInputEvidence | null | undefined;
  getSession(sessionId: string): Session | null | undefined;
  isSessionCallerBlocked(sessionId: string): boolean;
  isActiveInputOwnerContinuation(sessionId: string): boolean;
  readLatestUserMessages?: (sessionId: string) => Promise<AutoReviewHistoryMessage[]>;
}) {
  const readLatest = ports.readLatestUserMessages
    ?? (sessionId => listMessagesForAgentHandoff(sessionId, 1, undefined, 'user'));
  return async (sessionId: string, supplement: string, target?: { sessionId?: string }) => {
    const provenance = ports.getAcceptedInputProvenance(sessionId) ?? null;
    const liveSession = ports.getSession(sessionId);
    const planning = liveSession?.stablePlanModeState?.enabled === true
      || liveSession?.stablePermissionModeState?.mode === 'plan';
    const blocked = ports.isSessionCallerBlocked(sessionId);
    const ownerVerified = !planning && !blocked && ports.isActiveInputOwnerContinuation(sessionId);
    const relayed = !planning && !blocked && (
      provenance?.delegatedRequest?.ownerVerified === true
      || provenance?.delegatedRequest?.delegatedText !== undefined
    );
    return captureAgentRequest(
      sessionId,
      supplement,
      provenance,
      () => readLatest(sessionId),
      ownerVerified || relayed,
      ownerVerified,
      target?.sessionId,
    );
  };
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
  const activeCallContext = new AsyncLocalStorage<{ sessionId?: string; assertAllowed: () => void }>();
  const isSessionBlocked = (sessionId: string): boolean => Boolean(
    options.isSessionCallerBlocked?.(sessionId)
    || options.companionHistory?.isCallerBlocked?.(sessionId),
  );
  const assertActiveCrossDeviceAllowed = () => {
    const active = activeCallContext.getStore();
    active?.assertAllowed();
    if (active?.sessionId && isSessionBlocked(active.sessionId)) {
      throw new Error('PERMISSION_DENIED');
    }
  };
  const confirmTaskAction = createTaskActionConfirmation({ getSession: options.getSession, t: options.t });
  const authorizeTaskCall = createTaskToolCallAuthorizer({
    getDb: () => current() ? tryGetDbClient() : null,
    isScopeCurrent: db => current() && db === tryGetDbClient(),
    authorizePluginCall: authorizePluginHostToolCall,
    authorizeAction: options.taskActions ? createDesktopTaskActionAuthorizer({ ...options.taskActions,
      getSession: options.getSession, confirm: confirmTaskAction,
    }) : async () => ({ ok: false, errorCode: 'HOST_NOT_READY', message: 'Task input authority is unavailable.' }),
  });
  const HOST_READ_ONLY_SCHEDULER_TOOLS: ReadonlySet<string> = new Set([
    'schedule_list',
    'schedule_get',
    'schedule_list_runs',
  ]);
  const authorizeCall: ToolCallAuthorizer = async call => {
    const argsObj = call.args && typeof call.args === 'object' ? (call.args as Record<string, unknown>) : undefined;
    const selfDeviceId = options.deviceId?.();
    const isRemoteDeviceArg = (value: unknown): boolean => (
      typeof value === 'string'
      && value.trim().length > 0
      && value !== 'local'
      && value !== selfDeviceId
    );
    const isRemoteSchedulerReadOnly = call.server === 'cindy_scheduler'
      && HOST_READ_ONLY_SCHEDULER_TOOLS.has(call.tool)
      && isRemoteDeviceArg(argsObj?.device);
    const writesProfile = (call.server === 'cindy_scheduler' && !isRemoteSchedulerReadOnly)
      || (call.server === 'cindy_helper' && (PROFILE_WRITE_TOOLS.has(call.tool) || isTeammateManagementWriteAction(call.tool, argsObj)));
    const profileHold = () => writesProfile ? options.profileHold?.() : null;
    let held = profileHold();
    if (held) {
      const { code: errorCode, ...detail } = holdRefusal(held);
      return { ok: false, errorCode, ...detail };
    }

    const isQualifiedRemoteTarget = (value: unknown): boolean => {
      if (typeof value !== 'string') return false;
      const trimmed = value.trim();
      return (
        trimmed.includes('::')
        && !trimmed.startsWith('local::')
        && !(selfDeviceId && trimmed.startsWith(`${selfDeviceId}::`))
        && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
        && !trimmed.startsWith('[')
      );
    };
    const isCrossDeviceSchedulerCall = call.server === 'cindy_scheduler'
      && isRemoteDeviceArg(argsObj?.device);
    const hasRemoteSessionIds = extractCrossDeviceStringArgs(argsObj?.session_ids)
      .some(isQualifiedRemoteTarget);
    const isCrossDeviceHelperCall = call.server === 'cindy_helper'
      && (
        call.tool === 'list_history_devices'
        || call.tool === 'host_devices'
        || isRemoteDeviceArg(argsObj?.device)
        || isRemoteDeviceArg(argsObj?.execution_device_id)
        || isRemoteDeviceArg(argsObj?.provider_device_id)
        || isRemoteDeviceArg(argsObj?.agent_device_id)
        || isRemoteDeviceArg(argsObj?.target_device_id)
        || isQualifiedRemoteTarget(argsObj?.target_session_id)
        || isQualifiedRemoteTarget(argsObj?.session_id)
        || isQualifiedRemoteTarget(argsObj?.source_session_id)
        || hasRemoteSessionIds
      );
    const isCrossDeviceCall = isCrossDeviceSchedulerCall || isCrossDeviceHelperCall;
    if (isCrossDeviceCall && call.sessionId && isSessionBlocked(call.sessionId)) {
      return {
        ok: false,
        errorCode: 'PERMISSION_DENIED',
        message: isCrossDeviceSchedulerCall
          ? 'Cross-device schedule queries require an account-scoped task.'
          : 'Cross-device task access requires an account-scoped task.',
      };
    }

    const database = getCurrentDbClientSnapshot();
    const decision = await authorizeTaskCall(call);
    if (!decision.ok) return decision;
    held = profileHold();
    if (held) {
      const { code: errorCode, ...detail } = holdRefusal(held);
      return { ok: false, errorCode, ...detail };
    }
    const assertCurrent = () => {
      if (!current() || !database || database !== getCurrentDbClientSnapshot()) throw new Error('OWNER_SCOPE_CHANGED');
    };
    const assertCallAllowed = () => {
      assertCurrent();
      if (isCrossDeviceCall && call.sessionId && isSessionBlocked(call.sessionId)) {
        throw new Error('PERMISSION_DENIED');
      }
    };
    try {
      assertCallAllowed();
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      return message === 'PERMISSION_DENIED'
        ? {
            ok: false,
            errorCode: 'PERMISSION_DENIED',
            message: isCrossDeviceSchedulerCall
              ? 'Cross-device schedule queries require an account-scoped task.'
              : 'Cross-device task access requires an account-scoped task.',
          }
        : { ok: false, errorCode: 'OWNER_SCOPE_CHANGED', message: 'Host account changed.' };
    }
    return { ok: true, run: operation => {
      const run = async () => {
        assertCallAllowed();
        const occupied = profileHold();
        if (occupied) throw holdError(occupied);
        let result: Awaited<ReturnType<typeof operation>>;
        try {
          result = await activeCallContext.run(
            { sessionId: call.sessionId, assertAllowed: assertCallAllowed },
            operation,
          );
          assertCallAllowed();
        } catch (error) {
          if (error instanceof Error && error.message === 'PERMISSION_DENIED') {
            return {
              isError: true,
              content: [{
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  errorCode: 'PERMISSION_DENIED',
                  message: isCrossDeviceSchedulerCall
                    ? 'Cross-device schedule queries require an account-scoped task.'
                    : 'Cross-device task access requires an account-scoped task.',
                }),
              }],
            } as Awaited<ReturnType<typeof operation>>;
          }
          throw error;
        }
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
  const projectTools = createProjectToolCallbacks({
    beginProjectImportWait: id => options.getSession(id)?.beginProjectImportWait(),
    deviceId: () => options.deviceId?.() ?? 'local',
    withAccountDataAccess,
    invokeRemote: async (device, channel, args, request) => {
      request?.preSend?.();
      const invoke = options.crossDevice?.invokeTool ?? options.invokeRemote;
      if (!invoke) throw new DeviceLinkError('NOT_CONNECTED', 'Device Link is unavailable');
      return invoke(device, channel, args, request);
    },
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
  const crossDevice = options.crossDevice;
  const captureCrossDeviceCallGuard = () => {
    const pluginGuard = getPluginHostToolCaller()?.assertCurrent;
    const callContext = activeCallContext.getStore();
    if (!pluginGuard && !callContext) return undefined;
    return () => {
      pluginGuard?.();
      callContext?.assertAllowed();
      if (callContext?.sessionId && isSessionBlocked(callContext.sessionId)) {
        throw new Error('PERMISSION_DENIED');
      }
    };
  };
  const readSchedulerDeviceDirectory = async () => {
    if (!crossDevice || !current() || !crossDevice.canUseDeviceLink()) {
      throw new Error('DEVICE_LINK_NOT_READY');
    }
    const assertAccess = crossDevice.captureAccess();
    const invocationGuard = captureCrossDeviceCallGuard();
    assertAccess();
    invocationGuard?.();
    const directory = await crossDevice.listDeviceDirectory();
    assertAccess();
    invocationGuard?.();
    return {
      devices: projectHostDevices(directory.devices).map(({ online: _online, ...device }) => device),
      ...(directory.partial === true ? { partial: true } : {}),
      ...(directory.stale === true ? { stale: true } : {}),
    };
  };
  const captureCrossDeviceAccess = () => {
    if (!crossDevice || !current()) throw new Error('OWNER_SCOPE_CHANGED');
    const assertAccess = crossDevice.captureAccess();
    const assertOwner = () => {
      if (!current()) throw new Error('OWNER_SCOPE_CHANGED');
      assertAccess();
    };
    assertOwner();
    return assertOwner;
  };
  const scheduleInvoke = crossDevice?.invokeScheduleCall ?? crossDevice?.invokeScheduleRead;
  const schedulerRemote = crossDevice && scheduleInvoke
    ? createSchedulerRemoteDeps({
        readOnly: true,
        allowedWriteOps: ['run-now'],
        isAvailable: () => current() && crossDevice.canUseDeviceLink(),
        listDevices: async () => (await readSchedulerDeviceDirectory()).devices,
        listDeviceDirectory: readSchedulerDeviceDirectory,
        captureAccess: captureCrossDeviceAccess,
        captureInvocationGuard: captureCrossDeviceCallGuard,
        translate: options.t,
        invoke: (deviceId, channel, args, request) =>
          scheduleInvoke(deviceId, channel, args, request),
      })
    : undefined;
  const remoteToolInvoke = crossDevice?.invokeTool;
  const historyRemote = crossDevice && remoteToolInvoke
    ? createHistoryRemoteDeps({
        listDevices: async () => {
          assertActiveCrossDeviceAllowed();
          if (!current() || !crossDevice.canUseDeviceLink()) {
            throw new DeviceLinkError('REMOTE_DISABLED', 'Remote control is disabled');
          }
          const directory = await crossDevice.listDeviceDirectory();
          assertActiveCrossDeviceAllowed();
          return { devices: [...directory.devices] };
        },
        getLocalDeviceId: options.deviceId,
        captureAccess: captureCrossDeviceAccess,
        invoke: async (deviceId, channel, args, request) => {
          assertActiveCrossDeviceAllowed();
          if (!current() || !crossDevice.canUseDeviceLink()) {
            throw new DeviceLinkError('REMOTE_DISABLED', 'Remote control is disabled');
          }
          const result = await remoteToolInvoke(deviceId, channel, args, {
            ...request,
            preSend: () => {
              assertActiveCrossDeviceAllowed();
              request?.preSend?.();
            },
          });
          assertActiveCrossDeviceAllowed();
          return result;
        },
      })
    : undefined;
  const installedLeaseTransport = crossDevice && remoteToolInvoke
    ? (deviceId: string, request: Record<string, unknown>) =>
        remoteToolInvoke(deviceId, DL_SESSION_HANDOFF_CHANNEL, [request])
    : null;
  if (installedLeaseTransport) {
    activeLeaseTransport = installedLeaseTransport;
    setTaskActionLeaseTransport(installedLeaseTransport);
  }
  const remoteSessionHandoff = crossDevice && remoteToolInvoke
    ? createRemoteSessionHandoff({
        ...(crossDevice.captureRequest ? { captureRequest: crossDevice.captureRequest } : {}),
        captureAccess: captureCrossDeviceAccess,
        ...(crossDevice.inboundAccessBlock ? { inboundAccessBlock: crossDevice.inboundAccessBlock } : {}),
        invoke: async (deviceId, channel, args, request) => {
          assertActiveCrossDeviceAllowed();
          if (!current() || !crossDevice.canUseDeviceLink()) {
            throw new DeviceLinkError('REMOTE_DISABLED', 'Remote control is disabled');
          }
          const result = await remoteToolInvoke(deviceId, channel, args, {
            ...request,
            preSend: () => {
              assertActiveCrossDeviceAllowed();
              request?.preSend?.();
            },
          });
          assertActiveCrossDeviceAllowed();
          return result;
        },
      })
    : null;
  const remoteHandoffSender = async (
    dispatcherSessionId: string | undefined,
  ): Promise<RemoteSessionHandoffRequest['sender']> => {
    if (!dispatcherSessionId) {
      const plugin = getPluginHostToolCaller();
      if (!plugin) throw new Error('NO_SESSION_CONTEXT');
      return { kind: 'plugin', pluginId: plugin.caller.pluginId };
    }
    const dbClient = tryGetDbClient();
    const [[row], [botRow], messageClientId] = await Promise.all([
      dbClient
        ? dbClient.drizzle.select({ title: sessions.title, createdBySession: sessions.createdBySession }).from(sessions)
          .where(eq(sessions.id, dispatcherSessionId)).limit(1).catch(() => [])
        : Promise.resolve([]),
      dbClient
        ? dbClient.drizzle.select({ botId: botSessionLinks.botId, botName: botProfiles.displayName })
          .from(botSessionLinks)
          .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
          .where(and(
            eq(botSessionLinks.sessionId, dispatcherSessionId),
            isNull(botSessionLinks.archivedAt),
            inArray(botSessionLinks.role, ['canonical', 'thread', 'channel', 'group', 'routine', 'collab']),
            ne(botProfiles.status, 'deleting'),
          ))
          .limit(1).catch(() => [])
        : Promise.resolve([]),
      readSessionSenderMessageAnchor(dbClient?.drizzle, dispatcherSessionId),
    ]);
    const inheritedOrigin = parseSessionCreatedBy(row?.createdBySession ?? null);
    const botId = botRow?.botId ?? undefined;
    const botName = botId ? (botRow?.botName || botId) : undefined;
    const activeGroupInput = options.groupTaskReporting?.activeGroupInput(dispatcherSessionId);
    const liveGroupSource = botId || !activeGroupInput
      ? undefined
      : options.groupTaskReporting?.readOwnerSource(dispatcherSessionId, activeGroupInput);
    const groupId = botId ? undefined : (liveGroupSource?.groupId ?? inheritedOrigin?.groupId);
    const groupName = groupId ? (liveGroupSource?.name ?? inheritedOrigin?.groupName) : undefined;
    return {
      sessionId: dispatcherSessionId,
      ...(row?.title ? { title: row.title } : {}),
      ...(botId ? { botId, ...(botName ? { botName } : {}) } : {}),
      ...(groupId ? { groupId, ...(groupName ? { groupName } : {}) } : {}),
      ...(messageClientId ? { messageClientId } : {}),
    };
  };
  const captureGroupCardTarget = (dispatcherSessionId: string | undefined) => {
    if (!dispatcherSessionId || !options.groupTaskReporting || !current() || isSessionBlocked(dispatcherSessionId)) return null;
    const clientId = options.groupTaskReporting.activeGroupInput(dispatcherSessionId);
    if (!clientId) return null;
    const source = options.groupTaskReporting.readOwnerSource(dispatcherSessionId, clientId);
    if (!source) return null;
    const owner = getCurrentDbClientSnapshot();
    if (!owner) return null;
    return { clientId, source, owner };
  };
  const emitGroupCardIfStillCurrent = (
    dispatcherSessionId: string | undefined,
    captured: ReturnType<typeof captureGroupCardTarget>,
    task: GroupTaskCreated,
  ) => {
    if (!dispatcherSessionId || !captured || !options.groupTaskReporting) return;
    if (
      !current()
      || isSessionBlocked(dispatcherSessionId)
      || getCurrentDbClientSnapshot() !== captured.owner
      || options.groupTaskReporting.activeGroupInput(dispatcherSessionId) !== captured.clientId
      || options.groupTaskReporting.readOwnerSource(dispatcherSessionId, captured.clientId) !== captured.source
    ) {
      return;
    }
    options.groupTaskReporting.reportTaskCreated(dispatcherSessionId, captured.clientId, task);
  };
  const captureRemoteBotTaskResponsibility = async (
    dispatcherSessionId: string | undefined,
    targetDevice: string,
  ): Promise<((qualifiedSessionId: string) => Promise<void>) | null> => {
    if (!dispatcherSessionId || !current() || isAppSessionBoundaryPending() || isSessionBlocked(dispatcherSessionId)) {
      return null;
    }
    const owner = getCurrentDbClientSnapshot();
    if (!owner) return null;
    const scope = activeOwnerScopeKey();
    const root = ownerScopedUserDataPath();
    const [row] = await owner.client.drizzle
      .select({ botId: botSessionLinks.botId })
      .from(botSessionLinks)
      .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
      .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
      .where(and(
        eq(botSessionLinks.sessionId, dispatcherSessionId),
        inArray(botSessionLinks.role, ['canonical', 'thread', 'channel', 'group', 'routine', 'collab']),
        isNull(botSessionLinks.archivedAt),
        or(eq(sessions.source, 'bot'), eq(botSessionLinks.role, 'collab')),
        eq(sessions.status, 'active'),
        isNull(sessions.remoteHostId),
        eq(botProfiles.status, 'active'),
      ))
      .limit(1);
    if (!row?.botId) return null;
    const botId = row.botId;
    const assertScopeCurrent = () => {
      if (
        !current()
        || isAppSessionBoundaryPending()
        || activeOwnerScopeKey() !== scope
        || getCurrentDbClientSnapshot() !== owner
        || isSessionBlocked(dispatcherSessionId)
      ) {
        throw new Error('OWNER_SCOPE_CHANGED');
      }
    };
    const assertWritableCurrent = () => {
      assertScopeCurrent();
      const held = options.profileHold?.();
      if (held) throw holdError(held);
    };
    assertScopeCurrent();
    return async (qualifiedSessionId: string) => {
      assertWritableCurrent();
      const prefix = `${targetDevice}::`;
      const rawSessionId = qualifiedSessionId.startsWith(prefix) ? qualifiedSessionId.slice(prefix.length) : '';
      if (!rawSessionId || rawSessionId.includes('::')) return;
      await setTaskResponsibility(root, botId, qualifiedSessionId, true, assertWritableCurrent, { created: true });
      assertWritableCurrent();
      options.onBotResponsibilityChanged?.(botId);
    };
  };
  const reportRemoteGroupTaskResumed = async (
    dispatcherSessionId: string | undefined,
    captured: ReturnType<typeof captureGroupCardTarget>,
    target: { deviceId: string; sessionId: string },
    title: string,
    silent: boolean | undefined,
  ) => {
    if (!dispatcherSessionId || !captured || !remoteToolInvoke || !crossDevice) return;
    if (target.sessionId === dispatcherSessionId) return;
    if (target.deviceId === options.deviceId?.()) return;
    try {
      const assertAccess = captureCrossDeviceAccess();
      assertActiveCrossDeviceAllowed();
      if (!crossDevice.canUseDeviceLink()) return;
      const response = await remoteToolInvoke(
        target.deviceId,
        'local-db:sessions:get-many',
        [{ projection: SESSION_STATUS_PROJECTION, ids: [target.sessionId] }],
        {
          preSend: () => {
            assertActiveCrossDeviceAllowed();
            assertAccess();
          },
        },
      );
      assertAccess();
      assertActiveCrossDeviceAllowed();
      const rows = response.ok ? (response.result as { sessions?: unknown } | undefined)?.sessions : undefined;
      const ordinary = Array.isArray(rows) && rows.some(entry => (entry as { id?: unknown } | null)?.id === target.sessionId);
      if (!ordinary) return;
      emitGroupCardIfStillCurrent(dispatcherSessionId, captured, {
        taskId: target.sessionId,
        deviceId: target.deviceId,
        title,
        resumed: true,
        ...(silent === true ? { silent: true } : {}),
      });
    } catch {
      return;
    }
  };
  const replyAccessPrompted = new Set<string>();
  const withReplyAccessPrompt = <T extends { ok: boolean; replyAccess?: 'remote-control' | 'controller-revoked' }>(
    result: T,
    sessionId: string | undefined,
    deviceId: string,
  ): T & { replyAccessPrompt?: true } => {
    if (!result.replyAccess) return result;
    if (!result.ok) return { ...result, replyAccessPrompt: true };
    if (!sessionId) return result;
    const key = JSON.stringify([sessionId, deviceId]);
    if (replyAccessPrompted.has(key)) return result;
    if (replyAccessPrompted.size >= 1024) replyAccessPrompted.clear();
    replyAccessPrompted.add(key);
    return { ...result, replyAccessPrompt: true };
  };
  const MAX_TASK_MOVE_HOPS = 3;
  const deliverToMovedTask = async (
    first: TaskMovedTo,
    request: { message: string; delivery?: 'queue' | 'steer'; dispatcherSessionId?: string; silent?: boolean },
  ) => {
    let target = first;
    for (let hop = 1; ; hop++) {
      const isSelfTarget = target.deviceId === options.deviceId?.();
      const result = isSelfTarget
        ? options.groupTasks
          ? await options.groupTasks({
              targetSessionId: target.sessionId,
              message: request.message,
              ...(request.delivery === 'steer' ? { delivery: 'steer' as const } : {}),
              dispatcherSessionId: request.dispatcherSessionId,
              ...(request.silent === true ? { silent: true } : {}),
            })
          : { ok: false as const, errorCode: 'UNSUPPORTED_CAPABILITY' as const, message: 'Task handoff is unavailable.' }
        : remoteSessionHandoff
          ? await remoteSessionHandoff(
              { deviceId: target.deviceId, sessionId: target.sessionId },
              {
                message: request.message,
                ...(request.delivery === 'steer' ? { delivery: 'steer' as const } : {}),
                sender: () => remoteHandoffSender(request.dispatcherSessionId),
                ...(request.silent === true ? { silent: true } : {}),
              },
            )
          : { ok: false as const, errorCode: 'REMOTE_UNSUPPORTED' as const, message: 'This host cannot send to a task on another computer.' };
      if (!result.ok && result.errorCode === 'TASK_MOVED') {
        const rawNext = 'movedTo' in result ? result.movedTo : undefined;
        const next = rawNext && 'deviceId' in rawNext ? rawNext : undefined;
        if (!next || hop >= MAX_TASK_MOVE_HOPS) return { ...result, movedTo: next };
        target = next;
      } else {
        return { ...result, movedTo: target };
      }
    }
  };
  const sendToSessionCallback: XdtHelperMcpDeps['sendToSession'] = options.groupTasks || remoteSessionHandoff
    ? async (params) => {
        if (params.signal?.aborted) {
          return { ok: false as const, errorCode: 'REQUEST_CANCELLED' as const, message: 'Task creation cancelled by caller.' };
        }
        const isRemoteCreate = Boolean(
          !params.targetSessionId
          && params.device
          && params.device !== 'local'
          && params.device !== options.deviceId?.(),
        );
        if (isRemoteCreate) {
          if (params.dispatcherSessionId && isSessionBlocked(params.dispatcherSessionId)) {
            return { ok: false as const, errorCode: 'PERMISSION_DENIED' as const, message: 'Cross-device task dispatch requires an account-scoped task.' };
          }
          const checkedBaseRef = checkWorktreeBaseRefArg(params.baseRef, params.useWorktree);
          if (!checkedBaseRef.ok) {
            return { ok: false as const, errorCode: 'INVALID_ARGS' as const, message: checkedBaseRef.message };
          }
          if (
            params.modelGroup !== undefined
            && (params.agentKind !== undefined || params.model !== undefined || params.providerId !== undefined || params.agentDeviceId !== undefined)
          ) {
            return {
              ok: false as const,
              errorCode: 'INVALID_ARGS' as const,
              message: 'model_group 不能与 agent_kind / model / provider_id / provider_device_id 同时提供。',
            };
          }
          if (params.providerId !== undefined && params.agentKind !== 'acp') {
            return {
              ok: false as const,
              errorCode: 'INVALID_ARGS' as const,
              message: 'provider_id 仅支持本机供应商连接；远程新建任务时仅用于插件引擎(agent_kind="acp")。',
            };
          }
          if (params.agentKind === 'acp') {
            if (!params.providerId || !pluginEngineKeyFromProviderId(params.providerId)) {
              return {
                ok: false as const,
                errorCode: 'INVALID_ARGS' as const,
                message: 'agent_kind "acp" requires provider_id (acp-plugin:...) from list_available_models plugin_engines',
              };
            }
            if (params.fast) {
              return { ok: false as const, errorCode: 'INVALID_ARGS' as const, message: 'fast mode is not supported by plugin engine (acp)' };
            }
          }
          if (!remoteSessionHandoff || !params.dispatcherSessionId) {
            return { ok: false as const, errorCode: 'REMOTE_UNSUPPORTED' as const, message: 'Remote task creation is unavailable in this host.' };
          }
          const targetDevice = params.device!;
          const id = randomUUID();
          const qualifiedId = `${targetDevice}::${id}`;
          const groupCardTarget = captureGroupCardTarget(params.dispatcherSessionId);
          let recordCreation: ((qualifiedSessionId: string) => Promise<void>) | null = null;
          const rawResult = await remoteSessionHandoff(
            { deviceId: targetDevice, sessionId: id },
            {
              message: params.message,
              sender: () => remoteHandoffSender(params.dispatcherSessionId),
              ...(params.silent === true ? { silent: true } : {}),
              create: async () => {
                if (isSessionBlocked(params.dispatcherSessionId!)) {
                  throw new Error('Blocked caller cannot create remote tasks');
                }
                const dbClient = tryGetDbClient();
                const [source] = dbClient
                  ? await dbClient.drizzle.select({ permissionMode: sessions.permissionMode })
                    .from(sessions).where(eq(sessions.id, params.dispatcherSessionId!)).limit(1)
                  : [];
                if (!source) throw new Error('Source task is unavailable');
                recordCreation = await captureRemoteBotTaskResponsibility(params.dispatcherSessionId, targetDevice);
                return {
                  title: params.title?.trim() || undefined,
                  projectDir: params.projectDir,
                  workingDir: params.workingDir,
                  useWorktree: params.useWorktree,
                  ...(params.baseRef !== undefined ? { baseRef: params.baseRef } : {}),
                  ...(params.modelGroup !== undefined ? { modelGroup: params.modelGroup } : {}),
                  agentKind: params.agentKind,
                  ...(params.agentKind === 'acp' && params.providerId ? { providerId: params.providerId } : {}),
                  model: params.model,
                  effort: params.effort,
                  fast: params.fast,
                  agentDeviceId: params.agentDeviceId,
                  permissionMode: permissionModeOrAsk(source.permissionMode),
                };
              },
            },
          );
          const result = withReplyAccessPrompt(rawResult, params.dispatcherSessionId, targetDevice);
          if (!result.ok) {
            return {
              ok: false as const,
              errorCode: result.errorCode,
              message: ['DELIVERY_UNKNOWN', 'CREATED_NOT_DELIVERED'].includes(result.errorCode)
                ? `${result.message} Recovery target_session_id: ${qualifiedId}. Do not repeat create.`
                : result.message,
              ...(['DELIVERY_UNKNOWN', 'CREATED_NOT_DELIVERED'].includes(result.errorCode)
                ? { recoverySessionId: qualifiedId }
                : {}),
              ...(result.replyAccess ? { replyAccess: result.replyAccess, ...(result.replyAccessPrompt ? { replyAccessPrompt: true as const } : {}) } : {}),
            };
          }
          const resolvedTitle = result.targetTitle ?? (params.title?.trim() || normalizeAutoTitle(params.message));
          const accepted = {
            ...result,
            ...(result.worktreeStatus === 'provisioning'
              ? { wakeKind: 'provisioning' as const, worktreeStatus: 'provisioning' as const }
              : {}),
            targetSessionId: qualifiedId,
            targetDeviceId: targetDevice,
            ...(result.agentDeviceId !== undefined ? { providerDeviceId: result.agentDeviceId } : {}),
            targetTitle: resolvedTitle,
          };
          emitGroupCardIfStillCurrent(params.dispatcherSessionId, groupCardTarget, {
            taskId: id,
            deviceId: targetDevice,
            title: resolvedTitle,
            ...(params.silent === true ? { silent: true } : {}),
          });
          if (recordCreation) {
            try {
              await (recordCreation as (qualifiedSessionId: string) => Promise<void>)(qualifiedId);
            } catch {
              return { ...accepted, responsibilityRecorded: false };
            }
          }
          return accepted;
        }
        if (!options.groupTasks) {
          return { ok: false as const, errorCode: 'UNSUPPORTED_CAPABILITY' as const, message: 'Task handoff is unavailable.' };
        }
        return options.groupTasks(params);
      }
    : undefined;
  const teammateProfilePorts = options.teammateProfile;
  const teammateManagement: Partial<TeammateManagementCallbacks> | undefined = teammateProfilePorts
    ? {
        manageProfile: async params => {
          const isWrite = params.operation.action !== 'get';
          const stringList = (value: unknown) =>
            Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
          try {
            return await withAccountDataAccess(params.callerSessionId, async (assertAccountCurrent, assertAccountSync) => {
              if (isSessionBlocked(params.callerSessionId)) {
                return { ok: false as const, errorCode: 'PERMISSION_DENIED', message: 'Current task is not authorized to manage teammates.' };
              }
              const liveSession = options.getSession(params.callerSessionId);
              if (params.callerSessionInstanceId && liveSession && liveSession.instanceId !== params.callerSessionInstanceId) {
                return { ok: false as const, errorCode: 'PRECONDITION_FAILED', message: 'Current task instance changed; retry.' };
              }
              const actionGuard = isWrite ? captureTaskActionSyncGuard() : undefined;
              let assertGroupCurrent: (() => void) | undefined;
              const db = tryGetDbClient();
              const [link] = db
                ? await db.drizzle
                    .select({ botId: botSessionLinks.botId, role: botSessionLinks.role })
                    .from(botSessionLinks)
                    .where(and(eq(botSessionLinks.sessionId, params.callerSessionId), isNull(botSessionLinks.archivedAt)))
                    .limit(1)
                : [];
              await assertAccountCurrent();
              if (link?.role === 'group') {
                const auth = await options.companionHistory?.authorizeGroupOwner?.(params.callerSessionId, link.botId);
                if (!auth) {
                  return { ok: false as const, errorCode: 'PERMISSION_DENIED', message: 'Only authorized account owners may manage teammates from a group.' };
                }
                assertGroupCurrent = auth.assertCurrent;
              }
              const assertSync = () => {
                assertAccountSync();
                actionGuard?.();
                assertGroupCurrent?.();
                if (isSessionBlocked(params.callerSessionId)) {
                  throw new Error('PERMISSION_DENIED');
                }
                if (isWrite) {
                  const held = options.profileHold?.();
                  if (held) throw holdError(held);
                }
              };
              const assertCurrent = async () => {
                await assertAccountCurrent();
                assertSync();
                if (isWrite) await assertTaskActionCurrent();
              };
              await assertCurrent();
              let profile: Awaited<ReturnType<typeof teammateProfilePorts.readProfile>> = null;
              try {
                profile = await teammateProfilePorts.readProfile(params.teammateId);
              } catch (error) {
                if (extractIpcError(error)?.code !== 'NOT_FOUND') throw error;
              }
              await assertCurrent();
              if (!profile || profile.status === 'deleting') {
                return { ok: false as const, errorCode: 'NOT_FOUND', message: 'Teammate was not found on this Host.' };
              }
              if (teammateProfilePorts.isShadowed(params.teammateId)) {
                return { ok: false as const, errorCode: 'HOME_CONFLICT', message: 'Teammate home is on another computer.' };
              }
              if (params.operation.action === 'get') {
                const explicit = readExplicitBotModelChain(profile.capabilities);
                const effective = await teammateProfilePorts.readEffectiveModelChain(profile.capabilities);
                await assertCurrent();
                const snapshot = teammateProfilePorts.cloudSnapshot();
                const actor = snapshot.actors.find(item => item.externalId === profile.id);
                const localOnly = teammateProfilePorts.isLocalOnly(profile.id);
                return {
                  ok: true as const,
                  teammate_id: profile.id,
                  profile: {
                    id: profile.id,
                    name: profile.name,
                    description: profile.description,
                    identity_source: profile.identitySource,
                    user_context_source:
                      typeof profile.capabilities.userContextSource === 'string'
                        ? profile.capabilities.userContextSource
                        : (profile.userContextSource ?? ''),
                    avatar: profile.avatar,
                    avatar_color: profile.avatarColor,
                    status: profile.status,
                    version: profile.currentVersion,
                    canonical_session_id: profile.canonicalSessionId ?? null,
                  },
                  model: {
                    source: explicit === null ? 'default' : 'override',
                    candidates: effective,
                  },
                  memory: { enabled: profile.capabilities.memory !== false },
                  input_handoff: profile.capabilities.inputHandoff !== false,
                  capabilities: {
                    project_mode: readBotProjectMode(profile.capabilities),
                    skill_mode: profile.capabilities.skillMode ?? 'allowlist',
                    skills: profile.skills,
                    mcp_mode: profile.capabilities.mcpMode ?? 'inherit',
                    mcp_servers: stringList(profile.capabilities.mcpServers),
                    toolset_mode: profile.capabilities.toolsetMode ?? 'inherit',
                    toolsets: stringList(profile.capabilities.toolsets),
                  },
                  cloud_sync: {
                    cloud_enabled: snapshot.enabled,
                    synced: snapshot.enabled && !localOnly && Boolean(actor),
                    local_only: localOnly,
                    home_device_id: actor?.homeDeviceId ?? null,
                  },
                };
              }

              const op = params.operation;
              if (op.expected_version !== profile.currentVersion) {
                return {
                  ok: false as const,
                  errorCode: 'PRECONDITION_FAILED',
                  message: `Teammate profile version changed (current ${profile.currentVersion}); call action="get" first.`,
                };
              }
              if (op.wallpaper !== undefined) {
                return {
                  ok: false as const,
                  errorCode: 'UNSUPPORTED_CAPABILITY',
                  message: 'Headless Host does not support desktop wallpaper settings.',
                };
              }
              if (op.model_chain !== undefined && op.model_chain !== null) {
                return {
                  ok: false as const,
                  errorCode: 'UNSUPPORTED_CAPABILITY',
                  message: 'Setting model_chain overrides via manage_teammate_profile is unavailable on headless Host.',
                };
              }
              const capabilitiesPatch: Record<string, unknown> = {};
              let hasModelSelection = false;
              if (op.model_chain === null) {
                capabilitiesPatch.modelChainOverride = null;
                capabilitiesPatch.modelOverride = null;
                hasModelSelection = true;
              }
              if (op.memory_enabled !== undefined) capabilitiesPatch.memory = op.memory_enabled;
              if (op.input_handoff !== undefined) capabilitiesPatch.inputHandoff = op.input_handoff;

              const touchesName = op.name !== undefined;
              const touchesAvatar = op.avatar !== undefined;
              const nameOnly = touchesName && !touchesAvatar;
              const updated = await teammateProfilePorts.updateProfile(
                {
                  id: profile.id,
                  ...(hasModelSelection ? { acceptSavedModelSelectionVersion: op.expected_version } : {}),
                  ...(op.name !== undefined ? { name: op.name } : {}),
                  ...(op.description !== undefined ? { description: op.description } : {}),
                  ...(op.identity_source !== undefined ? { identitySource: op.identity_source } : {}),
                  ...(op.user_context_source !== undefined ? { userContextSource: op.user_context_source } : {}),
                  ...(op.avatar !== undefined ? { avatar: op.avatar } : {}),
                  ...(op.avatar_color !== undefined ? { avatarColor: op.avatar_color } : {}),
                  ...(op.expected_avatar !== undefined ? { expectedAvatar: op.expected_avatar } : {}),
                  ...(Object.keys(capabilitiesPatch).length > 0 ? { capabilities: capabilitiesPatch } : {}),
                },
                op.expected_version,
                assertSync,
                { skipImmediateCloudSync: true },
              );
              await assertCurrent();
              const cloudSync = (touchesName || touchesAvatar) && teammateProfilePorts.syncCloudProfile
                ? await teammateProfilePorts
                    .syncCloudProfile(profile.id, { preserveCloudAvatar: nameOnly })
                    .catch(() => ({ synced: false as const, reason: 'failed' as const }))
                : undefined;
              return {
                ok: true as const,
                action: 'updated',
                teammate_id: profile.id,
                version: updated.currentVersion,
                effective: 'next-turn',
                ...(cloudSync ? { cloud_sync: cloudSync } : {}),
              };
            });
          } catch (error) {
            const ipc = extractIpcError(error);
            if (ipc) {
              return { ok: false as const, errorCode: ipc.code, message: ipc.message.replace(/^\[[A-Z0-9_]+\]\s*/, '') };
            }
            const message = error instanceof Error ? error.message : '';
            if (/TASK_ACTION_AUTHORIZATION/.test(message)) {
              return { ok: false as const, errorCode: 'TASK_ACTION_AUTHORIZATION_REQUIRED', message: 'Action authorization expired; retry.' };
            }
            if (/PERMISSION_DENIED|Account data is unavailable/.test(message)) {
              return { ok: false as const, errorCode: 'PERMISSION_DENIED', message: 'Current task is not authorized to access teammate data.' };
            }
            if (/OWNER_SCOPE_CHANGED|Account changed/.test(message)) {
              return { ok: false as const, errorCode: 'HOST_NOT_READY', message: 'Host account changed; retry.' };
            }
            return { ok: false as const, errorCode: 'MANAGE_PROFILE_FAILED', message: message || 'Failed to manage teammate profile.' };
          }
        },
      }
    : undefined;
  const providers = createLiziMcpProviders({
    feishuInteractiveCardEnabled: () => current() && options.hasFeishuConnection?.() === true,
    feishuInteractiveCard: (input, session) => {
      if (!current() || options.profileHold?.() || !session.sessionId || !session.sessionInstanceId ||
          options.getSession(session.sessionId)?.instanceId !== session.sessionInstanceId) throw new Error('CARD_SCOPE_UNAVAILABLE');
      return runFeishuCard(input, session);
    },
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
      ...(schedulerRemote ? { remote: schedulerRemote } : {}),
      describeUnsupportedReason: reason => scheduleRefusalLabel(reason, options.t),
      authorizeCall,
      withAccountDataAccess,
      getSessionProject: readCurrentSessionProject,
    } } : {}),
    ...(options.orca ? { orca: { ...options.orca, authorizeCall } } : {}),
    xdtHelper: { authorizeCall, withInputAttempt: options.withInputAttempt, ...projectTools, ...options.learn,
      ...(options.taskModels ? { listAvailableModels: params => withAccountDataAccess(params.callerSessionId,
        () => options.taskModels!(params)) } : {}),
      ...(options.hibernateTaskWorktree ? { hibernateTaskWorktree: options.hibernateTaskWorktree } : {}),
      ...(teammateManagement ? { teammateManagement } : {}),
      ...(sendToSessionCallback
        ? {
            sendToSession: sendToSessionCallback,
            sendToSessionCreateDeduplicator,
            sendToSessionCreateBreaker,
            ...(options.deviceId ? { isLocalTaskDevice: (device: string) => device === options.deviceId?.() } : {}),
          }
        : {}),
      ...(remoteSessionHandoff
        ? {
            sendToRemoteSession: async ({ deviceId, sessionId, message, delivery, dispatcherSessionId, silent }) => {
              if (dispatcherSessionId && isSessionBlocked(dispatcherSessionId)) {
                return {
                  ok: false as const,
                  errorCode: 'PERMISSION_DENIED' as const,
                  message: 'Cross-device task dispatch requires an account-scoped task.',
                };
              }
              const groupCardTarget = captureGroupCardTarget(dispatcherSessionId);
              const first = await remoteSessionHandoff(
                { deviceId, sessionId },
                {
                  message,
                  ...(delivery === 'steer' ? { delivery: 'steer' as const } : {}),
                  sender: () => remoteHandoffSender(dispatcherSessionId),
                  ...(silent === true ? { silent: true } : {}),
                },
              );
              const result = !first.ok && first.errorCode === 'TASK_MOVED' && first.movedTo
                ? await deliverToMovedTask(first.movedTo, { message, delivery, dispatcherSessionId, silent })
                : first;
              const movedReceipt = (moved: TaskMovedTo) => ({
                targetSessionId: moved.deviceId === options.deviceId?.() ? moved.sessionId : `${moved.deviceId}::${moved.sessionId}`,
                ...(moved.deviceName ? { deviceName: moved.deviceName } : {}),
              });
              const rawMoved = 'movedTo' in result ? result.movedTo : undefined;
              const movedTo = rawMoved && 'deviceId' in rawMoved ? rawMoved : undefined;
              const { movedTo: _discardMoved, ...settled } = 'movedTo' in result ? result : { ...result, movedTo: undefined };
              const outcome = withReplyAccessPrompt(settled, dispatcherSessionId, movedTo?.deviceId ?? deviceId);
              const moved = movedTo ? { movedTo: movedReceipt(movedTo) } : {};
              if (!outcome.ok) {
                return { ...outcome, ...moved };
              }
              if (outcome.wakeKind === 'created' || outcome.wakeKind === 'provisioning') {
                return {
                  ok: false as const,
                  errorCode: 'DELIVERY_UNKNOWN' as const,
                  message: 'Unexpected creation receipt for an existing task.',
                  ...moved,
                };
              }
              const finalTarget = movedTo ?? { deviceId, sessionId };
              if (groupCardTarget && finalTarget.deviceId !== options.deviceId?.()) {
                await reportRemoteGroupTaskResumed(
                  dispatcherSessionId,
                  groupCardTarget,
                  finalTarget,
                  outcome.targetTitle || normalizeAutoTitle(message),
                  silent,
                );
              }
              return { ...outcome, wakeKind: outcome.wakeKind, ...moved };
            },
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
      ...(options.sessionControl ? { sessionControl: options.sessionControl,
        sessionQueue: {
          listSessionQueue: (id: string) => options.sessionControl!.listSessionQueue(id),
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
        listDevices: createDesktopHostDevicesReader({
          withAccountDataAccess,
          isSharedSessionBlocked: isSessionBlocked,
          canUseDeviceLink: () => Boolean(current() && crossDevice?.canUseDeviceLink()),
          isBoundaryPending: () => !current() || crossDevice?.isBoundaryPending?.() === true,
          ...(crossDevice
            ? {
                listDeviceDirectory: () => crossDevice.listDeviceDirectory(),
                captureRemoteAccess: () => crossDevice.captureAccess(),
              }
            : {}),
        }),
      }),
      ...(options.hostDiagnostics ? { hostDiagnostics: options.hostDiagnostics } : {}),
      botDmThreads: options.botDmThreads && {
        ...options.botDmThreads,
        sessionUrl: (id: string) => buildSessionDeepLink(id, { deviceId: options.deviceId?.() }),
      },
      ...(options.companionSelfProfile
        ? {
            botCapabilities: createHostCompanionSelfProfileService({
              ...options.companionSelfProfile,
              current,
              selfDeviceId: () => options.deviceId?.() ?? null,
              profileHold: options.profileHold,
              isCallerBlocked: isSessionBlocked,
              readTurnInput: sessionId => options.taskActions?.input(sessionId) ?? null,
              confirmUpdate: (sessionId, args) =>
                confirmTaskAction(sessionId, 'update_teammate_profile', args, { server: 'cindy_helper' }),
            }),
          }
        : {}),
      productHelpDocs: HELP_KNOWLEDGE,
      resolveSurface: async ({ sessionId }) => {
        const db = current() ? tryGetDbClient() : null;
        return db ? resolveHelperSurface(db, sessionId) : 'restricted';
      },
      history: {
        ...createHistoryToolCallbacks({
          authorizeCall,
          invokeRemote: async (deviceId, channel, args) => {
            assertActiveCrossDeviceAllowed();
            const invoke = remoteToolInvoke ?? options.invokeRemote;
            if (!invoke) {
              throw new DeviceLinkError('NOT_CONNECTED', 'Device Link is unavailable');
            }
            const result = await invoke(deviceId, channel, args, {
              preSend: () => {
                assertActiveCrossDeviceAllowed();
              },
            });
            assertActiveCrossDeviceAllowed();
            return result;
          },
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
        }),
        listTeammates: (args, callerSessionId) => withAccountDataAccess(callerSessionId, async assertCurrent => {
          const page = await readTeammateDirectory(args);
          await assertCurrent();
          return { ok: true as const, page };
        }),
        ...(historyRemote ? { remote: historyRemote } : {}),
      },
      ...(options.files ? { files: createFileToolExecutor(options.files, getPluginHostToolCaller) } : {}),
      ...(options.storage ? { storage: createStorageToolExecutor(options.storage, getPluginHostToolCaller) } : {}),
      terminal: createTerminalToolExecutor({ service: terminal, owner: options.owner,
        pending: () => !current(), pluginCall: getPluginHostToolCaller, getGhost: options.getGhost,
        getSession: options.getSession, pluginDirectory: id => ownerScopedPath(options.profileDir, options.ownerId, 'ghost-fs', id) }),
    },
  });

  services.replace(providers);
  return {
    providers, terminal, services,
    catalogServicesForCapabilities: () => services.projectForCapabilities(supportsPluginServer),
    hasScheduler: Boolean(options.scheduler),
    hasModelRegistry: () => (getActiveCatalog().modelRegistry ?? null) !== null,
    async readsAccountHistory(sessionId: string | undefined): Promise<boolean> {
      if (!sessionId && getPluginHostToolCaller()) return true;
      return (await authorizeCall({ sessionId, server: 'cindy_helper', tool: 'history', args: {} })).ok;
    },
    request(id: string, payload: unknown, pageCurrent: () => boolean) {
      return handlePluginHostToolRequest(id, payload, () => current() && pageCurrent(), withPluginSchedulerApproval(id, {
        owner: options.owner, getGhost: options.getHostToolGhost ?? options.getGhost,
        modelRegistry: () => getActiveCatalog().modelRegistry ?? null,
        createRuntime: (server, caller) => supportsPluginServer(server) ? createProviderHostToolRuntime(providers, server, caller) : null,
        unavailableRuntimeError: { errorCode: 'UNSUPPORTED_CAPABILITY',
          message: payload && typeof payload === 'object' && 'server' in payload && payload.server === 'cindy_computer'
            ? 'Computer control is not connected to this Node plugin runtime.'
            : 'This execution environment does not support the requested Host service.' },
      }));
    },
    stopPlugin(id: string) { options.confirmations.cancelPlugin(id); terminal.disposePlugin(id); },
    close() {
      closed = true;
      if (installedLeaseTransport && activeLeaseTransport === installedLeaseTransport) {
        activeLeaseTransport = null;
        setTaskActionLeaseTransport(null);
      }
      sendToSessionCreateDeduplicator.clear();
      sendToSessionCreateBreaker.clear();
      services.replace([]);
      terminal.disposeScoped();
    },
  };
}
