import { channelQuestionAnswerOrigin } from '../maker-ipc/telegramQuestionReply.js';
import { beginOfficialCardTurn, observeOfficialFeishuReply } from './taskCards.js';
/**
 * hook-control/session-runner.ts
 * ---------------------------------------------------------------------------
 * HookSessionRunner 的生产实现 —— 包 maker 跑 headless turn。实现模式与
 * scheduler-host/runner.ts 的 fire 路径同源(那是 headless 跑 session 的
 * 已验证先例), 取其最小子集:
 *
 *   createSession(复用按 meta 取 resumeSessionId/workDir/model) ->
 *   wireSessionToIpc(renderer 可见, 消息落库链路不缺) ->
 *   observeHookTurn 监听(text 累积 + done 收口, 含后台 subagent 在途时的
 *   延迟定格与静默兜底; 实现抽在 turnObserver.ts, 与 watchContinuation 共用)
 *   -> session.send(onAccepted 落 user 消息)。
 *
 * 进度快照(turn.progress): text/tool_use 事件驱动 turnActivity(与 IM 流式卡
 * 同一套过程区纯逻辑), 节流合成 markdown 快照经 req.onProgress 回调发射;
 * server 侧以占位消息 + chat.update 呈现"正在干什么"。
 *
 * permissionMode: 新建会话按「当前 IM provider 的目录偏好(显式且该 agent 支持) >
 * bypassPermissions」合成(见 defaults.ts); 复用/接管以 session meta 为权威。
 * 非 bypass 会话的权限请求经 interactions.ts 出渠道交互卡(允许一次/本会话
 * 总是允许/拒绝), 超时安全默认拒绝 —— scheduler 仍固定 bypass(它没有
 * 交互回流通道), hook 因具备 interaction.request 往返而例外。
 * origin 用 kind:'scheduler' + scheduleName
 * 标注 hook 来源: SendOrigin.kind 是 maker-core 闭合联合('user'|'scheduler'|
 * 'goal'), 新增 'hook' kind 属 maker-core 改动(规则 10 需评估实测), v1 刻意
 * 不动 —— hook 任务本质就是无人值守自动 turn, IM 转播/UI 按自动任务显示语义
 * 正确。后续要精确区分时再与 maker-core 一起演进。
 */

import { formatTaskTopicTitle } from '@cindy/maker-shared/session-title';
import { refineCreatedTaskTitle } from '../maker-ipc/createdTaskTitles.js';
import { beginChannelToolScope, type HookTurnScope } from '../im/shared/channelToolScope.js';
import { isImAccountScopeClosedError } from '../im/accountBoundary.js';
import { restoreAutoReviewUserIntent } from '../maker-ipc/autoReviewUserIntent.js';
import { getSessionRuntimeStartOverride } from '../maker-ipc/sessionRuntimeControl.js';

import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { TASK_IMAGE_MAX_BYTES } from '../cindy-media/taskImageDeliveryCore.js';
import { readImRuntimePorts, type ImRuntimePorts } from '../im/shared/runtimePorts.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { getSessionRowSnapshot, getSessionRowSnapshotStrict } from '../localDb/sessionDispatchSnapshot.js';
import { listMessagesForAgentHandoff } from '../localDb/agentHandoffHistory.js';
import { isUnsafeLocalTaskImagePath, localTaskImagePath, rewriteTaskImageReferences } from '../cindy-media/taskImageMarkdown';
import { stripInternalWebCitations } from '@cindy/maker-shared/internal-citation';
import { MAIN_OWNED_SEND_CONTEXT, UPSTREAM_OVERLOAD_REASON } from '@cindy/maker-core';
import { dbToMakerEngineKind } from '../../shared/agentKindConversion.js';

import type {
  AgentKind,
  Effort,
  EngineKind,
  InteractionRequest,
  PermissionMode,
  TurnPermissionOrigin,
  UserContentBlock,
  UserMessage,
} from '@cindy/maker-core';
import {
  effectiveSourceIdForModel,
  providerOffersModel,
  type ProviderView,
  visibleModelUnion,
} from '@cindy/model-providers';

import { getModelGroupStartBridge } from '../model-groups/startBridge.js';
import { setSessionEffort, setSessionFastMode } from '../maker-host/session-effort-store.js';
import { resolveLenientRoute } from '../maker-host/model-route-guard.js';
import { CONTINUE_AFTER_ERROR_PROMPT } from '../../shared/interruptedTurn.js';
import { clearPendingTurnChangeSets } from '../turn-change-set/store.js';
import {
  beginInteractionRoute,
  type InteractionHandler,
  type InteractionRouteLease,
  type TurnOrigin as RoutedTurnOrigin,
} from '../maker-ipc/interactionRouter.js';
import {
  buildHandoffText,
  prependHandoffToUserMessage,
  prependNoteToWireUserMessage,
} from '../maker-ipc/agentHandoff.js';
import { summarizeOpenPlan, buildPlanReconcileNote } from '../maker-ipc/planReconcile.js';
import { peekGoalInactiveNote } from '../goal-host/inactiveNote.js';
import { toDesktopSessionDispatchOutcome } from '../maker-host/send-outcome.js';
import {
  hydrateSessionProvider,
  setSessionProvider,
} from '../maker-host/session-provider-store.js';

import { isImDefaultPermissionMode } from '../../shared/imDefaultSettings.js';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isPluginEnginePermissionModeId,
  pluginEngineKeyFromProviderId,
} from '../../shared/pluginEngines.js';
import { resolveImAutomaticDefaults } from '../im/defaultSessionSettings.js';
import { getWorkspaceProviderRoute } from './workspaceProviderSourceStore.js';
import {
  SHARED_PREFS_CHANNEL,
  getWorkspacePref,
  isSharedPrefsAdopted,
  isWorkspacePrefsMigrated,
  resolveWorkspacePrefOverrides,
  type HookPrefsChannel,
} from './workspacePrefsStore.js';
import { observeHookTurn, type HookTurnObserver } from './turnObserver.js';
import { bindRuntimeRecoveryNotice } from '../im/shared/runtimeRecoveryNotice.js';

import { bindInputHandoffChannelNotice } from '../im/shared/inputHandoffChannelNotice.js';
import { beginGroupHistoryAccess } from '../im/shared/groupHistoryAccess.js';
import {
  captureChannelAccount,
  openChannelSession,
  type ChannelSessionRoute,
} from '../im/shared/openChannelSession.js';
import { describeInteractionSource } from '../im/shared/interactionSource';
import { hookAutoReviewReferences } from '../im/shared/autoReviewReferences.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import {
  isQuotaExhaustionFailure,
  isRemoteAgentFailure,
  remoteAgentFailureLogReason,
  subscriptionAccountErrorNotice,
  terminalErrorText,
  type QuotaFailureNoticeOptions,
} from '../im/shared/turnRetryNotice.js';
import { createTurnPresenter } from '../im/shared/turnPresenter.js';
import { setActivityNotice } from '../im/shared/turnActivity.js';
import {
  decideChannelFallbackRecovery,
  formatChannelRecoveryNotice,
  formatChannelSourceSwitchNotice,
  isChannelFallbackCandidateError,
  isChannelOverloadError,
  isPreDispatchAccountSwitchError,
  isPreDispatchFallbackCandidateError,
} from '../im/shared/overloadAutoRetry.js';
import type { ModelGroupSwitchCause } from '../maker-ipc/botCandidateRecovery.js';
import { resolveSessionErrorContext } from '../im/shared/sessionProviderLabel.js';
import { unlinkLocalFileLinks } from '../im/shared/localFileLinks.js';
import {
  EXTERNAL_IM_RENDER_CAPABILITIES,
  hasOutboundRichAnswer,
  projectRichAnswerForCapabilities,
  type ClientRenderCapabilities,
} from '../im/shared/outboundRichAnswer.js';
import { fingerprintImDefaultSettings } from '../im/shared/channelDefaultRoute.js';
import { createDefaultRouteFollower } from '../im/shared/channelDefaultRouteSync.js';
import { isHookDefaultRouteRow, writeHookDefaultRouteRecord } from './defaultRouteFollow.js';
import { groupLaneOf } from './groupWindow';

import {
  HOOK_ROUTE_UNAVAILABLE_PREFIX,
  type HookContinuationWatchRequest,
  type HookRunOutcome,
  type HookRunRequest,
  type HookSessionRunner,
} from './dispatcher.js';
import { resolveHookSessionConfig, type ResolvedHookSessionConfig } from './defaults.js';
import { resolvedImDefaultFingerprint, usesAutomaticImModel } from '../../shared/imAutomaticModel.js';
import { decodeAttachments, sanitizeAttachmentName } from './attachments.js';
import {
  HOOK_INTERACTION_TIMEOUT_MS,
  cancelHookInteraction,
  composeInteractionCard,
  registerHookInteraction,
} from './interactions.js';
import { collectOutboundAttachments, buildHookPromptNote, hasOutboundRefs, resolveRelativeImageRefs } from './outbound.js';
import { compressInlineImage } from '../mcp-integrations/inlineImageCompressor.js';
import { imText } from '../im/shared/imText.js';
import { taskMoveImNotice } from '../im/shared/taskMoveNotice.js';
import { modernLocaleOf, type SupportedLocale } from '../../shared/locale.js';

export interface HookSessionRunnerPorts {
  attachmentRoot(): string;
  prepareBotSessionForImSend?(sessionId: string, signal?: AbortSignal): Promise<string | null>;
  prepareNewSession?(options: Parameters<ImRuntimePorts['createSession']>[0]): Promise<void>;
  createDraft: typeof import('../maker-host/session-storage.js').desktopSessionStorage.create;
  createMessage: typeof import('../localDb/ipc/messages.js').createMessage;
  emitSessionCreated(sessionId: string): void;
  touchUserSendInDb: typeof import('../localDb/ipc/sessions.js').touchUserSendInDb;
  setSessionProviderIdInDb: typeof import('../localDb/ipc/sessions.js').setSessionProviderIdInDb;
  setSessionSourceInDb: typeof import('../localDb/ipc/sessions.js').setSessionSourceInDb;
  setSessionImChannelInDb?: typeof import('../localDb/ipc/sessions.js').setSessionImChannelInDb;
  setWorktreePathInDb: typeof import('../localDb/ipc/sessions.js').setWorktreePathInDb;
  getWorktree: typeof import('../worktree/worktreeStoreCore.js').get;
  removeWorktree: typeof import('../worktree/WorktreeManager.js').removeWorktreeForSession;
  beginHeadlessGhostSetupTurn: typeof import('../mcp-integrations/ghostSetupInteractionSurface.js').beginHeadlessGhostSetupTurn;
  readImRemoteAutomaticDefaults: typeof import('../im/remoteProviderRoute.js').readImRemoteAutomaticDefaults;
  readImRemotePermissionModes: typeof import('../im/remoteProviderRoute.js').readImRemotePermissionModes;
  readImRemoteProviderRoute: typeof import('../im/remoteProviderRoute.js').readImRemoteProviderRoute;
  resolveCindyMediaUrl: ReturnType<typeof import('../cindy-media/blobStore.js').createBlobStore>['resolveSafe'];
  ingestMedia: ReturnType<typeof import('../cindy-media/ingestCore.js').createMediaIngest>['ingestMedia'];
  isCindyMediaMime(mimeType: string): boolean;
  materializeTaskImageTextResult: ReturnType<typeof import('../cindy-media/taskImageDeliveryCore.js').createTaskImageDelivery>['materializeTaskImageTextResult'];
  locale(): SupportedLocale;
  assertCurrent?(): void;
  translate: ImRuntimePorts['translate'];
}

type HookRoutePorts = Pick<HookSessionRunnerPorts, 'readImRemoteAutomaticDefaults' | 'readImRemotePermissionModes' | 'readImRemoteProviderRoute'>;

type HookSession = NonNullable<ReturnType<ReturnType<ImRuntimePorts['maker']>['getSession']>>;

/** A Host turn reservation is provisional until maker-core accepts dispatch. */
async function sendHookTurn(
  session: HookSession,
  message: UserMessage,
  connectionId: string,
  options: NonNullable<Parameters<HookSession['send']>[1]>,
) {
  const prepare = readImRuntimePorts().prepareDirectTurn;
  const provisional: { abandon?: () => Promise<void> } = {};
  const sendOptions: typeof options = prepare ? {
    ...options,
    async beforeProviderStart(...args) {
      await options.beforeProviderStart?.(...args);
      const abandon = await prepare(session.id);
      if (abandon) provisional.abandon = abandon;
    },
  } : options;
  let dispatched = false;
  try {
    const result = await session.send(message, sendOptions);
    const outcome = toDesktopSessionDispatchOutcome(result, {
      source: 'hook-dispatcher',
      context: `hook:${connectionId}`,
    });
    dispatched = outcome.dispatched;
    if (!outcome.dispatched) {
      const rejected = !result.accepted ? result : null;
      return {
        ...outcome,
        ...(typeof rejected?.diagnostic === 'string' ? { diagnostic: rejected.diagnostic } : {}),
        ...(rejected?.upstreamStatus !== undefined ? { upstreamStatus: rejected.upstreamStatus } : {}),
      };
    }
    return outcome;
  } finally {
    // A throw means maker-core did not accept dispatch. The reservation
    // cleanup compares the exact session and generation before clearing it.
    if (!dispatched) await provisional.abandon?.();
  }
}

type MainOwnedImChannel = Extract<TurnPermissionOrigin, { kind: 'im' }>['channel'];

function ownerAuthenticatedHookSource(value: string | undefined): HookTurnScope['hookSource'] | null {
  switch (value) {
    case 'telegram':
    case 'feishu':
    case 'slack':
    case 'discord':
      return value;
    default:
      return null;
  }
}

function mainOwnedChannelOrigin(value: string | undefined): TurnPermissionOrigin | null {
  switch (value) {
    case 'telegram':
    case 'feishu':
    case 'discord':
      // `source.im=telegram|feishu|discord` identifies the official server-backed
      // hook here, not the authenticated personal-bot adapter that shares the same
      // channel id. Keep managed package mutations on the Desktop confirmation
      // path: a personal-bot `im` origin would let an official relay turn skip it.
      return { kind: 'hook', source: value };
    case 'slack':
    case 'wechat':
    case 'dingtalk':
    case 'wecom':
      return { kind: 'im', channel: value as MainOwnedImChannel };
    default:
      return value ? { kind: 'hook', source: value } : null;
  }
}

/** 路由不可用时附在错误后的恢复指引(渠道回帖与 request ledger 都看得到; 抛错时按界面语言现取)。 */
function routeReselectHint(): string {
  return imText('imBot.text.hook.run.routeReselectHint');
}

type HookDispatchOverrides = {
  agentKind: string | null;
  model: string | null;
  effort: string | null;
  permissionMode: string | null;
};
type HookWorkspaceCtx = { alias: string | undefined; teamId: string | null };

/** 官方 Discord 任务在 sessions.source / vendorOptions.source 里的值(与个人 Discord bot 的 'discord' 区分)。 */
const DISCORD_HOOK_SESSION_SOURCE = 'discord-hook';

/** 官方 hook 新任务落库的 sessions.source; 官方 Slack 与未知渠道不写(保持 desktop)。 */
function hookSessionSource(sourceIm: string | undefined): 'telegram' | 'x' | 'feishu' | 'discord-hook' | null {
  switch (sourceIm) {
    case 'telegram':
    case 'x':
    case 'feishu':
      return sourceIm;
    // 个人 Discord bot 的会话是 'discord': 启动时会被强制归入「对话」分组并改写成托管目录,
    // 个人渠道的默认路由跟随也按它认行。官方任务必须用自己的值, 才不会被个人 bot 的逻辑接管。
    case 'discord':
      return DISCORD_HOOK_SESSION_SOURCE;
    default:
      return null;
  }
}

/**
 * 新任务路由取值链的全部输入(同步读本机文件, 不碰供应商目录): 目录偏好合并后的
 * 显式值、目录来源偏好、IM 默认设置。resolveNewSessionConfig 与「跟随默认」的指纹
 * 共用这一份, 免得两边对「默认由什么决定」各说各话。
 */
function hookDefaultInputs(
  overrides: HookDispatchOverrides,
  sourceIm: string | null | undefined,
  workspaceCtx: HookWorkspaceCtx | undefined,
  sharedProject = false,
) {
  const prefsChannel: HookPrefsChannel | null =
    sourceIm === 'telegram' || sourceIm === 'x' || sourceIm === 'slack' || sourceIm === 'feishu'
      ? sourceIm
      : null;
  const workspaceAlias = workspaceCtx?.alias;
  // 官方 Discord 上线时共用配置已经是正本: 它没有按渠道的旧偏好要并入, 也没有 /model 卡,
  // 服务端便签(dispatch options)不再作数 —— 生来就按「已并入、已迁移」只读共用那一份,
  // 不读个人 Discord bot 的 'discord' 默认值。
  const sharedOnly = sourceIm === 'discord';
  // 所有官方机器人共用一套项目配置(sharedProjectPrefs.ts): 这个渠道原有的按渠道偏好并入
  // 之后, 一律读共用的那一份; 并入之前(升级后还没连上过服务端)沿用它自己的那份。
  const shared =
    sharedProject || sharedOnly || (prefsChannel !== null && isSharedPrefsAdopted(prefsChannel));
  const readsPrefs = prefsChannel !== null || sharedOnly;
  const localPref =
    readsPrefs && workspaceAlias
      ? shared || prefsChannel === null
        ? getWorkspacePref(SHARED_PREFS_CHANNEL, null, workspaceAlias)
        : getWorkspacePref(prefsChannel, workspaceCtx.teamId, workspaceAlias)
      : null;
  const mergedOverrides = resolveWorkspacePrefOverrides(
    localPref,
    overrides,
    sharedOnly ||
      (prefsChannel !== null && workspaceAlias !== undefined && isWorkspacePrefsMigrated(prefsChannel)),
  );
  // 项目级来源偏好(纯本地, 用户在设置页该项目那一行显式选的来源)优先于草稿默认来源。
  const workdirRoute =
    readsPrefs && workspaceAlias
      ? shared || prefsChannel === null
        ? getWorkspaceProviderRoute(SHARED_PREFS_CHANNEL, null, workspaceAlias)
        : getWorkspaceProviderRoute(prefsChannel, workspaceCtx.teamId, workspaceAlias)
      : null;
  const workdirProviderId = workdirRoute?.providerId ?? null;
  // 官方机器人与个人 Bot 是两个独立入口。个人 Bot 各用自己渠道的那份(如 channel='telegram');
  // 官方机器人(含 Slack)统一读 global —— 没单独配置过的项目在哪个官方机器人里都按同一份
  // 默认跑, 也避免任一个人 Bot 的设置卡静默改写官方入口的新任务路由。
  const imDefaults = readImRuntimePorts().readDefaults();
  return { channel: prefsChannel, mergedOverrides, workdirProviderId, workdirRoute, imDefaults };
}

/**
 * 官方 hook 任务的「默认设置指纹」: 取值链输入任一变化(目录偏好、目录来源、IM 默认)
 * 才需要重新解析。权限档不在内 —— 它不跟随(与个人渠道同口径)。
 */
function hookDefaultsFingerprint(inputs: ReturnType<typeof hookDefaultInputs>): string {
  const { channel, mergedOverrides, workdirProviderId, workdirRoute, imDefaults } = inputs;
  return JSON.stringify(['hook', channel, mergedOverrides.agentKind, mergedOverrides.model,
    mergedOverrides.effort, workdirProviderId, fingerprintImDefaultSettings(imDefaults),
    ...(workdirRoute?.agentDeviceId ? [workdirRoute.agentDeviceId] : []),
    ...(workdirRoute?.modelGroup ? [workdirRoute.modelGroup] : [])]);
}

/** Plugin IM entrances use the same canonical project settings and resolver as official bots. */
export function sharedImProjectFingerprint(alias: string): string {
  return JSON.stringify(hookDefaultInputs({ agentKind: null, model: null, effort: null, permissionMode: null },
    'slack', { alias, teamId: null }, true));
}

/**
 * 共享项目设置的「默认设置指纹」, 与 resolveSharedImProjectConfig 返回的 fingerprint 同一口径
 * (固定模型时相等): 个人飞书 bot 绑定了项目的群任务跟随这一行时, 每条消息只比这个, 不必每次解析。
 */
export function sharedImProjectDefaultsFingerprint(alias: string): string {
  return hookDefaultsFingerprint(hookDefaultInputs({ agentKind: null, model: null, effort: null, permissionMode: null },
    'slack', { alias, teamId: null }, true));
}

/** `providerSnapshot`: 一次解析多个项目时共用同一份供应商目录(缺省现取)。 */
export function resolveSharedImProjectConfig(
  ports: HookRoutePorts,
  alias: string,
  log: { warn(msg: string): void },
  providerSnapshot?: ProviderView[],
  options?: { dryRun?: boolean },
) {
  return resolveNewSessionConfig(ports, { agentKind: null, model: null, effort: null, permissionMode: null },
    log, 'slack', { alias, teamId: null }, providerSnapshot, true, options);
}

/**
 * 新会话 agent/model/effort/permissionMode/providerId 合成: IM provider 按目录偏好
 * (dispatch options)优先, 缺省落桌面端 IM 新会话默认值(草稿, 建 session 那
 * 一刻实时读; 权限无草稿概念, 缺省 bypassPermissions; 来源无 override 通道,
 * 草稿默认仅作优先值, 最终收敛到已连接来源)—— 与桌面端/IM 新开会话同一
 * 数据源, 取代旧版的硬编码兜底模型。
 */
async function resolveNewSessionConfig(
  ports: HookRoutePorts,
  overrides: HookDispatchOverrides,
  log: { warn(msg: string): void },
  sourceIm?: string | null,
  workspaceCtx?: HookWorkspaceCtx,
  providerSnapshot?: ProviderView[],
  sharedProject = false,
  options?: { dryRun?: boolean },
): Promise<ResolvedHookSessionConfig & { fingerprint: string; modelGroup?: string; modelGroupStart?: string }> {
  const inputs = hookDefaultInputs(overrides, sourceIm, workspaceCtx, sharedProject);
  const fingerprint = hookDefaultsFingerprint(inputs);
  let providers: ProviderView[] | null = null;
  try {
    providers = providerSnapshot ?? await readImRuntimePorts().listProviders(true);
  } catch (err) {
    log.warn(
      `hook provider catalog unavailable; falling back to maker capabilities: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const { channel, mergedOverrides, workdirProviderId, workdirRoute, imDefaults } = inputs;
  const activeModelGroupId = workdirRoute?.modelGroup ?? (mergedOverrides.model === null && mergedOverrides.agentKind !== 'acp' ? imDefaults.modelGroup ?? undefined : undefined);
  const groupBridge = activeModelGroupId ? getModelGroupStartBridge() : null;
  if (activeModelGroupId && groupBridge) {
    let route: {
      agentKind: 'cc' | 'codex' | 'pi' | 'acp';
      model: string;
      effort?: string;
      providerId: string;
      agentDeviceId?: string | null;
    } | null = null;
    let preparedToken: string | undefined;
    try {
      const keptModelName = mergedOverrides.model ?? imDefaults.agents[imDefaults.agentKind]?.model ?? '';
      const resolvedGroup = options?.dryRun
        ? await groupBridge.resolve({
            selection: { type: 'route', id: activeModelGroupId },
            dryRun: true,
          })
        : null;
      const prepared = !options?.dryRun
        ? await groupBridge.prepare(activeModelGroupId, { keptModelName })
        : null;
      route = prepared?.route ?? (resolvedGroup?.outcome === 'routed' ? resolvedGroup.route : null);
      preparedToken = prepared?.token;
    } catch (err) {
      log.warn(`hook model group unavailable; falling back to concrete route: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (route) {
      if (route.agentKind === 'acp') {
        const requestedPermissionMode = mergedOverrides.permissionMode;
        const permissionMode: PermissionMode =
          requestedPermissionMode === null
            ? 'bypassPermissions'
            : isPluginEnginePermissionModeId(requestedPermissionMode)
              ? requestedPermissionMode
              : 'ask';
        return {
          agentKind: 'acp',
          model: route.model,
          effort: (route.effort ?? mergedOverrides.effort ?? undefined) as ResolvedHookSessionConfig['effort'],
          providerId: route.providerId,
          ...(route.agentDeviceId ? { agentDeviceId: route.agentDeviceId } : {}),
          permissionMode,
          fingerprint,
          modelGroup: activeModelGroupId,
          ...(preparedToken ? { modelGroupStart: preparedToken } : {}),
        };
      }
      const agentKind: 'claude-code' | 'codex' | 'pi' = route.agentKind === 'cc' ? 'claude-code' : route.agentKind;
      const requestedPermissionMode = mergedOverrides.permissionMode;
      let permissionMode: PermissionMode = 'bypassPermissions';
      if (route.agentDeviceId) {
        const permissionModes = requestedPermissionMode !== null
          ? await ports.readImRemotePermissionModes(route.agentDeviceId, agentKind)
          : [];
        // 与具体远端路由一致：不把远端首项当作最严档，显式权限不被支持时直接拒绝，避免静默放宽或降级。
        if (requestedPermissionMode !== null && (
          !isImDefaultPermissionMode(requestedPermissionMode) ||
          !permissionModes.includes(requestedPermissionMode)
        )) {
          throw new Error('Selected permission mode is unavailable for the remote agent' + routeReselectHint());
        }
        if (requestedPermissionMode !== null) {
          permissionMode = requestedPermissionMode as PermissionMode;
        }
      } else if (requestedPermissionMode !== null) {
        const supported = readImRuntimePorts().maker().getCapabilities(agentKind).permissionModes.map((pm) => pm.id);
        if (isImDefaultPermissionMode(requestedPermissionMode) && supported.includes(requestedPermissionMode)) {
          permissionMode = requestedPermissionMode as PermissionMode;
        } else if (supported.length > 0) {
          permissionMode = supported[0] as PermissionMode;
          log.warn(
            `hook override permissionMode '${requestedPermissionMode}' not supported by ${agentKind}, falling back to strictest supported '${permissionMode}'`,
          );
        } else {
          log.warn(
            `hook override permissionMode '${requestedPermissionMode}' rejected: ${agentKind} declares no permission modes; using legacy default 'bypassPermissions'`,
          );
        }
      }
      return {
        agentKind,
        model: route.model,
        effort: (route.effort ?? mergedOverrides.effort ?? undefined) as ResolvedHookSessionConfig['effort'],
        providerId: route.providerId,
        ...(route.agentDeviceId ? { agentDeviceId: route.agentDeviceId } : {}),
        permissionMode,
        fingerprint,
        modelGroup: activeModelGroupId,
        ...(preparedToken ? { modelGroupStart: preparedToken } : {}),
      };
    }
  }
  let defaults = imDefaults;
  const selectedAgent = mergedOverrides.agentKind;
  const selectedBuiltinAgent =
    selectedAgent === 'claude-code' || selectedAgent === 'codex' || selectedAgent === 'pi'
      ? selectedAgent
      : null;
  // 插件引擎(acp)不走内置供应商目录或自动选模：按全局 IM 默认或显式工作区路由解析，
  // 真实可用性与远端准入在 openChannelSession -> admitPluginEngineSession 中校验。
  const wantsPluginEngine =
    selectedAgent === 'acp' || (selectedBuiltinAgent === null && imDefaults.agentKind === 'acp');
  if (wantsPluginEngine) {
    const acp = imDefaults.agents.acp;
    // 项目切回跟随默认时可能仍残留旧内置供应商的 workdirRoute；只有显式选了 acp 且该路由本身带
    // 合法插件引擎标识时才采用 workdirRoute，否则整体沿用全局 ACP 默认的 (providerId, model, agentDeviceId)。
    const explicitAcp = selectedAgent === 'acp';
    const acpWorkdirRoute =
      explicitAcp && workdirRoute && pluginEngineKeyFromProviderId(workdirRoute.providerId)
        ? workdirRoute
        : null;
    const providerId = acpWorkdirRoute?.providerId ?? acp?.providerId ?? null;
    const model = (explicitAcp ? mergedOverrides.model : null) ?? acp?.model ?? '';
    const agentDeviceId = acpWorkdirRoute ? acpWorkdirRoute.agentDeviceId : (acp?.agentDeviceId ?? null);
    if (!pluginEngineKeyFromProviderId(providerId) || !model.trim()) {
      throw new Error(`${HOOK_ROUTE_UNAVAILABLE_PREFIX} plugin engine route is incomplete${routeReselectHint()}`);
    }
    const requestedPermissionMode = mergedOverrides.permissionMode;
    const permissionMode =
      requestedPermissionMode === null
        ? 'bypassPermissions'
        : isPluginEnginePermissionModeId(requestedPermissionMode)
          ? requestedPermissionMode
          : 'ask';
    const inheritedAcpEffort = explicitAcp && (acpWorkdirRoute || mergedOverrides.model !== null)
      ? ''
      : (acp?.effort ?? '');
    return {
      ...(agentDeviceId ? { agentDeviceId } : {}),
      agentKind: 'acp',
      model: model.trim(),
      effort: ((mergedOverrides.effort ?? inheritedAcpEffort) || undefined) as Effort | undefined,
      permissionMode,
      providerId,
      fingerprint,
    };
  }
  const selectedDefaultAgent = selectedBuiltinAgent ?? (imDefaults.agentKind as AgentKind);
  const automatic = usesAutomaticImModel({ ...imDefaults, agentKind: selectedDefaultAgent }) && mergedOverrides.model === null;
  if (automatic) {
    const automaticAgent = selectedBuiltinAgent ?? undefined;
    const remoteDeviceId = workdirRoute?.agentDeviceId ?? imDefaults.agents[selectedDefaultAgent].agentDeviceId;
    const resolved = remoteDeviceId
      ? await ports.readImRemoteAutomaticDefaults(imDefaults, {
          agentDeviceId: remoteDeviceId, agentKind: automaticAgent,
          providerId: workdirRoute?.providerId ?? imDefaults.agents[selectedDefaultAgent].providerId,
        })
      // Workspace sources are paired with their former model. Resolve the inherited
      // model first, then apply the existing stale-source checks below.
      : await resolveImAutomaticDefaults(imDefaults, undefined, providers, automaticAgent);
    if (!resolved) throw new Error(`${HOOK_ROUTE_UNAVAILABLE_PREFIX} no available default model${routeReselectHint()}`);
    defaults = resolved;
  }
  const requestedAgent = selectedBuiltinAgent ?? (defaults.agentKind as AgentKind);
  const builtinDefaults = {
    agentKind: defaults.agentKind as AgentKind,
    agents: {
      'claude-code': defaults.agents['claude-code'],
      codex: defaults.agents.codex,
      pi: defaults.agents.pi,
    },
  };
  const defaultRoute = defaults.agents[requestedAgent];
  const agentDeviceId = workdirRoute ? workdirRoute.agentDeviceId : defaultRoute.agentDeviceId;
  if (agentDeviceId) {
    const providerId = workdirRoute?.providerId ?? defaultRoute.providerId;
    const requestedModel = mergedOverrides.model ?? defaultRoute.model;
    const { model } = await ports.readImRemoteProviderRoute({ agentDeviceId, agentKind: requestedAgent, providerId, model: requestedModel });
    const permissionModes = mergedOverrides.permissionMode !== null
      ? await ports.readImRemotePermissionModes(agentDeviceId, requestedAgent) : [];
    // 远端能力只用于确认支持，不是权限强弱的权威。不能把对方的首项当作“最严档”，
    // 也不能让未知档位进入本机执行器；显式选择必须原样保留，否则拒绝启动。
    const requestedPermissionMode = mergedOverrides.permissionMode;
    if (requestedPermissionMode !== null && (
      !isImDefaultPermissionMode(requestedPermissionMode) ||
      !permissionModes.includes(requestedPermissionMode)
    )) {
      throw new Error('Selected permission mode is unavailable for the remote agent' + routeReselectHint());
    }
    const remote = resolveHookSessionConfig({
      readDefaults: () => builtinDefaults,
      getModels: () => [model],
      getPermissionModes: () => requestedPermissionMode === null ? [] : [requestedPermissionMode],
      log,
    }, { ...mergedOverrides, agentKind: requestedAgent, model: requestedModel });
    return { ...remote, agentDeviceId, providerId,
      fingerprint: automatic ? resolvedImDefaultFingerprint(fingerprint, defaults) : fingerprint };
  }

  const resolved = resolveHookSessionConfig(
    {
      readDefaults: () => builtinDefaults,
      // 可执行清单按**启用**口径,不叠加「显示 / 隐藏」偏好:隐藏只是陈列过滤
      // (选择器不列),被 IM 显式点名或兜底选中仍然合法;停用的模型与供应商已由
      // visibleModelUnion 内建的准入过滤(model.disabled / suspended)剔除,点名
      // 会走 defaults.ts 的降级 + warn 路径(2026-07 启用/显示双轴拆分)。
      getModels: (agentKind) =>
        providers
          ? visibleModelUnion(providers, agentKind, () => true)
          : readImRuntimePorts().maker().getCapabilities(agentKind).availableModels,
      getPermissionModes: (agentKind) =>
        readImRuntimePorts().maker()
          .getCapabilities(agentKind)
          .permissionModes.map((pm) => pm.id),
      log,
    },
    mergedOverrides,
  );

  // 目录来源是和目录模型一起选的(issue #5912)。目录模型为空、改为继承 IM 默认时,
  // 残留来源若账号仍可用、只是目录里根本没有这个继承来的模型,它已不再描述用户可见的
  // 选择 —— 设置页显示的就是继承模型 —— 按 IM 默认自己的来源路由。来源账号断开 /
  // 停用,或它提供该模型但模型 / 运行路径被停用、退役时不在此放行,仍走下方「显式来源
  // 失效不换账号」。
  const workdirSource =
    providers !== null && workdirProviderId !== null && mergedOverrides.model === null
      ? providers.find((p) => p.id === workdirProviderId)
      : undefined;
  const staleWorkdirSource =
    workdirSource !== undefined &&
    workdirSource.connected === true &&
    !workdirSource.suspended &&
    !providerOffersModel(workdirSource, resolved.model, resolved.agentKind);
  if (staleWorkdirSource) {
    log.warn(
      `hook workspace provider source ignored: provider=${workdirProviderId} cannot serve inherited model=${resolved.model} channel=${channel}`,
    );
  }
  const preferredProviderId = staleWorkdirSource
    ? resolved.providerId
    : (workdirProviderId ?? resolved.providerId);

  // 显式连接失效时不能将 null 再解释为默认账号；未指定连接才可选择默认来源。
  const providerId = providers
    ? effectiveSourceIdForModel(providers, preferredProviderId, resolved.model, resolved.agentKind)
    : preferredProviderId;
  if (providers && preferredProviderId && !providerId) {
    throw new Error(
      `${HOOK_ROUTE_UNAVAILABLE_PREFIX} selected provider "${preferredProviderId}" cannot serve model "${resolved.model}"${routeReselectHint()}`,
    );
  }
  // 停用收口(PR #744 review 第十、十四轮):两条路径都必须经宽松降级裁决 ——
  //   · 目录读取失败:冻结的 availableModels 不带停用标志、saved provider 未经校验,
  //     live 壳的目录故障分支 = override-only 保守裁决(只凭本地 override 文件判);
  //   · 目录读取成功但该 agent 的启用模型集为空:上方 getModels 过滤后
  //     resolveHookSessionConfig 会回退到 raw saved desktop model(未准入),
  //     effectiveSourceIdForModel 解析为 null 后若直接返回,后续 createSession 仍以
  //     停用模型 + 隐式来源直建付费会话。
  // 命中即逐级丢弃;模型判死抛错交给 hook 既有失败路径。
  const lenient = providers
    ? resolveLenientRoute(providers, resolved.agentKind, resolved.model, providerId ?? null)
    : await readImRuntimePorts().resolveLenientSessionRoute(resolved.agentKind, resolved.model, providerId ?? null);
  if (preferredProviderId && lenient.providerId !== preferredProviderId) {
    throw new Error(
      `${HOOK_ROUTE_UNAVAILABLE_PREFIX} selected provider "${preferredProviderId}" is unavailable${routeReselectHint()}`,
    );
  }
  if (!lenient.model) {
    throw new Error(`${HOOK_ROUTE_UNAVAILABLE_PREFIX} model disabled in settings${routeReselectHint()}`);
  }
  if (lenient.degraded) {
    log.warn(
      `hook saved route degraded (disabled in settings): model=${resolved.model} providerId=${providerId ?? 'null'} catalog=${providers ? 'ok' : 'outage'}`,
    );
  }
  return { ...resolved, model: lenient.model, providerId: lenient.providerId,
    fingerprint: automatic ? resolvedImDefaultFingerprint(fingerprint, defaults) : fingerprint };
}

/**
 * 广播「新会话已建」给所有窗口 + device-link tap —— renderer sessionsStore
 * 收到即重拉列表, 新 hook 会话实时出现在侧边栏(不广播的话要等手动刷新)。
 */
// ── turn 时长策略: hook 侧**不设任何**上限(2026-08-01 定) ────────────────────
//
// 与桌面端自己跑 turn 的规则一致: 普通会话没有任何"一轮跑太久就砍"的机制 ——
// turn 跑到 done 为止, 卡住了由用户自己停。hook 没有理由比它更严: 同一个 agent、
// 同一套 SDK, 换个入口就被砍掉正在出的结果, 才是需要解释的那一侧。所以整轮硬
// 超时(TURN_HARD_TIMEOUT_MS = 60min)撤了 —— 一个跑了一小时且仍在出结果的任务
// 被拦腰截断, 恰恰截的是最值得等的那类。
//
// 「observer 永不 settle → dispatcher 的 running 槽位永不释放 → 该 session 的后续
// 渠道消息永久排队」这条路, 由 **maker-core Session 自己的 turn stall 看门狗**
// 堵上(armTurnStallWatchdog, 默认 45min 零事件), 不需要 hook 侧另起一道:
//   - 它排除掉等用户回应交互、以及后台任务在跑这两种合法静默;
//   - 它按分片计时并核对真实经过时间, 把合盖睡眠那段排除掉;
//   - 它触发时**真的 abort 这一轮**, 还复核 abort 是否生效, 没生效就关会话;
//   - 它 fan out 的是终态 error 事件, observer 对终态 error 本来就收口。
// 而且它与控制连接无关 —— server 的 task.cancel 送不到时它照样管用。
//
// 本 PR 一度在 turnObserver 里另起了一个裸 setTimeout 做同样的事, 上面四条一条
// 都没有(PR #1272 review 指出), 已删除。同一条不变量两处判定, 弱的那处只会先
// 开火。见 turnObserver.ts 顶部的说明。

/**
 * 从 tool_result 全文抽出可外发的 xdt-image URL —— 与 IM turnRunner 的
 * extractRenderableXdtImageUrls 同语义精简副本(含 `_xdt_render_image: false`
 * sentinel: read_by_url 读文档注图但不希望刷屏的场景必须尊重, 否则"总结这篇
 * 文档"会往 Slack 刷一堆插图)。视频本期不外发, 直接忽略。
 */
/** 双协议:老 xdt-image(历史/未迁移工具)+ 新 cindy-media(媒体总仓,mivo /
 *  art 等生成图迁移后均为此形态)。与 IM turnRunner 同判据——只认老协议会让
 *  hook Slack 拿不到任何生成图(2026-07-16 实踩)。 */
function isRenderableImageUrl(u: string): boolean {
  return u.startsWith('xdt-image://') || u.startsWith('cindy-media://');
}

/**
 * agent 挂起等用户时挂在过程区的状态行, **按交互类型分** —— 都写"等待授权"会把
 * 问答与计划审阅说成权限请求(review 指出)。
 *
 * **刻意不说卡片去了哪**: 投递位置由 hook server 决定(Telegram 群里的授权卡自
 * 2026-08 起改投宿主私聊), 客户端不知道对端版本, 写"已发到私聊"可能是假的。
 */
const AWAITING_INTERACTION_NOTICE_KEY: Record<string, string> = {
  permission: 'imBot.text.hook.run.awaitingPermission',
  ask_user_question: 'imBot.text.hook.run.awaitingAnswer',
  plan_review: 'imBot.text.hook.run.awaitingPlan',
};

function awaitingInteractionNotice(kind: string): string {
  // 未知 kind(将来新增类型)不编造语义, 只说在等你。
  return imText(AWAITING_INTERACTION_NOTICE_KEY[kind] ?? 'imBot.text.hook.run.awaitingFallback');
}

/** 兜底账本图片白名单；X 还接收 MP4/MOV 视频:cindy-media 地址按扩展名判。 */
const PRODUCED_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp)$/i;

/** 导出仅供单测(纯函数,不碰 electron)。 */
export function extractToolResultMediaUrls(toolResultText: string, provider?: string): string[] {
  if (!toolResultText.includes('xdt_image_url') && !toolResultText.includes('xdt_media_produced')
    && !(provider === 'x' && toolResultText.includes('xdt_video_url'))) {
    return [];
  }
  let parsed: {
    xdt_image_url?: unknown;
    xdt_image_urls?: unknown;
    xdt_video_url?: unknown;
    xdt_video_urls?: unknown;
    xdt_media_produced?: unknown;
    _xdt_render_image?: unknown;
  };
  try {
    parsed = JSON.parse(toolResultText);
  } catch {
    return [];
  }
  if (parsed._xdt_render_image === false) return [];
  const urls: string[] = [];
  if (typeof parsed.xdt_image_url === 'string' && isRenderableImageUrl(parsed.xdt_image_url)) {
    urls.push(parsed.xdt_image_url);
  }
  if (Array.isArray(parsed.xdt_image_urls)) {
    for (const u of parsed.xdt_image_urls) {
      if (typeof u === 'string' && isRenderableImageUrl(u)) urls.push(u);
    }
  }
  if (provider === 'x') {
    const videos = [parsed.xdt_video_url, ...(Array.isArray(parsed.xdt_video_urls) ? parsed.xdt_video_urls : [])];
    for (const url of videos) {
      if (typeof url === 'string' && isRenderableImageUrl(url)) urls.push(url);
    }
  }
  // 兜底账本(xdt_media_produced,ghost_call 层在意识未声明媒体字段时注入,
  // 主机记账、意识删不掉):X 接走图片与视频,其余渠道维持图片。
  if (Array.isArray(parsed.xdt_media_produced)) {
    for (const u of parsed.xdt_media_produced) {
      if (typeof u === 'string' && isRenderableImageUrl(u) && (PRODUCED_IMAGE_EXT_RE.test(u) || (provider === 'x' && /\.(mp4|mov)$/i.test(u)))) {
        urls.push(u);
      }
    }
  }
  return Array.from(new Set(urls));
}

/** 按协议解出图片 absPath(与 IM turnRunner 同语义)。 */
function resolveRenderableImageUrl(url: string): { absPath: string } {
  return { absPath: readImRuntimePorts().resolveImageUrl(url) };
}

/**
 * tool_result 全文里的出站图片旁路(run() 与 watchContinuation 共用)。
 *
 * art image_generate 等工具按设计不在文本里嵌 xdt-image markdown, 渠道侧能拿到
 * 图的唯一通路是从 tool_result JSON 里接走 URL。解析失败只 warn, 不拖垮 turn。
 */
function collectOutboundMedia(
  fullText: string,
  sink: string[],
  log: { warn(msg: string): void },
  provider?: string,
): void {
  for (const url of extractToolResultMediaUrls(fullText, provider)) {
    try {
      const { absPath } = resolveRenderableImageUrl(url);
      sink.push(absPath);
    } catch (err) {
      log.warn(
        `hook resolve tool_result image failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/**
 * 一轮 turn 的两份正文。**必须成对传递**, 所以做成一个值而不是两个参数。
 *
 * 两者的用途完全不同 —— 混用过一次就是本 PR 的缺陷: 把引用扫描范围缩到公开
 * 正文时, agent 贴在被折叠工作过程里的图和文件会被静默丢掉。两个相邻的 string
 * 参数编译器管不了传反, 收成命名字段之后传错就写不出来。
 */
interface HookTurnTexts {
  /** 发出去的正文。 */
  readonly publicText: string;
  /** 整轮正文 —— 出站引用的扫描范围, 与公开正文无关。 */
  readonly wholeTurn: string;
}

/**
 * 收口取文(run() 与 watchContinuation 共用 —— 两处必须同判据, 所以两份正文
 * 的关系只在这里定义一次, 调用方不自己拼)。
 *
 * X 的**公开消息数**只有一条,但正文判定不能因此改成「只取最后一条助手消息」。
 * 先按桌面消息流的完成态分组取未折叠的正式答复,再把这份正文作为唯一一条
 * 公开回帖发送。这样"先说一句要去看看 → 干活 → 给结论"里的短过程旁白仍会
 * 折进工作过程,而标题、表格、长正文、三项以上列表等正式内容不会被误删。
 *
 * 所有渠道公开正文都按桌面消息流的完成态分组取「未折叠的正式答复」:
 * done seal 前、最后一次真实动作后的连续 assistant 正文保留,较早但具有交付
 * 结构的正文也保留,短过程旁白折进工作过程。判据由 maker-shared 共用实现，
 * Hook 不再把整轮过程文字原样铺到最终消息里。
 *
 * wholeTurn 则**任何渠道都是整轮**: 它只用于扫描出站引用, 与"发什么"无关。
 */
function turnTextsFor(observer: HookTurnObserver): HookTurnTexts {
  const wholeTurn = observer.text();
  return {
    // 所有 IM 共用桌面版的最终正文判定; X 的特殊性只在出站层限制为一条消息,
    // 不能把发送次数限制误写成「只取最后一段」。
    publicText: observer.finalText(),
    wholeTurn,
  };
}

/**
 * 发给渠道的图片超过单图上限时的压缩阶梯: 先保细节(大边长、高质量), 不行再逐级缩小。
 * 与给模型看的内联缩略图不同, 这里要让人在聊天里还能看清截图上的字。
 */
const OUTBOUND_IMAGE_SHRINK_LADDER = [
  { maxEdgePx: 4096, webpQuality: 85 },
  { maxEdgePx: 3072, webpQuality: 82 },
  { maxEdgePx: 2560, webpQuality: 80 },
  { maxEdgePx: 2048, webpQuality: 76 },
  { maxEdgePx: 1600, webpQuality: 72 },
] as const;

function shrinkOutboundImage(bytes: Buffer, mimeType: string, maxBytes: number) {
  return compressInlineImage(bytes, mimeType, {
    targetBytes: maxBytes,
    ladder: OUTBOUND_IMAGE_SHRINK_LADDER,
    timeoutMs: 15_000,
  });
}

/** 附件未发出提示跟随界面语言, 并点名没发出的附件。 */
function formatHookIncompleteNotice(ports: HookSessionRunnerPorts, skippedNames: string[]): string {
  const locale = ports.locale();
  const modern = modernLocaleOf(locale);
  const separator = modern === 'zh-CN' || modern === 'zh-TW' || modern === 'ja' ? '、' : ', ';
  const names = skippedNames.map((name) => name || ports.translate('imBot.unnamedAttachment'));
  return ports.translate('imBot.outboundAttachmentsIncomplete')
    .replace('{{count}}', String(skippedNames.length))
    .replace('{{names}}', names.join(separator));
}

/**
 * 收口时的出站附件收集(run() 与 watchContinuation 共用)。
 *
 * 文本引用 / 旁路图都不存在时不读盘 —— base64 编码只在真需要时发生; 收集失败不
 * 拖垮收口, 附件是回帖增强, 文本永远要发出去。
 *
 * 引用扫描按**整轮**来, 而不是按要发出去的那段(见 HookTurnTexts): 否则 agent
 * 贴在被折叠工作过程里的图和文件会随着正文投影一起被丢掉(PR #1272 review)。
 */
async function collectOutboundForFinalText(
  ports: HookSessionRunnerPorts,
  sessionId: string,
  texts: HookTurnTexts,
  extraImageAbsPaths: string[],
  allowedFileRoots: string[],
  log: { warn(msg: string): void },
  provider?: string,
  relayXVideo?: HookRunRequest['relayXVideo'],
  renderCapabilities: ClientRenderCapabilities = EXTERNAL_IM_RENDER_CAPABILITIES,
): Promise<{ finalText: string; attachments?: HookRunOutcome['attachments']; xMediaIds?: string[] }> {
  // Defense in depth for all external IM hooks (Telegram/Slack/Feishu/Discord/X):
  // degrade Cindy-native cindy-ui blocks into readable Markdown before image
  // materialization/attachment collection, and never forward internal web
  // citation delimiters to external channels. Session persistence keeps raw events.
  // Remote runtimes do not grant access to this host's files or media cache.
  // Still run the shared caption/warning projection without granting local IO.
  const canReadLocal = allowedFileRoots.length > 0;
  // The public projection is drawn from this whole turn. Import its image URLs
  // once so a temporary source changing cannot split the body from its attachment.
  // 按工作目录写的相对路径图片先补成绝对路径, 再与绝对路径的图片一起导入(否则它们不会被发出,
  // 引用还会原样留在正文里)。
  const projectedWholeTurn = projectRichAnswerForCapabilities(
    texts.wholeTurn,
    renderCapabilities,
    { final: true },
  );
  const projectedPublicText = texts.wholeTurn === texts.publicText
    ? projectedWholeTurn
    : projectRichAnswerForCapabilities(texts.publicText, renderCapabilities, { final: true });
  const sourceScanText = stripInternalWebCitations(projectedWholeTurn);
  const sourcePublicText = texts.wholeTurn === texts.publicText
    ? sourceScanText
    : stripInternalWebCitations(projectedPublicText);
  // Check before outbound image stripping so an image-only cindy-ui block with
  // empty alt does not emit an "incomplete" fallback after its image becomes an attachment.
  const publicNeedsIncompleteFallback =
    !renderCapabilities.supportsCindyUi
    && !sourcePublicText.trim()
    && hasOutboundRichAnswer(texts.publicText);
  const relativeImages = canReadLocal
    ? await resolveRelativeImageRefs(sourceScanText, allowedFileRoots)
    : new Map<string, string>();
  const scanText = rewriteTaskImageReferences(sourceScanText, relativeImages);
  const materialized = canReadLocal
    ? await ports.materializeTaskImageTextResult(sessionId, scanText, log)
    : { text: scanText, replacements: new Map<string, string>() };
  const wholeTurn = materialized.text;
  // 没导入成功的本机图片里, 哪些是因为超过导入上限: 提示里要写明上限, 而不是只说「未能发送」。
  const oversizedLocalImages = new Set<string>();
  for (const failed of 'failures' in materialized ? materialized.failures : []) {
    const absPath = localTaskImagePath(failed);
    if (!absPath || isUnsafeLocalTaskImagePath(absPath)) continue;
    try {
      if ((await fs.stat(absPath)).size > TASK_IMAGE_MAX_BYTES) oversizedLocalImages.add(absPath);
    } catch { /* 文件已不在: 按普通的未能发送提示 */ }
  }
  // Recipients cannot open this computer's files: links to local paths keep only their label.
  const publicText = publicNeedsIncompleteFallback
    ? ports.translate('richAnswer.incomplete')
    : unlinkLocalFileLinks(
      texts.wholeTurn === texts.publicText
        ? wholeTurn
        : rewriteTaskImageReferences(
            rewriteTaskImageReferences(sourcePublicText, relativeImages),
            materialized.replacements,
          ),
    );
  if (!hasOutboundRefs(wholeTurn) && extraImageAbsPaths.length === 0) {
    return { finalText: publicText };
  }
  try {
    const collected = await collectOutboundAttachments(publicText, canReadLocal ? extraImageAbsPaths : [], {
      resolveImageUrl: canReadLocal ? resolveRenderableImageUrl : () => {
        throw new Error('Remote media is not available on this host');
      },
      allowedFileRoots,
      provider,
      ...(canReadLocal && relayXVideo ? { relayVideo: relayXVideo } : {}),
      ...(wholeTurn !== publicText ? { refScanText: wholeTurn } : {}),
      formatIncompleteNotice: names => formatHookIncompleteNotice(ports, names),
      // 超过单图上限的图片在本机压一份再发; 远程任务读不到本机文件, 不涉及。
      ...(canReadLocal ? { shrinkImage: shrinkOutboundImage } : {}),
      localImageOverLimitMiB: (absPath) => oversizedLocalImages.has(absPath)
        ? Math.floor(TASK_IMAGE_MAX_BYTES / (1024 * 1024)) : undefined,
      formatOverLimitName: (name, limitMiB) => ports.translate('imBot.outboundAttachmentOverLimit')
        .replace('{{name}}', name)
        .replace('{{limit}}', String(limitMiB)),
      log,
    });
    if (collected.skipped > 0) {
      log.warn(`hook outbound attachments: ${collected.skipped} skipped (size/read limits)`);
    }
    return {
      finalText: collected.text,
      ...(collected.attachments.length > 0 ? { attachments: collected.attachments } : {}),
      ...(collected.xMediaIds.length > 0 ? { xMediaIds: collected.xMediaIds } : {}),
    };
  } catch (err) {
    log.warn(
      `hook outbound attachment collection failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { finalText: publicText };
  }
}

function refineHookTaskTitle(req: HookRunRequest, subject: string): void {
  const naming = req.topicNaming;
  void refineCreatedTaskTitle(req.sessionId, subject, naming && {
    initialTitle: naming.initialTitle,
    format: topic => formatTaskTopicTitle(topic, naming.channel, naming.context ? { context: naming.context } : undefined),
  });
}

export function createMakerHookSessionRunner(
  ports: HookSessionRunnerPorts & { log: { info(msg: string): void; warn(msg: string): void } },
): HookSessionRunner {
  const { log } = ports;

  const formatHookFailureMessage = async (
    req: HookRunRequest,
    errData: unknown,
    route?: { model?: string; agentDeviceId?: string | null },
  ): Promise<string> => {
    const context = isQuotaExhaustionFailure(errData) || isRemoteAgentFailure(errData)
      ? await resolveSessionErrorContext(req.sessionId)
      : {};
    const deviceLabel = !context.deviceLabel && route?.agentDeviceId && !isProviderShareAgentDeviceId(route.agentDeviceId)
      ? readImRuntimePorts().resolveDeviceName(route.agentDeviceId)
      : null;
    const options: QuotaFailureNoticeOptions = {
      ...context,
      ...(!context.modelLabel && route?.model ? { modelLabel: route.model } : {}),
      ...(deviceLabel ? { deviceLabel } : {}),
      botLabel: req.source?.im === 'telegram'
        ? imText('imBot.text.hook.run.telegramOfficialBot')
        : req.origin.connectionName,
      surface: 'official',
      supportsNewCommand: ['feishu', 'lark', 'telegram', 'discord', 'slack'].includes(req.source?.im ?? ''),
    };
    return terminalErrorText(errData, options);
  };

  const runner = {
    isBusy: (sessionId) => readImRuntimePorts().sessionControl.isSessionInTurn(sessionId),

    async inspect(sessionId, checkArchivedDir) {
      const [meta, row] = await Promise.all([
        readImRuntimePorts().maker().getSessionMeta(sessionId),
        getSessionRowSnapshotStrict(sessionId),
      ]);
      if (!meta && !row) return null;
      const localTask = !!row && row.remoteHostId == null && row.orcaRole !== 'worker';
      const usable = localTask && row.status !== 'archived' && row.status !== 'deleted';
      const workingDir = meta?.workDir ?? row?.workingDir ?? null;
      if (localTask && row.status === 'archived' && !row.orcaRemoteLead && row.source !== 'bot'
        && workingDir && checkArchivedDir?.(workingDir)) {
        // Archive cleanup can remove a dedicated worktree. Only resume in a surviving directory.
        try {
          return { workingDir, usable, resumableArchive: (await fs.stat(workingDir)).isDirectory() };
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
        }
      }
      return { workingDir, usable, companionOwned: row?.source === 'bot' };
    },

    async run(req: HookRunRequest, releaseSendLock = (): void => {}) {
      let currentReleaseSendLock: (() => void) | null = releaseSendLock;
      const releaseCurrentSendLock = (): void => {
        const unlock = currentReleaseSendLock;
        currentReleaseSendLock = null;
        unlock?.();
      };
      try {
      const startedAt = Date.now();
      const runtime = readImRuntimePorts();
      const maker = runtime.maker();
      // 新任务的账号代次从读取偏好 / 默认配置之前算起(与个人 IM 同一判据): 中途换账号时
      // 不拿旧账号读到的配置去新账号的库里建任务。
      const captured = req.isNew || req.companionBotId || ports.assertCurrent ? captureChannelAccount() : undefined;
      const assertAccount = captured ? () => { ports.assertCurrent?.(); captured(); } : undefined;
      assertAccount?.();
      const startSession: ImRuntimePorts['createSession'] = async options => {
        if (req.isNew && ports.prepareNewSession) {
          await ports.prepareNewSession(options);
          assertAccount?.();
        }
        return runtime.createSession(options);
      };
      /** 新任务建行后的补写(来源、发送时间、worktree)同样只写入口账号的库。 */
      const accountStillCurrent = (): boolean => {
        try {
          assertAccount?.();
          return true;
        } catch {
          return false;
        }
      };

      // 新建: 按「偏好 > 草稿默认」合成; 复用/接管: session meta 权威, 下方覆盖
      const resolved = req.isNew
        ? await resolveNewSessionConfig(
            ports,
            {
              agentKind: req.agentKind,
              model: req.model,
              effort: req.effort,
              permissionMode: req.permissionMode,
            },
            log,
            req.source?.im,
            { alias: req.workspaceAlias, teamId: req.source?.teamId ?? null },
          )
        : null;
      const recordNewTaskDefaultRoute = async (sessionId: string): Promise<void> => {
        if (!resolved || !['telegram', 'slack', 'x', 'feishu', 'discord'].includes(req.source?.im ?? '')) return;
        assertAccount?.();
        await writeHookDefaultRouteRecord(sessionId, resolved.fingerprint).catch((err) => {
          log.warn(`hook default route record failed: ${String(err)}`);
        });
      };
      let workingDir = req.workingDir;
      let model: string | undefined = resolved?.model;
      let effort = resolved?.effort;
      let resumeSessionId: string | undefined;
      let companionFastMode: boolean | 'ultrafast' | undefined;
      let effectiveAgentKind: EngineKind = resolved?.agentKind ?? 'claude-code';
      // 新建路径 resolved 必有值(capabilities 校验过); 复用路径由下方 meta 覆盖
      let permissionMode: PermissionMode = (resolved?.permissionMode ??
        'bypassPermissions') as PermissionMode;

      // 复用/接管路径的持久化来源(sessions.provider_id, 用户在聊天里切过的
      // 来源以它为权威); 新建路径恒 null, 由下方草稿默认解析
      let rowProviderId: string | null = null;
      let agentDeviceId = resolved?.agentDeviceId ?? null;
      if (!req.isNew) {
        // 复用/接管: session 自己的 meta 是权威(workDir/model/agentKind/
        // permissionMode), sdkSessionId 用于冷 resume; effort 不覆盖、权限档
        // 不覆盖(进行中的会话不受偏好影响; meta 没记录时按历史默认 bypass)
        const [meta, row] = await Promise.all([
          maker.getSessionMeta(req.sessionId).catch(() => null),
          getSessionRowSnapshot(req.sessionId),
        ]);
        if (meta) {
          workingDir = meta.workDir;
          model = meta.model;
          resumeSessionId = meta.sdkSessionId;
          // 插件引擎任务(docs/plans/acp-plugin-bridge.md)同样接官方渠道：按它自己的引擎与 providerId 恢复。
          effectiveAgentKind = meta.agentKind;
        }
        effort = req.companionBotId || effectiveAgentKind === 'acp' ? meta?.effort : undefined;
        companionFastMode = req.companionBotId ? meta?.fastMode : undefined;
        if (req.companionBotId && effectiveAgentKind !== 'acp') {
          // This lane bypasses bootstrapSession. Claude subscription bridges read
          // these stores, not createSession options, including on cold resume.
          setSessionEffort(req.sessionId, effort || undefined);
          setSessionFastMode(req.sessionId, companionFastMode ?? false);
        }
        permissionMode = meta?.permissionMode ?? 'bypassPermissions';
        rowProviderId = row?.providerId ?? null;
        agentDeviceId = row?.agentDeviceId ?? meta?.agentDeviceId ?? null;
      }

      const fail = (
        msg: string,
        finalText = '',
        errorReason?: string | null,
      ): HookRunOutcome => ({
        status: 'error',
        finalText,
        errorMessage: msg,
        ...(errorReason ? { errorReason } : {}),
        durationMs: Date.now() - startedAt,
      });

      // 权限档完全按用户配的走 —— 此处曾给 Telegram 群轮次做过隐式降档
      // (新会话强制建成 'ask'、复用会话每轮临时切 'ask' 再恢复, 并挂
      // 破坏性操作强确认策略): 用户在设置里选了「完全访问」, 官方 bot 却在
      // 群里静默跑 'ask' 并弹确认卡, 于是设置与实际对不上(Chris 2026-08-03
      // 实踩)。完全访问就是完全访问: 不得在运行期另起一套隐式权限配置;
      // 真要给新话题另一档, 也得是新话题配置里显式的权限项。
      //
      // 官方 bot 的群聊定位是引导用户装自己的个人 bot, 不承担「群里多人
      // 共用一个 bot」的权限模型 —— 那套已在个人 bot 里设计过(guest 轮次
      // 强确认), 不在这里重做。
      /**
       * 群/topic 轮次在 send 预约后取 session turn lease —— **与权限档无关**。
       *
       * 供应商可能在前台 done 与后台任务续跑之间瞬时报 idle, observeHookTurn 刻意
       * 在那段窗口里保持 pending。不持有 lease 时 Session.send 会在那个空窗里放
       * Desktop 轮次进来, 两个逻辑轮次共享 session 事件流 / origin / 交互路由 ——
       * Desktop 的输出会混进 Telegram 结果, 或续跑被路由错(codex review #1490:
       * 上一版把它跟临时降档一起删了, 而两者本来无关 —— 原注释就写着“即使复用
       * 会话已是安全档、不需要切档, 也要持住这段独占”)。
       */
      // 官方飞书 / Lark 的话题轮次与官方 Discord 的服务器频道轮次同属多人可见的群轮次
      // (deriveLaneKind), 同样持有 lease。
      const isOfficialGroupTurn =
        (req.source?.im === 'telegram' || req.source?.im === 'feishu' || req.source?.im === 'discord') &&
        req.laneKind === 'group';
      let releaseTelegramGroupTurnLease: (() => void) | null = null;
      let releaseGroupHistoryAccess: (() => void) | null = null;
      const releaseGroupHistory = (): void => {
        const release = releaseGroupHistoryAccess;
        releaseGroupHistoryAccess = null;
        release?.();
      };
      const releaseTelegramGroupTurn = (): void => {
        releaseTelegramGroupTurnLease?.();
        releaseTelegramGroupTurnLease = null;
      };

      /**
       * 授权判定刻意**只在 dispatcher 侧**做(定位时 + 执行前按当前映射重查),
       * runner 不再参与。曾经尝试过把判定贯穿到这里 —— 比对 meta.workDir、比对
       * live session 的 workDir 并重建、在 send 前回调实时授权 —— 结果是每加一层
       * 都要重新接入锁、代际、会话生命周期、附件与 worktree 清理这些横切关注点,
       * 接不全就是新一轮缺陷(打断桌面会话、清掉在用的临时附件、listener 泄漏)。
       * 那些缺陷比它要防的窗口更严重: 窗口内最多是一条在途消息在"校验它时还合法"
       * 的目录里多跑一轮, 而 agent 的文件边界本就是 allowedFileRoots: [workingDir],
       * 不会越到别处。这个取舍写在 PR #733 的风险段里。
       */

      // resolved 路径必有 model; 复用路径 meta 缺失时兜底草稿默认(插件引擎兜底 default)
      const effectiveModel = model?.trim()
        ? model
        : effectiveAgentKind === 'acp'
          ? PLUGIN_ENGINE_DEFAULT_MODEL
          : (
              await resolveNewSessionConfig(
                ports,
                { agentKind: effectiveAgentKind, model: null, effort: null, permissionMode: null },
                log,
                req.source?.im,
              )
            ).model;

      // 来源(供应商)贯通(issue #854: hook 会话只继承模型 id 不继承来源):
      //   - 新建: 上方 resolved 已用同一份实时供应商目录同时选定模型与具体来源;
      //   - 复用/接管: sessions.provider_id 权威(冷 resume 时内存 store 为空,
      //     不带上它 agent 首轮凭证形态会按默认 fallback 判断)。
      const providerId = req.isNew ? (resolved?.providerId ?? null) : rowProviderId;

      let session: Awaited<ReturnType<ReturnType<ImRuntimePorts['maker']>['createSession']>>;
      const createOpts: Parameters<ReturnType<ImRuntimePorts['maker']>['createSession']>[0] = {
        id: req.sessionId,
        agentKind: effectiveAgentKind,
        workingDir,
        model: effectiveModel,
        ...(agentDeviceId ? { agentDeviceId } : {}),
        ...(providerId !== null ? { providerId } : {}),
        ...(effort ? { effort } : {}),
        permissionMode,
        ...(companionFastMode !== undefined ? { fastMode: companionFastMode } : {}),
        // chat 伪目录新会话: 标记 dialogue, 落侧边栏「对话」分组而非按
        // dialogues/<日期>/<id> 目录名聚成项目节点
        ...(req.isNew && req.workspaceKind !== undefined
          ? { workspaceKind: req.workspaceKind }
          : {}),
        title: req.isNew ? (req.title ?? undefined) : undefined,
        // 渠道标记(仅 hook 亲生新会话): cindy_feishu_bot 据此在构建期给
        // 工具描述注入渠道路由提示。两个刻意限定:
        //   - 不用 'slack'(那是已退役的 organic SlackIM relay 渠道的历史
        //     标记,留给存量会话的侧边栏显示,新会话不再产生);
        //   - 复用/接管路径(isNew=false,可能是桌面端创建的会话)不传,
        //     否则冷 resume 时会把桌面会话打上 Slack 渠道描述并存续整个
        //     进程生命周期(对齐 im/turnRunner「attached 不传 vendorOptions」
        //     的裁决)。hook turn 本身的渠道说明由逐 turn 的
        //     provider-aware hook prompt note 全覆盖,不依赖这里。
        ...((req.isNew || req.companionBotId)
          ? {
              vendorOptions: {
                // 官方飞书刻意不用 'feishu': 那是个人飞书 bot 会话的来源值, 会让
                // cindy_feishu_bot 把本会话当成个人 bot 渠道。官方 Discord 同理不用
                // 'discord'(个人 Discord bot 与 cindy_discord 工具的渠道值)。
                source:
                  req.source?.im === 'telegram'
                    ? 'telegram'
                    : req.source?.im === 'x'
                      ? 'x'
                      : req.source?.im === 'feishu'
                        ? 'feishu-hook'
                        : req.source?.im === 'discord'
                          ? DISCORD_HOOK_SESSION_SOURCE
                          : 'slack-hook',
              },
            }
          : {}),
        resumeSessionId,
      };
      // 新任务经公共入口 openSession(与桌面新建任务同一套模型准入 / Git 初始化 / 账号代次
      // 校验, docs/dev-rules/im-turn-flow.md 批次 2); 建行本身仍是下面各自既有的路径。
      // 准入可能规范化来源 / 推理强度, 新任务用准入后的路由。复用 / 接管不经过这里。
      const newSessionRoute: ChannelSessionRoute = {
        agentDeviceId,
        agentKind: effectiveAgentKind,
        model: effectiveModel,
        providerId,
        ...(effort !== undefined ? { effort } : {}),
        permissionMode,
        workingDir,
        ...(req.workspaceKind !== undefined ? { workspaceKind: req.workspaceKind } : {}),
        ...(req.title ? { title: req.title } : {}),
      };
      /** 这一轮会话实际使用的来源(新任务取准入后的值)。 */
      let sessionProviderId = providerId;
      const formatHookFailure = async (
        errData: unknown,
        explicitReason?: string | null,
        fallbackMessage?: string,
        siblingError?: unknown,
      ): Promise<HookRunOutcome> => {
        const formatted = await formatHookFailureMessage(req, errData, { model: createOpts.model, agentDeviceId });
        const rawInput =
          errData instanceof Error
            ? errData.message
            : typeof errData === 'string'
              ? errData
              : errData && typeof errData === 'object' && 'message' in errData && (errData as { message?: unknown }).message != null
                ? String((errData as { message?: unknown }).message)
                : String(errData);
        const rawFallback = fallbackMessage ?? rawInput;
        const message = subscriptionAccountErrorNotice(errData)
          ?? subscriptionAccountErrorNotice(siblingError)
          ?? (formatted !== rawInput
            ? formatted
            : isRemoteAgentFailure(siblingError)
              ? await formatHookFailureMessage(req, siblingError, { model: createOpts.model, agentDeviceId })
              : rawFallback);
        const normalizedExplicit = explicitReason?.trim() || undefined;
        const remoteReason = remoteAgentFailureLogReason(errData) ?? remoteAgentFailureLogReason(siblingError) ?? undefined;
        // Retain explicit known reasons (e.g., output-limit, remote_agent_lost); prefer a structured remote error code over generic/unclassified startup reasons.
        const reason =
          normalizedExplicit &&
          normalizedExplicit !== 'agent-start-failed' &&
          normalizedExplicit !== 'provider-rejected-before-dispatch' &&
          (normalizedExplicit !== 'turn-failed' || !remoteReason)
            ? normalizedExplicit
            : remoteReason ?? normalizedExplicit;
        return fail(message, '', reason);
      };
      const refreshCreateOptsFromRecoveredRow = async (forModelGroupSwitch: boolean): Promise<void> => {
        createOpts.resumeSessionId = undefined;
        const recovered = await getSessionRowSnapshotStrict(req.sessionId);
        assertAccount?.();
        if (!recovered || recovered.status === 'deleted' || recovered.status === 'archived') {
          throw new Error('The task route changed');
        }
        const recoveredAgentKind = recovered.agentKind
          ? dbToMakerEngineKind(recovered.agentKind)
          : effectiveAgentKind;
        effectiveAgentKind = recoveredAgentKind;
        createOpts.agentKind = recoveredAgentKind;
        if (recovered.model) createOpts.model = recovered.model;
        if (recovered.agentDeviceId) createOpts.agentDeviceId = recovered.agentDeviceId;
        else if (recovered.agentDeviceId === null || forModelGroupSwitch) {
          delete createOpts.agentDeviceId;
        }
        agentDeviceId = createOpts.agentDeviceId ?? null;
        if (recovered.permissionMode) createOpts.permissionMode = recovered.permissionMode as PermissionMode;
        createOpts.resumeSessionId = recovered.sdkSessionId ?? undefined;
        if (recoveredAgentKind === 'acp') {
          createOpts.providerId = recovered.providerId ?? null;
          if (recovered.effort) createOpts.effort = recovered.effort as Effort;
          else delete createOpts.effort;
          delete createOpts.fastMode;
        } else {
          const runtimeOverride = getSessionRuntimeStartOverride(req.sessionId, recoveredAgentKind, createOpts.agentDeviceId);
          const nextProviderId = runtimeOverride.providerId === undefined
            ? (recovered.providerId ?? null)
            : runtimeOverride.providerId;
          createOpts.providerId = nextProviderId;
          if (runtimeOverride.model) createOpts.model = runtimeOverride.model;
          const nextEffort = runtimeOverride.model
            ? runtimeOverride.effort
            : (recovered.effort !== undefined ? (recovered.effort || undefined) : createOpts.effort);
          if (nextEffort) createOpts.effort = nextEffort as Effort;
          else if (runtimeOverride.model || recovered.effort !== undefined) delete createOpts.effort;
          if (runtimeOverride.fastMode !== undefined || recovered.fastMode !== undefined) {
            const nextFastMode = runtimeOverride.fastMode ?? recovered.fastMode ?? false;
            createOpts.fastMode = nextFastMode;
            setSessionFastMode(req.sessionId, nextFastMode);
          }
          if (runtimeOverride.model || recovered.effort !== undefined) {
            setSessionEffort(req.sessionId, nextEffort);
          }
          setSessionProvider(req.sessionId, nextProviderId);
        }
        rowProviderId = createOpts.providerId ?? null;
        sessionProviderId = rowProviderId;
      };
      const hookReqHasImages = Boolean(req.attachments?.some((a) => a.mimeType?.startsWith('image/')));
      let startupFallbackAttempts = 0;
      const startupSourceSwitchState: {
        current: { sourceSwitch?: { from: string; to: string }; cause: ModelGroupSwitchCause } | null;
      } = { current: null };
      const startReusedSessionWithFallback = async () => {
        while (true) {
          try {
            return await startSession({ ...createOpts });
          } catch (err) {
            const activeSessionControl = readImRuntimePorts().sessionControl;
            if (
              req.isCancelRequested?.() ||
              !accountStillCurrent() ||
              !activeSessionControl.tryChannelModelGroupOverloadFallback ||
              !isPreDispatchFallbackCandidateError(err)
            ) {
              throw err;
            }
            const [modelGroupAutoSwitch, botFallback] = await Promise.all([
              activeSessionControl.canUseModelGroupOverloadFallback
                ? activeSessionControl.canUseModelGroupOverloadFallback(req.sessionId).catch(() => false)
                : Promise.resolve(false),
              activeSessionControl.canUseBotRuntimeFallback
                ? activeSessionControl.canUseBotRuntimeFallback(req.sessionId).catch(() => false)
                : Promise.resolve(false),
            ]);
            const recovery = decideChannelFallbackRecovery({
              errorData: err,
              sameSourceAttempt: 0,
              totalAttempt: startupFallbackAttempts,
              hasOutput: false,
              hadInTurnOverloadRetry: false,
              canSwitchAccount: false,
              modelGroupAutoSwitch,
              botFallback,
              fromStartupFailure: true,
            });
            if (recovery.action !== 'switch-model-group') {
              throw err;
            }
            log.warn(
              `hook startup switching Smart Routing/companion source (session=${req.sessionId.slice(-8)}, cause=${recovery.cause}, attempt=${startupFallbackAttempts + 1}/${recovery.maxTotalAttempts})`,
            );
            // 必须在调用 maybeApplySessionRuntimeFallback 前释放 send 锁（其内部会获取同一把锁）。
            releaseCurrentSendLock();
            const fallbackResult = await activeSessionControl.tryChannelModelGroupOverloadFallback(req.sessionId, {
              hasImages: hookReqHasImages,
              ...(recovery.accountUnavailable ? { accountUnavailable: true } : {}),
              ...(recovery.locationUnavailable ? { locationUnavailable: true } : {}),
              ...(recovery.providerGroupExhausted ? { providerGroupExhausted: true } : {}),
              ...(recovery.cause !== 'overload' ? { fallbackReason: recovery.cause } : {}),
              ...(recovery.allowBotFallback ? { allowBotFallback: true } : {}),
              isCurrent: () =>
                !req.isCancelRequested?.() && accountStillCurrent() && req.cancelSignal?.aborted !== true,
            });
            if (
              fallbackResult.outcome !== 'switched' ||
              req.isCancelRequested?.() ||
              !accountStillCurrent()
            ) {
              throw err;
            }
            startupFallbackAttempts += 1;
            startupSourceSwitchState.current = { sourceSwitch: fallbackResult.sourceSwitch, cause: recovery.cause };
            currentReleaseSendLock = await activeSessionControl.acquirePendingAgentSwitchForDirectSend(
              req.sessionId,
              undefined,
              undefined,
              undefined,
              hookReqHasImages ? { hasImages: true } : undefined,
            );
            assertAccount?.();
            await refreshCreateOptsFromRecoveredRow(true);
          }
        }
      };
      if (req.createOnly) {
        if (!req.isNew) return fail('create-only requires a new task');
        try {
          // `/new` only needs a durable, sidebar-visible task boundary. Do not
          // start an Agent process here: that turns a local metadata mutation
          // into a slow websocket RPC and can leave server/client state split
          // if the response times out. The first real message cold-opens this
          // same row through the ordinary reuse path.
          const admittedProviderId = await openChannelSession(
            req.sessionId,
            newSessionRoute,
            async (admitted) => {
              await ports.createDraft({
                id: req.sessionId,
                agentKind: effectiveAgentKind,
                workDir: workingDir,
                title: req.title ?? 'New task',
                model: admitted.model,
                ...(agentDeviceId ? { agentDeviceId } : {}),
                ...(req.workspaceKind !== undefined ? { workspaceKind: req.workspaceKind } : {}),
                ...(admitted.effort ? { effort: admitted.effort } : {}),
                permissionMode,
              });
              return admitted.providerId;
            },
            assertAccount,
          );
          // 建行之后的补写同样按入口账号复核: 中途换了账号就报失败, 不把补写落进新账号的库,
          // 也不向服务端谎报创建成功。
          if (admittedProviderId) {
            assertAccount?.();
            if (effectiveAgentKind !== 'acp') setSessionProvider(req.sessionId, admittedProviderId);
            await ports.setSessionProviderIdInDb(req.sessionId, admittedProviderId);
          }
          const createOnlySessionSource = hookSessionSource(req.source?.im);
          if (createOnlySessionSource !== null) {
            assertAccount?.();
            await ports.setSessionSourceInDb(req.sessionId, createOnlySessionSource);
          } else if (req.source?.im?.trim()) {
            assertAccount?.();
            await ports.setSessionImChannelInDb?.(req.sessionId, req.source.im.trim());
          }
          assertAccount?.();
          if (resolved?.modelGroupStart && accountStillCurrent()) {
            getModelGroupStartBridge()?.attach(req.sessionId, resolved.modelGroupStart);
          }
          await recordNewTaskDefaultRoute(req.sessionId);
          assertAccount?.();
          await ports.touchUserSendInDb(req.sessionId).catch((err) => {
            log.warn(
              `hook create-only touchUserSend failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
          const wtMeta = ports.getWorktree(req.sessionId);
          if (wtMeta) {
            assertAccount?.();
            await ports.setWorktreePathInDb(req.sessionId, wtMeta.path);
          }
          assertAccount?.();
          ports.emitSessionCreated(req.sessionId);
          refineHookTaskTitle(req, '');
          return {
            status: 'ok',
            finalText: '',
            errorMessage: '',
            durationMs: Date.now() - startedAt,
          };
        } catch (err) {
          if (ports.getWorktree(req.sessionId)) {
            void ports.removeWorktree(req.sessionId).catch(() => undefined);
          }
          return await formatHookFailure(err);
        }
      }
      try {
        if (await readImRuntimePorts().sessionControl.prepareUnhealthySessionForSend(req.sessionId)) {
          // Recovery retained the context but retired the original native id.
          createOpts.resumeSessionId = undefined;
          const recovered = await getSessionRowSnapshotStrict(req.sessionId);
          assertAccount?.();
          if (!recovered || recovered.status === 'deleted') throw new Error('The task route changed');
          const runtimeOverride = effectiveAgentKind === 'acp'
            ? {}
            : getSessionRuntimeStartOverride(req.sessionId, effectiveAgentKind, createOpts.agentDeviceId);
          Object.assign(createOpts, { providerId: recovered.providerId ?? null }, runtimeOverride);
          if ('model' in runtimeOverride && runtimeOverride.model) {
            setSessionEffort(req.sessionId, runtimeOverride.effort);
            setSessionFastMode(req.sessionId, runtimeOverride.fastMode ?? false);
          }
          rowProviderId = createOpts.providerId ?? null;
          sessionProviderId = rowProviderId;
          createOpts.providerId = rowProviderId;
        }
        session = req.isNew
          ? await openChannelSession(req.sessionId, newSessionRoute, (admitted) => {
              sessionProviderId = admitted.providerId;
              createOpts.model = admitted.model;
              if (admitted.providerId !== null) createOpts.providerId = admitted.providerId;
              if (admitted.effort !== undefined) createOpts.effort = admitted.effort || undefined;
              // 须在 startSession 前按 req.sessionId 绑定智能路由（与引擎类型无关，含 acp）：
              // 1) 让 withPluginEngineAccounts / withSubscriptionAccounts 在首轮启动时读到展开账号槽位；
              // 2) 避免被下方仅面向内置 session-provider-store 的 `agentKind !== 'acp'` 守卫跳过，
              //    导致首轮 ACP 撞配额时查不到路由绑定而无法换源。
              if (resolved?.modelGroupStart && accountStillCurrent()) {
                getModelGroupStartBridge()?.attach(req.sessionId, resolved.modelGroupStart);
              }
              return startSession({
                ...createOpts,
                model: admitted.model,
                ...(admitted.providerId !== null ? { providerId: admitted.providerId } : {}),
                ...(admitted.effort ? { effort: admitted.effort } : {}),
              });
            }, assertAccount)
          : await startReusedSessionWithFallback();
      } catch (err) {
        // session 未建成: 若有预建 worktree 则回收(同 maker-ipc/register.ts
        // 的 shouldRecycleHandoffWorktreeOnFailure 判据), 防孤儿泄漏
        if (req.isNew && ports.getWorktree(req.sessionId)) {
          void ports.removeWorktree(req.sessionId).catch(() => undefined);
        }
        return await formatHookFailure(err);
      }

      // 项目资源漂移(会话中途新增 skill/extension):createSession 可能复用活实例,
      // 空闲时经 Maker 回收后重取 —— 再走一次同样的获取路径即得重建实例。
      // 两种失败分开:回收本身失败 → 旧实例大概率仍可用,原样投递(hook 轮次
      // 不因回收故障中断);回收成功(旧实例已关)后的重建失败必须上抛 —— 继续
      // 用已关闭实例只会把真实启动原因(如新增扩展导致 pi 启动失败)换成误导
      // 性的「会话已关闭」(2026-11-09 Greptile P2)。
      let driftedRecycled = false;
      if (session.agentKind !== 'acp') {
        try {
          driftedRecycled = await maker.recyclePiRuntimeIfResourcesDrifted(session);
        } catch {
          // 回收抛出时 Session 已停在 error(close 失败不回退),旧实例不可用 ——
          // 继续投递只会被 ensureActive 拒,必须走重建(Codex P2,2026-11-10)。
          driftedRecycled = session.getStatus() !== 'active';
        }
      }
      if (driftedRecycled) {
        try {
          session = req.isNew
            ? await openChannelSession(req.sessionId, newSessionRoute, (admitted) => {
                sessionProviderId = admitted.providerId;
                return startSession({
                  ...createOpts,
                  model: admitted.model,
                  ...(admitted.providerId !== null ? { providerId: admitted.providerId } : {}),
                  ...(admitted.effort !== undefined ? { effort: admitted.effort || undefined } : {}),
                });
              }, assertAccount)
            : await startReusedSessionWithFallback();
        } catch (err) {
          // session 未建成: 预建 worktree 同步回收(同上方新建失败路径), 防孤儿泄漏
          if (req.isNew && ports.getWorktree(req.sessionId)) {
            void ports.removeWorktree(req.sessionId).catch(() => undefined);
          }
          return await formatHookFailure(err);
        }
      }

      // 运行时来源注入(路由层经 session-provider-store 决定上游与钥匙)必须先于
      // 取消探针:新建任务的行已落库但 providerId 未写(DesktopSessionStorage.create
      // 不写、freezeSessionProviderAtStart 只写内存),取消早返回若跳过这里,应用重启
      // 后复用会读到空来源,改走默认供应商或因模型不可用而失败。
      // 新建显式 set(与 scheduler 4.4.2 的显式 providerId 分支同款); 复用走
      // hydrate —— 仅内存无条目时写入, 不覆盖运行中会话刚在聊天里切的更新值。
      // 插件引擎不走内置 session-provider-store，providerId 随 session/DB 行生效。
      if (session.agentKind !== 'acp') {
        if (req.isNew) {
          if (sessionProviderId && accountStillCurrent()) {
            setSessionProvider(session.id, sessionProviderId);
          }
        } else {
          hydrateSessionProvider(session.id, rowProviderId);
        }
      }

      // 取消探针:回收/重建是异步窗口,期间 task.cancel 的 abort 对旧实例无目标、
      // 对新实例未登记 —— 喊停后不得把消息投给新进程执行。此处尚未发送,提前以
      // error 收口;execute 收口会按取消账本把状态统一改写为 cancelled。
      if (req.isCancelRequested?.()) {
        return {
          status: 'error',
          finalText: '',
          errorMessage: imText('imBot.text.hook.run.cancelledBeforeRun'),
          durationMs: Date.now() - startedAt,
        };
      }

      /**
       * 拿到的可能是**进程里早就活着的那个实例**: maker.createSession 对已在
       * activeSessions 里的 id 直接返回它, 忽略上面传的 workingDir。侧边栏
       * "移动到项目"只改库里的行, 那个实例的 workDir 仍是它创建时的目录 ——
       * 于是 dispatcher 按库里的新目录过了映射校验, 真正执行却在旧目录。
       *
       * 这不是"校验到执行之间的窗口"(那条已在 PR #733 的风险段里声明接受),
       * 而是**持久错配**: 实例不换, 每次重试都一样, 直到会话自然关闭。所以这里
       * 必须拦 —— 判据是"真正要跑的这个目录此刻还在映射内吗", 由 dispatcher 注入
       * (它才查得到映射)。
       *
       * 刻意只判、不重建: 关掉再建会打断可能正用着它的桌面会话、触发 onClose 的
       * 附件与 worktree 清理, 前几轮实测这些后果比问题本身更重(PR #733 review)。
       * 目录仍在映射内的合法移动(A→B 都在映射里)不受影响: 那时判定通过, 这一轮
       * 继续在 A 跑, 与本 PR 之前的行为一致。
       *
       * **只对复用/接管路径生效**: 新会话的 id 是刚生成的, activeSessions 里不
       * 可能有, createSession 一定按传入的 workingDir 新建 —— 错配根本不存在。
       * 反倒是在这里拦下新会话会留垃圾: 那时 agent 已启动、session 行已插入、
       * 预建的 worktree 还注册着(回收只在 createSession 抛错时跑), 于是留下一个
       * 空会话 + 孤儿 worktree, 而渠道那边显示"没有执行"(同一轮 review 指出)。
       * 新建路径那一小段(execute 的映射收口 -> createSession)属于已声明接受的
       * 窗口, 见 PR #733 的风险段。
       */
      if (!req.isNew && req.isDirAuthorized && !req.isDirAuthorized(session.workDir)) {
        log.warn(
          `hook run aborted: live session ${req.sessionId} runs in a directory that is no longer in the workspace map`,
        );
        return fail(imText('imBot.text.hook.run.liveSessionDirUnmapped'));
      }

      // renderer 可见性: 不 wire 则消息不落库、UI 空白(scheduler Phase 6 老坑)
      readImRuntimePorts().sessionControl.wireSessionToIpcExternal(session);

      // hook 是无人值守 turn,交互必须走来源渠道卡片 + 有界超时。Session
      // listener 由中央 InteractionRouter 持有;这里只准备本 turn 的 handler,
      // 真正的 route 在 beforeProviderStart 屏障内登记。
      const ownInteractionIds = new Set<string>();
      /**
       * 待决交互各自的过程区状态行(requestId → notice, 插入序)。agent 可以并行发起
       * 多个权限请求, 任一个先收口都不能把共享的那一行清掉 —— 否则群里的进度消息又
       * 变回静止, 而其余交互还要等最长 30 分钟。收口后回落到剩余里最新那条。
       */
      const pendingInteractionNotices = new Map<string, string>();
      let interactionRouteLease: InteractionRouteLease | null = null;
      const headlessTurn = {
        closed: false,
        release: null as (() => void) | null,
      };
      const markHeadlessTurnDispatched = (): void => {
        // A failed/cancelled send may still report a late accept. Never
        // acquire a marker after the hook run has already finalized.
        if (headlessTurn.closed || headlessTurn.release) return;
        headlessTurn.release = ports.beginHeadlessGhostSetupTurn(session.id);
      };
      // 前向引用: 交互回调只在 turn 跑起来之后才可能被调用, 那时 observer 已就位。
      // 用它给过程区挂「等待授权」, 不新增任何渠道消息。
      let activeObserver: HookTurnObserver | null = null;
      const handleHookInteraction: InteractionHandler = async (ireq, sharedPermission) => {
        if (req.onInteraction) {
          const sendCard = req.onInteraction;
          const sendCancel = req.onInteractionCancel;
          // permission 与问答/计划卡同走 compose -> Slack 卡 -> 决策回流:
          // 非 bypass 会话(用户在 Slack 显式选了收紧档)的权限请求出三按钮卡,
          // 超时/收口安全默认拒绝(compose 的 defaultDecision)
          const composed = composeInteractionCard(ireq);
          if (!composed) {
            // 空问题等不可渲染的请求: 按 kind 安全默认就地自决
            if (ireq.kind === 'plan_review') {
              return {
                kind: 'plan_review',
                behavior: 'deny',
                reason: 'not_renderable',
                dismissed: true,
              };
            }
            if (ireq.kind === 'permission') {
              // 纯防御: compose 对 permission 恒出卡, 走到这里说明未来有人改了
              // compose —— 用户选了收紧档, 安全默认只能是拒绝
              return { kind: 'permission', behavior: 'deny', reason: 'not_renderable' };
            }
            return { kind: 'ask_user_question', answers: {} };
          }
          ownInteractionIds.add(ireq.requestId);
          // 等授权期间没有任何 agent 事件 —— 渠道那条进度消息会彻底静止, 而卡片
          // 可能根本不在这个会话里(Telegram 群里的授权卡改投宿主私聊)。挂一行状态,
          // 收口后摘掉; 全程只改已经在发的那条快照, 不新增群消息。
          pendingInteractionNotices.set(ireq.requestId, awaitingInteractionNotice(ireq.kind));
          activeObserver?.markInteractionBoundary();
          activeObserver?.setNotice(awaitingInteractionNotice(ireq.kind));
          try {
            const pendingDecision = registerHookInteraction({
              sharedPermission,
              interactionId: ireq.requestId,
              composed,
              onFallback: (reason) => sendCancel?.(ireq.requestId, reason),
            });
            sendCard({ interactionId: ireq.requestId, ...composed.card });
            const decision = await pendingDecision;
            ownInteractionIds.delete(ireq.requestId);
            return decision;
          } finally {
            pendingInteractionNotices.delete(ireq.requestId);
            // 仍有交互待决时保留状态行, 只有最后一个收口才摘掉。回落到**剩余里最新**
            // 那条 —— 与挂起时"新卡片覆盖状态行"同序(Map 保持插入序)。
            activeObserver?.setNotice([...pendingInteractionNotices.values()].at(-1) ?? null);
          }
        }
        if (ireq.kind === 'ask_user_question') {
          return { kind: 'ask_user_question', answers: {} };
        }
        if (ireq.kind === 'plan_review') {
          return {
            kind: 'plan_review',
            behavior: 'deny',
            reason: 'headless_interaction_unavailable',
            dismissed: true,
          };
        }
        return {
          kind: 'permission',
          behavior: 'deny',
          reason: 'headless_interaction_unavailable',
        };
      };
      /** 单次 attempt 结束时的资源回收（过载重试前复用，保留 headlessTurn.closed = false 以便下一轮重新登记）。 */
      let releaseFeishuCards: (() => void) | undefined;
      let releaseXCompanionScope: (() => void) | undefined;
      let activeHookTurnScope: (HookTurnScope & { inputClientId?: string }) | undefined;
      let hookUserMessagePersisted = false;
      const releaseAttemptResources = (): void => {
        releaseFeishuCards?.();
        releaseFeishuCards = undefined;
        releaseXCompanionScope?.();
        releaseXCompanionScope = undefined;
        activeHookTurnScope = undefined;
        headlessTurn.release?.();
        headlessTurn.release = null;
        interactionRouteLease?.release('hook_turn_terminal');
        interactionRouteLease = null;
        for (const iid of [...ownInteractionIds]) {
          cancelHookInteraction(iid, imText('imBot.text.hook.run.interactionExpired'));
        }
        ownInteractionIds.clear();
        // 收口后不再有待决交互: 先清空, 各 handler 的 finally 随后只会摘掉状态行。
        pendingInteractionNotices.clear();
        releaseTelegramGroupTurn();
        releaseGroupHistory();
      };
      /** turn 终态清扫: 永久关闭 headless marker + 释放全部本轮租约。幂等。 */
      const finalizeInteractions = (): void => {
        headlessTurn.closed = true;
        releaseAttemptResources();
      };
      // 新建会话广播 -> 侧边栏实时出现(复用/接管的会话本来就在列表里, 不用发)
      // 换了账号就不再补写(会落进新账号的库); 这一轮的出站本就按账号代次作废。
      if (req.isNew && accountStillCurrent()) {
        // hook 会话由用户消息(Slack / Telegram DM、群组或 topic)触发创建,
        // 与 IM 同语义(53b999601):
        // 广播前先落 userSendAt, 否则 renderer 重拉到 userSendAt=null && 0 消息的行
        // 会被 projectGrouping 草稿规则误判进「未分类」, 且之后没有事件再触发重归组。
        // 失败不阻断(onAccepted 还会 bump 一次兜底)。
        await ports.touchUserSendInDb(session.id).catch((err) => {
          log.warn(
            `hook touchUserSend failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
        // 来源落库也在广播前: DesktopSessionStorage.create 不写 provider_id,
        // 不补的话 renderer 重拉 / 冷 resume 的 hydrate funnel 读到的来源恒空
        // (issue #854)。失败仅 warn(helper 内部吞错), 运行时路由不受影响。
        // 每个 await 之后都可能换了账号: 每次补写与广播前就地复核, 账号变了就停下。
        if (sessionProviderId && accountStillCurrent()) {
          await ports.setSessionProviderIdInDb(session.id, sessionProviderId);
        }
        const newSessionSource = hookSessionSource(req.source?.im);
        if (newSessionSource !== null && accountStillCurrent()) {
          await ports.setSessionSourceInDb(session.id, newSessionSource);
        } else if (req.source?.im?.trim() && accountStillCurrent()) {
          await ports.setSessionImChannelInDb?.(session.id, req.source.im.trim());
        }
        if (accountStillCurrent()) await recordNewTaskDefaultRoute(session.id);
        if (accountStillCurrent()) ports.emitSessionCreated(session.id);
      }
      // worktree 场景补写 sessions.worktree_path(同 send_to_session 做法):
      // prepareHandoffWorktree 时 session 行不存在, worktreeStore.set 的 DB
      // 同步落空; session 行建好后补一次, 失败非致命(store 是 source of truth)。
      if (req.isNew && accountStillCurrent()) {
        const wtMeta = ports.getWorktree(session.id);
        if (wtMeta) {
          void ports.setWorktreePathInDb(session.id, wtMeta.path);
        }
      }

      // turn 收口监听 —— 语义抽在 turnObserver.ts, 与 watchContinuation 共用
      // 同一份实现(后台任务延迟定格、silent-stop 守卫、非终态 error 的重试
      // 提示、isFinal 的文本累积形态), 刻意不复制第二份: 这些细节改一处漏一处
      // 就会让"续跑接回渠道"那条路径静默落后于本路径。
      // tool_result 旁路收集的出站图片 absPath(收口时随 turn.end 附件外发)
      const extraImageAbsPaths: string[] = [];
      const allowedFileRoots = session.remoteHostId ? [] : [workingDir];
      const useTelegramProgressParity = req.source?.im === 'telegram';
      // 共享 presenter: 过载自动重试（含多账号池换号续跑）跨 attempt 保留已产出的
      // 过程区步骤与正文，并在重试退避窗内维持过程区状态行与耗时 ticker。
      const sharedPresenter = createTurnPresenter({
        mode: 'finalized-segments',
        renderCapabilities: EXTERNAL_IM_RENDER_CAPABILITIES,
        ...(req.onProgress ? { onProgress: req.onProgress } : {}),
        ...(useTelegramProgressParity ? { progressBodyMode: 'whole' as const } : {}),
      });
      if (
        startupSourceSwitchState.current &&
        setActivityNotice(
          sharedPresenter.activity,
          formatChannelSourceSwitchNotice(
            startupSourceSwitchState.current.sourceSwitch,
            startupSourceSwitchState.current.cause,
          ),
        )
      ) {
        sharedPresenter.ensureProgressTicker();
        sharedPresenter.scheduleProgress();
      }
      let turnTerminalNotified = false;
      const notifyTurnTerminalOnce = (): void => {
        if (turnTerminalNotified) return;
        turnTerminalNotified = true;
        try {
          req.onTurnTerminal?.();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          log.warn(`[hook-runner] onTurnTerminal failed: ${message}`);
        }
      };
      const attachAttemptObserver = (targetSession: typeof session): HookTurnObserver =>
        observeHookTurn(targetSession, {
          presenter: sharedPresenter,
          onTurnTerminal: () => notifyTurnTerminalOnce(),
          shouldDeferErrorTerminalNotify: (errorData, errorReason) =>
            isChannelOverloadError(errorData, errorReason) ||
            isChannelFallbackCandidateError(errorData, errorReason),
          ...(useTelegramProgressParity ? { flushProgressOnDone: true } : {}),
          onToolResult: (fullText) => {
            if (allowedFileRoots.length > 0) collectOutboundMedia(fullText, extraImageAbsPaths, log, req.source?.im);
          },
          onSilentStopSettled: (...args) => readImRuntimePorts().sessionControl.onSilentStopSettled(...args),
          log,
        });
      let observer = attachAttemptObserver(session);
      activeObserver = observer;

      // origin 标注见文件头注释(闭合联合下的 v1 取舍)。scheduleId 用稳定的
      // hook 连接标识 —— renderer/IM 只拿它做展示与分组, 不回查 schedule 表。
      const origin = {
        kind: 'scheduler',
        scheduleId: `hook:${req.origin.connectionId}`,
        scheduleName: `Hook · ${req.origin.connectionName}`,
        ...(req.source?.im ? { surface: 'im' as const } : {}),
      } as const;

      // 入站附件: 解码后图片/文件分流(server 2026-07 起全 MIME 转发) ->
      //   - 图片写入 cindy-media 媒体总仓(规则 25;不再通过 imageCacheStore
      //     切换): sendContent 用本地绝对 path 的 image block(maker 要 path
      //     而非 base64 / URL), 落库用 cindy-media:// URL(parseUserContent 只认
      //     {text,images:ImageRef[]} 形态, 裸 path 的 image block 会被忽略);
      //   - 其它受支持媒体(视频/音频/模型)同样写 cindy-media；agent 仍拿
      //     blob 的绝对路径，消息持久化只保存 cindy-media:// 地址；
      //   - 真正的非媒体文件写 hook 附件目录(userData/hook-attachments/<sessionId>/,
      //     文件名消毒 + 随机前缀防碰撞): sendContent 用 file block(cc/codex
      //     adapter 原生支持, 能否消费交给 agent), 落库 files:[{name,path}]
      //     让聊天记录渲染文件 chip。删会话时 sessions.ts 随 removeSessionRefs
      //     一起 rm -rf 该 sessionId 子目录。
      // 入站图没有草稿期,ingest 时直接挂 session-attachment 引用(等价老
      // lifecycle committed),删会话时随 removeSessionRefs 回收。
      const decoded =
        req.attachments && req.attachments.length > 0
          ? decodeAttachments(req.attachments, log)
          : { images: [], files: [], skipped: 0 };
      let inboundAttachmentFailures = decoded.skipped;
      const readOnlyAttachmentPaths: string[] = [];
      const imageBlocks: UserContentBlock[] = [];
      const imageRefs: Array<{ url: string; mimeType: string; originalName: string }> = [];
      for (const img of decoded.images) {
        try {
          const { url } = await ports.ingestMedia({
            buffer: img.bytes,
            mimeType: img.mimeType,
            refs: [
              {
                refKind: 'session-attachment',
                refId: session.id,
                originSessionId: session.id,
                originKind: 'user',
              },
            ],
          });
          const { absPath } = ports.resolveCindyMediaUrl(url);
          imageBlocks.push({ type: 'image', path: absPath, mimeType: img.mimeType });
          readOnlyAttachmentPaths.push(absPath);
          imageRefs.push({
            url,
            mimeType: img.mimeType,
            originalName: sanitizeAttachmentName(img.name ?? 'image'),
          });
        } catch (err) {
          inboundAttachmentFailures += 1;
          log.warn(
            `hook image ingest failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      const fileBlocks: UserContentBlock[] = [];
      const fileRefs: Array<{ name: string; path: string; mimeType?: string }> = [];
      const plainFiles: typeof decoded.files = [];
      for (const file of decoded.files) {
        const mimeType = file.mimeType.trim().toLowerCase().split(';', 1)[0] ?? '';
        if (!ports.isCindyMediaMime(mimeType)) {
          if (/^(?:image|audio|video|model)\//.test(mimeType)) {
            // Recognizable media may only be persisted through cindy-media.
            // Unsupported formats must fail explicitly, never fall through to
            // the feature-specific plain-file attachment directory.
            inboundAttachmentFailures += 1;
            log.warn(`hook media attachment skipped (unsupported cindy-media MIME ${mimeType})`);
          } else {
            plainFiles.push(file);
          }
          continue;
        }
        try {
          const { url } = await ports.ingestMedia({
            buffer: file.bytes,
            mimeType,
            refs: [
              {
                refKind: 'session-attachment',
                refId: session.id,
                originSessionId: session.id,
                originKind: 'user',
              },
            ],
          });
          const { absPath } = ports.resolveCindyMediaUrl(url);
          fileBlocks.push({ type: 'file', path: absPath, mimeType });
          readOnlyAttachmentPaths.push(absPath);
          const safeName = sanitizeAttachmentName(file.name);
          fileRefs.push({ name: safeName, path: url, mimeType });
        } catch (err) {
          inboundAttachmentFailures += 1;
          // Media must never fall back to a feature-specific cache (rule 25).
          log.warn(
            `hook media ingest failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (plainFiles.length > 0) {
        const attachRoot = ports.attachmentRoot();
        const attachDir = path.join(attachRoot, session.id);
        if (!attachDir.startsWith(attachRoot + path.sep)) {
          inboundAttachmentFailures += plainFiles.length;
          log.warn(
            `hook attachment dir escapes root (sessionId=${session.id}), skipping file attachments`,
          );
        } else
          try {
            await fs.mkdir(attachDir, { recursive: true });
            for (const file of plainFiles) {
              const safeName = sanitizeAttachmentName(file.name);
              const absPath = path.join(attachDir, `${randomUUID().slice(0, 8)}-${safeName}`);
              try {
                await fs.writeFile(absPath, file.bytes);
                fileBlocks.push({ type: 'file', path: absPath, mimeType: file.mimeType });
                readOnlyAttachmentPaths.push(absPath);
                fileRefs.push({ name: safeName, path: absPath, mimeType: file.mimeType });
              } catch (err) {
                inboundAttachmentFailures += 1;
                log.warn(
                  `hook file attachment write failed (${safeName}): ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
          } catch (err) {
            inboundAttachmentFailures += plainFiles.length;
            log.warn(
              `hook attachment dir create failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
      }
      const contextImageBlocks: UserContentBlock[] = [];
      for (const img of req.contextImages ?? []) {
        contextImageBlocks.push({ type: 'image', path: img.absPath, mimeType: img.mimeType });
        readOnlyAttachmentPaths.push(img.absPath);
      }
      // 渠道说明只进喂给 agent 的内容,不进落库的 userMessageContent ——
      // 渲染层展示的用户消息保持来源 IM 原话。逐 turn 追加固定文本,教模型
      // 用 xdt-file 引用回传文件而非误用 cindy_feishu_bot(规则 9,实踩背景
      // 见 outbound.ts 的常量注释)。
      // 只有 X 是公开回帖; 其它官方渠道交给伙伴时是用户与伙伴的私聊 / 群, 不加这条。
      const publicCompanionNote = req.companionBotId && req.source?.im === 'x'
        ? '\n[渠道说明] 本轮是用户通过官方 X 账号绑定发起的公开提问，最终回答将公开回帖。请勿公开伙伴记忆或工作目录中的私人信息。回复由当前 X 通道投递，不要另用 X Manager 发帖。'
        : '';
      const promptWithNote = `${req.prompt}\n\n${buildHookPromptNote(req.source?.im)}${publicCompanionNote}`;
      let replacementHandoff: string | null = null;
      if (req.isNew && req.replacementOfSessionId && req.source?.im === 'slack') {
        try {
          const previousMessages = await readImRuntimePorts().enqueueDurableWrite(
            session.id,
            `hook-replacement-handoff:${req.replacementOfSessionId}`,
            () => listMessagesForAgentHandoff(req.replacementOfSessionId!, 400),
          );
          let handoffMessages: typeof previousMessages;
          if (previousMessages.length > 0) {
            const hasFirstUserMessage = previousMessages.some(
              (m, i) => i === 0 && m.role === 'user',
            );
            if (!hasFirstUserMessage && req.replacementPrompt) {
              handoffMessages = [
                {
                  clientId: 'hook-replacement-memory',
                  role: 'user',
                  content: req.replacementPrompt,
                  createdAt: previousMessages[0].createdAt - 1,
                  agentMeta: null,
                  toolUseId: null,
                },
                ...previousMessages,
              ];
            } else {
              handoffMessages = previousMessages;
            }
          } else {
            const sessionRow = await getSessionRowSnapshotStrict(
              req.replacementOfSessionId,
            );
            const sessionPersistedAndCleared = sessionRow !== null;
            if (!sessionPersistedAndCleared && req.replacementPrompt) {
              handoffMessages = [
                {
                  clientId: 'hook-replacement-memory',
                  role: 'user',
                  content: req.replacementPrompt,
                  createdAt: startedAt,
                  agentMeta: null,
                  toolUseId: null,
                },
              ];
            } else {
              handoffMessages = [];
            }
          }
          if (handoffMessages.length > 0) {
            replacementHandoff = buildHandoffText(handoffMessages, {
              fromLabel: 'Cindy',
              toLabel: 'Cindy',
            });
          }
        } catch (err) {
          if (req.replacementPrompt) {
            replacementHandoff = buildHandoffText(
              [
                {
                  role: 'user',
                  content: req.replacementPrompt,
                  createdAt: startedAt,
                },
              ],
              { fromLabel: 'Cindy', toLabel: 'Cindy' },
            );
          }
          log.warn(
            `hook replacement history unavailable; ${
              replacementHandoff ? 'using in-memory dispatch context' : 'continuing without handoff'
            }: ${err instanceof Error ? err.name : 'unknown-error'}`,
          );
        }
      }
      const sendContentBase =
        imageBlocks.length > 0 || fileBlocks.length > 0 || contextImageBlocks.length > 0
          ? [
              { type: 'text' as const, text: promptWithNote },
              ...imageBlocks,
              ...fileBlocks,
              ...contextImageBlocks,
            ]
          : promptWithNote;
      const sendContent = replacementHandoff
        ? (prependHandoffToUserMessage(
            { type: 'user', content: sendContentBase },
            replacementHandoff,
          ) as UserMessage).content
        : sendContentBase;
      // 落库形态: 有附件用 {text, images, files} 对象(createMessage safeStringify
      // 存 JSON, 读回 parseUserContent 提取 images/files); 无附件纯文本 string。
      const userText = req.userText ?? req.source?.userText ?? req.prompt;
      const userMessageContent =
        imageRefs.length > 0 || fileRefs.length > 0
          ? { text: userText, images: imageRefs, files: fileRefs }
          : userText;

      const turnChangeAnchorClientId = randomUUID();
      let turnChangeSetStarted = false;
      const trustedChannelOrigin = mainOwnedChannelOrigin(req.source?.im);
      const ownerHookSource = ownerAuthenticatedHookSource(req.source?.im);
      // Same projection as personal IM: the server-stamped reply target (captured before
      // display bounding) and the attachments actually delivered, never parsed from the prompt.
      const autoReviewReferences = trustedChannelOrigin
        ? hookAutoReviewReferences(
            req.autoReviewReplyTarget,
            {
              images: imageRefs.length,
              files: fileRefs.length,
            },
            readOnlyAttachmentPaths,
          )
        : undefined;
      const bindAttemptProviderHooks = (): void => {
        if (req.source?.im === 'feishu') releaseFeishuCards = beginOfficialCardTurn(session.id, session.instanceId, req.feishuCardCaller);
        if (req.onRuntimeRecovery) bindRuntimeRecoveryNotice(session, async (text) => {
          if (readImRuntimePorts().maker().getSession(session.id) !== session) return false;
          return req.onRuntimeRecovery!(text);
        }, log);
        // 代输入: the same independent channel send carries the fixed pointer.
        if (req.onRuntimeRecovery) bindInputHandoffChannelNotice(session, async (text) => {
          if (readImRuntimePorts().maker().getSession(session.id) !== session) return false;
          return req.onRuntimeRecovery!(text);
        });
        if (req.groupHistoryAccess) {
          releaseGroupHistoryAccess = beginGroupHistoryAccess({
            sessionId: session.id,
            sessionInstanceId: session.instanceId,
            scope: req.groupHistoryAccess,
          });
        }
        if (req.companionBotId && req.source?.im === 'x') {
          releaseXCompanionScope = beginChannelToolScope({
            sessionId: session.id, sessionInstanceId: session.instanceId,
            scope: { channel: 'x', botId: req.companionBotId, companion: true,
              chatId: req.origin.externalKey, laneUserId: req.origin.externalKey,
              chatKind: 'group', requesterIsOwner: true },
          });
        } else if (ownerHookSource && session.instanceId && req.origin.externalKey.trim()) {
          activeHookTurnScope = {
            channel: 'hook',
            hookSource: ownerHookSource,
            botId: req.origin.connectionId,
            laneUserId: req.origin.externalKey,
            chatId: req.origin.externalKey,
            // Slack channel threads share the 'dm' lane kind; only DM keys (also pre-prefix `dm:`) are private chats.
            chatKind: req.laneKind === 'group'
              || (ownerHookSource === 'slack' && !/^(?:(?:team-)?slack:)?dm:/.test(req.origin.externalKey)) ? 'group' : 'direct',
            requesterIsOwner: true,
            companion: Boolean(req.companionBotId),
            ...(hookUserMessagePersisted ? { inputClientId: turnChangeAnchorClientId } : {}),
          };
          releaseXCompanionScope = beginChannelToolScope({
            sessionId: session.id,
            sessionInstanceId: session.instanceId,
            scope: activeHookTurnScope,
          });
        }
        const routeOrigin: RoutedTurnOrigin =
          req.source?.im === 'slack'
            ? { kind: 'im', channel: 'slack' }
            : { kind: 'hook', source: req.source?.im ?? 'unknown' };
        interactionRouteLease = beginInteractionRoute(session, {
          route: {
            sessionId: session.id,
            turnId: randomUUID(),
            origin: routeOrigin,
            interactionSurface: req.onInteraction ? 'channel-card' : 'headless',
            ...(req.onQuestion ? {
              questionTimeoutMs: HOOK_INTERACTION_TIMEOUT_MS,
              presentQuestion: async (question, controls) => {
                if (question.delivery !== 'async') {
                  pendingInteractionNotices.set(question.requestId, awaitingInteractionNotice(question.kind));
                  activeObserver?.markInteractionBoundary();
                  activeObserver?.setNotice(awaitingInteractionNotice(question.kind));
                  void controls.settled.finally(() => {
                    pendingInteractionNotices.delete(question.requestId);
                    activeObserver?.setNotice([...pendingInteractionNotices.values()].at(-1) ?? null);
                  }).catch(() => undefined);
                }
                const send = req.sendQuestionReply;
                if (question.delivery === 'async' && send && req.source?.im === 'feishu') {
                  const questionSession = session;
                  const owner = getCurrentDbClientSnapshot();
                  const activate = (instance: object, clientId: string = randomUUID()) => instance === questionSession
                    ? observeOfficialFeishuReply(questionSession.id, final => send(final, createHash('sha256').update(clientId).digest('hex')), owner)(instance)
                    : undefined;
                  const answerOrigin = channelQuestionAnswerOrigin(origin, activate);
                  await req.onQuestion!(question, { ...controls, answer(decision) {
                    controls.answer(decision, { origin: answerOrigin, onDispatching: () => activate(questionSession) });
                  } });
                } else {
                  await req.onQuestion!(question, controls);
                }
              },
            } : {}),
            sourceDescription: describeInteractionSource({
              channelName: req.source?.im ?? req.origin.connectionName,
              chatId: req.source?.channelName ?? req.title ?? req.source?.im ?? 'IM',
              text: req.userText ?? req.source?.userText ?? '',
              interactionSource: {
                senderName: req.source?.threadContext?.find((message) =>
                  message.messageId === req.source?.triggerMessageId && !!message.messageId)?.author,
                ...(() => {
                  const lane = groupLaneOf(req.origin.externalKey);
                  const id = req.source?.triggerMessageId;
                  return lane && /^-100\d+$/.test(lane.chatId) && id && /^\d+$/.test(id)
                    ? { messageUrl: `https://t.me/c/${lane.chatId.slice(4)}/${id}`,
                        ...(lane.threadId ? { threadName: lane.threadId } : {}) }
                    : {};
                })(),
              },
            }),
          },
          handle: handleHookInteraction,
          onCancel: (requestId) => {
            ownInteractionIds.delete(requestId);
            return cancelHookInteraction(requestId, imText('imBot.text.hook.run.interactionExpired'));
          },
        });
      };

      try {
        const hasImages = imageBlocks.length > 0 || contextImageBlocks.length > 0;
        let userMessagePersisted = false;
        let pendingStartupFailure: { errorData: unknown; errorReason?: string | null; errorMessage: string } | null = null;
        const buildHookStartupRejectionData = (
          rejectedOutcome: { reason: string; diagnostic?: string; upstreamStatus?: number },
        ) => ({
          reason: rejectedOutcome.reason,
          message: rejectedOutcome.diagnostic ?? rejectedOutcome.reason,
          ...(rejectedOutcome.upstreamStatus !== undefined ? { errorStatus: rejectedOutcome.upstreamStatus } : {}),
        });
        const persistHookUserMessage = async (): Promise<void> => {
          if (userMessagePersisted) return;
          readImRuntimePorts().sessionControl.noteSilentStopUserSend(session.id);
          readImRuntimePorts().sessionControl.startSessionRuntimeFallbackTurn?.(session.id);
          await ports.createMessage(session.id, {
            clientId: turnChangeAnchorClientId,
            role: 'user',
            content: userMessageContent,
            agentMeta: {
              origin,
              ...(ownerHookSource ? { autoReviewUserText: userText, delivery: 'turn' as const } : {}),
              ...(req.source
                ? {
                    hookSource: {
                      ...req.source,
                      ...(req.source.userText !== undefined ? { contentFormat: 'user-text' } : {}),
                      // New messages only persist producer-supplied context.
                      // Legacy prompt projection belongs to the read path.
                      contextSnapshot: req.contextSnapshot ?? {},
                    },
                  }
                : {}),
            },
          });
          userMessagePersisted = true;
          hookUserMessagePersisted = true;
          if (activeHookTurnScope) activeHookTurnScope.inputClientId = turnChangeAnchorClientId;
          getModelGroupStartBridge()?.dispatched(session.id, turnChangeAnchorClientId);
        };
        try {
          const pendingHandoff = await readImRuntimePorts().pendingHandoff.peek(session.id);
          const withHandoff: UserMessage = pendingHandoff
            ? (prependHandoffToUserMessage(
                { type: 'user', content: sendContent },
                pendingHandoff,
              ) as UserMessage)
            : { type: 'user', content: sendContent };
          const planReconcileNote = req.source?.im ? await (async () => {
            try {
              const rows = await readImRuntimePorts().enqueueDurableWrite(session.id, `plan-reconcile-read:${session.id}`, () =>
                listMessagesForAgentHandoff(session.id, 1000),
              );
              const summary = summarizeOpenPlan(rows);
              return summary ? buildPlanReconcileNote(summary) : null;
            } catch {
              return null;
            }
          })() : null;
          const withPlanReconcile: UserMessage = planReconcileNote
            ? (prependNoteToWireUserMessage(withHandoff, planReconcileNote) as UserMessage)
            : withHandoff;
          // 目标状态说明:与 makerSendTransaction 同语义,读库失败静默跳过。
          const goalInactiveNote = await readImRuntimePorts().enqueueDurableWrite(session.id, `goal-inactive-read:${session.id}`, () =>
            peekGoalInactiveNote(session.id),
          ).catch(() => null);
          const outgoingMessage: UserMessage = goalInactiveNote
            ? (prependNoteToWireUserMessage(withPlanReconcile, goalInactiveNote) as UserMessage)
            : withPlanReconcile;
          // 新任务从入口起绑定账号: 建行后的补写、附件与上下文准备期间换了账号, 就终止这次
          // 派发(下面的 catch 统一收尾并回失败), 不让迟到的 send 在 teardown 之后重新启动
          // 旧账号的请求。
          assertAccount?.();
          if (req.isNew && readImRuntimePorts().prepareDirectTurn) {
            currentReleaseSendLock = await readImRuntimePorts().sessionControl.acquirePendingAgentSwitchForDirectSend(
              session.id,
              undefined,
              undefined,
              undefined,
              hasImages ? { hasImages: true } : undefined,
            );
            assertAccount?.();
          }
          const readHookAutoReviewHistory = readImRuntimePorts().readAutoReviewHistory;
          const outcome = await sendHookTurn(session, outgoingMessage, req.origin.connectionId, {
            origin,
            planMode: false,
            ...(trustedChannelOrigin
              ? {
                  [MAIN_OWNED_SEND_CONTEXT]: {
                    origin: trustedChannelOrigin,
                    // Slack/X thread prompts may already contain Main-owned
                    // context decoration. The server-provided userText is the
                    // clean channel message used for deterministic managed Pi
                    // package commands; only older servers that omit the field
                    // fall back to the decorated prompt.
                    rawChannelText: userText,
                    ...(autoReviewReferences ? { autoReviewReferences } : {}),
                  },
                }
              : {}),
            ...(ownerHookSource && readHookAutoReviewHistory
              ? {
                  resolveAutoReviewUserIntent: async () => {
                    const history = await readHookAutoReviewHistory(session.id).catch(() => []);
                    return restoreAutoReviewUserIntent(history, {
                      clientId: turnChangeAnchorClientId,
                      content: typeof userMessageContent === 'string' ? { text: userMessageContent } : userMessageContent,
                      authoredText: userText,
                    });
                  },
                }
              : {}),
            afterTurnReserved: () => {
              // 只取 lease, 不动权限档(用户配的就是最终档)。取在预约之后:
              // 忙的 Desktop 轮次已在 send 预约阶段被拒, 轮到这里就是本轮的世界。
              if (isOfficialGroupTurn) {
                releaseTelegramGroupTurnLease ??= session.acquireTurnLease();
              }
            },
            beforeProviderStart: bindAttemptProviderHooks,
            onAccepted: async () => {
              // Admission may wait behind a user-driven Desktop turn. Only this
              // accepted hook turn is headless; preparation and queue wait are
              // still part of the unrelated interactive turn.
              markHeadlessTurnDispatched();
              assertAccount?.();
              refineHookTaskTitle(req, req.userText?.trim() || req.source?.userText?.trim() || '');
              // send 被接受才落 user 消息(与 scheduler 同序: 不让 agent 在
              // "消息没存下"的情况下空跑); 失败即整体失败
              // agentMeta 形状受 CcMeta 约束, 只放 origin(scheduleId 已携带
              // hook 连接标识); lane key 含 IM 用户/聊天标识，不写日志
              // content 落 {text, images} 形态: 有图时 images 为 xdt-image:// URL
              // (桌面端聊天记录据此渲染出图片; parseUserContent 只认这种形态,
              // 裸 path 的 image block 会被忽略), 无图为纯文本 string。
              await persistHookUserMessage();
              await readImRuntimePorts().sessionControl.beginTurnChangeSetAtDispatch(session, turnChangeAnchorClientId);
              turnChangeSetStarted = true;
              // 每次被接受的 IM 消息都是一次用户发送: bump userSendAt 让排序
              // 时间轴与桌面端 sendMessage 口径一致, sessions:patched 广播顺带把
              // 复用/接管会话即时重排序(新建路径已在广播前落过, 这里更新为实际
              // 发送时刻)。失败不影响 turn 本身。
              void ports.touchUserSendInDb(session.id).catch(() => undefined);
            },
          });
          if (pendingHandoff && outcome.dispatched) {
            readImRuntimePorts().pendingHandoff.consume(session.id);
          }
          if (!outcome.dispatched) {
            if (turnChangeSetStarted) clearPendingTurnChangeSets(session.id);
            observer.stop();
            const startupErrData = buildHookStartupRejectionData(outcome);
            if (
              readImRuntimePorts().sessionControl.tryChannelModelGroupOverloadFallback &&
              isChannelFallbackCandidateError(startupErrData, outcome.reason)
            ) {
              pendingStartupFailure = {
                errorData: startupErrData,
                errorReason: outcome.reason,
                errorMessage: `send not dispatched: ${outcome.reason}`,
              };
            } else {
              return await formatHookFailure(startupErrData, outcome.reason, `send not dispatched: ${outcome.reason}`);
            }
          }
          if (!pendingStartupFailure) {
            // 与个人 IM turnRunner 的 route-resolved 时机一致：只有 provider 已
            // 实际接受本次 send 后才执行 durable 群游标提交。回调失败不能反转
            // 已受理 turn；旧游标会让下次最多重复携带，而不会永久跳过消息。
            try {
              await req.onProviderAccepted?.();
            } catch (err) {
              log.warn(
                `provider-accepted callback failed for session=${session.id.slice(-8)}: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
            }
          }
        } catch (err) {
          if (turnChangeSetStarted) clearPendingTurnChangeSets(session.id);
          observer.stop();
          const errMsg = err instanceof Error ? err.message : String(err);
          if (
            readImRuntimePorts().sessionControl.tryChannelModelGroupOverloadFallback &&
            isChannelFallbackCandidateError(err)
          ) {
            pendingStartupFailure = { errorData: err, errorMessage: errMsg };
          } else {
            return await formatHookFailure(err, undefined, errMsg);
          }
        } finally {
          // 与个人 IM 一样，锁只保护切换到 send 完成，不跨整轮等待。
          releaseCurrentSendLock();
        }

        // turn 不设时长上限(见常量注释): 收口全靠 observer, 兜底在 maker-core
        // 的 turn stall 看门狗。上游过载、限额、欠费、鉴权失败、模型不可用、瞬态错误或首派被拒时，
        // 结合同池换号、智能路由（model-groups.md §4.1）与伙伴备用链做有界自动重试或换源续跑。
        let sameSourceRetryAttempt = 0;
        let totalOverloadAttempts = startupFallbackAttempts;
        let hadAnyOutput = false;
        let forceContinuation = false;
        while (true) {
          let err: unknown;
          let errData: unknown;
          let errReason: string | null | undefined;
          let fromStartupFailure = false;
          if (pendingStartupFailure) {
            fromStartupFailure = true;
            errData = pendingStartupFailure.errorData;
            errReason = pendingStartupFailure.errorReason;
            err = new Error(pendingStartupFailure.errorMessage);
            pendingStartupFailure = null;
          } else {
            try {
              await observer.finished;
              break;
            } catch (caught) {
              observer.stop();
              hadAnyOutput = hadAnyOutput || observer.hasOutput;
              err = caught;
              errData = observer.errorData;
              errReason = observer.errorReason;
            }
          }
          const failTerminally = async (): Promise<HookRunOutcome> => {
            if (!fromStartupFailure || userMessagePersisted) notifyTurnTerminalOnce();
            const collected = !fromStartupFailure && errReason === 'output-limit'
              ? await collectOutboundForFinalText(
                ports,
                session.id, turnTextsFor(observer), extraImageAbsPaths, allowedFileRoots, log, req.source?.im, req.relayXVideo,
              )
              : { finalText: '' };
            const outcome = await formatHookFailure(
              errData,
              errReason,
              err instanceof Error ? err.message : String(err),
              err,
            );
            return { ...outcome, ...collected };
          };
          const activeSessionControl = readImRuntimePorts().sessionControl;
          const canEvaluateRecovery = !req.isCancelRequested?.() && accountStillCurrent();
          const [canSwitch, modelGroupAutoSwitch, botFallback] = canEvaluateRecovery
            ? await Promise.all([
                fromStartupFailure
                  ? Promise.resolve(false)
                  : activeSessionControl.canSwitchTaskAccount(req.sessionId).catch(() => false),
                activeSessionControl.canUseModelGroupOverloadFallback
                  ? activeSessionControl.canUseModelGroupOverloadFallback(req.sessionId).catch(() => false)
                  : Promise.resolve(false),
                activeSessionControl.canUseBotRuntimeFallback
                  ? activeSessionControl.canUseBotRuntimeFallback(req.sessionId).catch(() => false)
                  : Promise.resolve(false),
              ])
            : [false, false, false];
          const recovery = canEvaluateRecovery && !req.isCancelRequested?.() && accountStillCurrent()
            ? decideChannelFallbackRecovery({
                errorData: errData,
                errorReason: errReason,
                sameSourceAttempt: sameSourceRetryAttempt,
                totalAttempt: totalOverloadAttempts,
                hasOutput: hadAnyOutput,
                hadInTurnOverloadRetry: observer.hadOverloadRetryNotice,
                canSwitchAccount: canSwitch,
                modelGroupAutoSwitch,
                botFallback,
                fromStartupFailure,
              })
            : { action: 'stop' as const };
          if (recovery.action === 'stop') {
            return await failTerminally();
          }
          forceContinuation = forceContinuation || recovery.forceContinuation;
          const useContinuationPrompt = hadAnyOutput || forceContinuation;
          releaseAttemptResources();
          let sourceSwitch: { from: string; to: string } | undefined;
          let switchCause: ModelGroupSwitchCause = 'overload';
          let recoveryMaxAttempts: number;
          if (setActivityNotice(sharedPresenter.activity, formatChannelRecoveryNotice(recovery, errData))) {
            sharedPresenter.ensureProgressTicker();
            sharedPresenter.scheduleProgress();
          }
          if (recovery.action === 'switch-model-group') {
            totalOverloadAttempts += 1;
            recoveryMaxAttempts = recovery.maxTotalAttempts;
            switchCause = recovery.cause;
            log.warn(
              `hook turn switching Smart Routing/companion source (session=${session.id.slice(-8)}, cause=${recovery.cause}, totalAttempt=${totalOverloadAttempts}/${recovery.maxTotalAttempts}, hasOutput=${hadAnyOutput})`,
            );
            // 必须在获取 send 锁前执行：maybeApplySessionRuntimeFallback 内部会获取 send 锁。
            const fallbackResult = activeSessionControl.tryChannelModelGroupOverloadFallback
              ? await activeSessionControl.tryChannelModelGroupOverloadFallback(req.sessionId, {
                  hasImages,
                  ...(!useContinuationPrompt && userMessagePersisted ? { retryClientId: turnChangeAnchorClientId } : {}),
                  ...(recovery.accountUnavailable ? { accountUnavailable: true } : {}),
                  ...(recovery.locationUnavailable ? { locationUnavailable: true } : {}),
                  ...(recovery.providerGroupExhausted ? { providerGroupExhausted: true } : {}),
                  ...(recovery.cause !== 'overload' ? { fallbackReason: recovery.cause } : {}),
                  ...(recovery.allowBotFallback ? { allowBotFallback: true } : {}),
                  isCurrent: () =>
                    !req.isCancelRequested?.() && accountStillCurrent() && req.cancelSignal?.aborted !== true,
                })
              : { outcome: 'unchanged' as const };
            if (req.isCancelRequested?.() || !accountStillCurrent()) {
              if (!fromStartupFailure) notifyTurnTerminalOnce();
              return fail(
                req.isCancelRequested?.()
                  ? imText('imBot.text.hook.run.cancelledBeforeRun')
                  : (err instanceof Error ? err.message : String(err)),
                '',
                errReason ?? undefined,
              );
            }
            if (fallbackResult.outcome !== 'switched') {
              log.warn(
                `hook Smart Routing/companion switch did not switch (session=${session.id.slice(-8)}, outcome=${fallbackResult.outcome})`,
              );
              return await failTerminally();
            }
            sameSourceRetryAttempt = 0;
            sourceSwitch = fallbackResult.sourceSwitch;
            if (setActivityNotice(sharedPresenter.activity, formatChannelSourceSwitchNotice(sourceSwitch, recovery.cause))) {
              sharedPresenter.ensureProgressTicker();
              sharedPresenter.scheduleProgress();
            }
          } else {
            sameSourceRetryAttempt = recovery.attempt;
            totalOverloadAttempts += 1;
            recoveryMaxAttempts = recovery.maxAttempts;
            const delayMs = recovery.delayMs;
            log.warn(
              `hook turn hit retryable upstream error; retrying (session=${session.id.slice(-8)}, attempt=${recovery.attempt}/${recovery.maxAttempts}, hasOutput=${hadAnyOutput}, canSwitchAccount=${canSwitch}, delayMs=${delayMs})`,
            );
            await new Promise<void>((resolve) => {
              const shouldStop = (): boolean =>
                Boolean(req.isCancelRequested?.()) || !accountStillCurrent() || req.cancelSignal?.aborted === true;
              if (shouldStop()) {
                resolve();
                return;
              }
              let settled = false;
              let timer: ReturnType<typeof setTimeout> | null = null;
              let poll: ReturnType<typeof setInterval> | null = null;
              const finish = (): void => {
                if (settled) return;
                settled = true;
                if (timer !== null) clearTimeout(timer);
                if (poll !== null) clearInterval(poll);
                req.cancelSignal?.removeEventListener('abort', finish);
                resolve();
              };
              req.cancelSignal?.addEventListener('abort', finish, { once: true });
              timer = setTimeout(finish, delayMs);
              timer.unref?.();
              // 兼容未传 cancelSignal 的调用方以及账号切换边界，无需等完整个退避窗口。
              poll = setInterval(() => {
                if (shouldStop()) finish();
              }, 200);
              poll.unref?.();
            });
            if (req.isCancelRequested?.() || !accountStillCurrent()) {
              notifyTurnTerminalOnce();
              return fail(
                req.isCancelRequested?.()
                  ? imText('imBot.text.hook.run.cancelledBeforeRun')
                  : (err instanceof Error ? err.message : String(err)),
                '',
                errReason ?? undefined,
              );
            }
          }
          let releaseRetryLock = (): void => {};
          let retryTurnChangeSetStarted = false;
          try {
            const directSendLockOptions = {
              ...(hasImages ? { hasImages: true } : {}),
              ...(recovery.action === 'retry-same-source' ? { skipPrepareUnhealthySession: true } : {}),
            };
            releaseRetryLock = await readImRuntimePorts().sessionControl.acquirePendingAgentSwitchForDirectSend(
              req.sessionId,
              undefined,
              undefined,
              undefined,
              Object.keys(directSendLockOptions).length > 0 ? directSendLockOptions : undefined,
            );
              let retryHandoff: string | undefined;
              const retryOption = !useContinuationPrompt
                ? {
                    userClientId: turnChangeAnchorClientId,
                    onHandoff: (_full: string, forRetry: string) => { retryHandoff = forRetry; },
                  }
                : undefined;
              const preparedUnhealthy = recovery.action === 'retry-same-source'
                ? await readImRuntimePorts().sessionControl.prepareUnhealthySessionForSend(req.sessionId, retryOption)
                : false;
              if (recovery.action === 'retry-same-source' && recovery.requireAccountSwitch && !preparedUnhealthy) {
                log.warn(
                  `hook account-switch retry aborted: replacement account no longer available (session=${session.id.slice(-8)})`,
                );
                releaseRetryLock();
                releaseRetryLock = (): void => {};
                return await failTerminally();
              }
              const needsRouteRefresh = recovery.action === 'switch-model-group' || preparedUnhealthy;
              if (needsRouteRefresh) {
                await refreshCreateOptsFromRecoveredRow(recovery.action === 'switch-model-group');
              }
              if (req.isCancelRequested?.()) {
                notifyTurnTerminalOnce();
                return fail(imText('imBot.text.hook.run.cancelledBeforeRun'), '', observer.errorReason);
              }
              session = await startSession(createOpts);
              if (session.agentKind !== 'acp') {
                if (recovery.action === 'switch-model-group' || preparedUnhealthy) {
                  setSessionProvider(session.id, sessionProviderId);
                } else {
                  hydrateSessionProvider(session.id, sessionProviderId);
                }
              }
              if (!req.isNew && req.isDirAuthorized && !req.isDirAuthorized(session.workDir)) {
                log.warn(
                  `hook overload retry aborted: live session ${req.sessionId} runs in a directory that is no longer in the workspace map`,
                );
                notifyTurnTerminalOnce();
                return fail(imText('imBot.text.hook.run.liveSessionDirUnmapped'));
              }
              readImRuntimePorts().sessionControl.wireSessionToIpcExternal(session);
              observer = attachAttemptObserver(session);
              activeObserver = observer;

              const retryPendingHandoff = await readImRuntimePorts().pendingHandoff.peek(
                session.id,
                !useContinuationPrompt ? turnChangeAnchorClientId : undefined,
              );
              const effectiveHandoff = retryHandoff ?? retryPendingHandoff;
              const retryBaseContent = useContinuationPrompt ? CONTINUE_AFTER_ERROR_PROMPT : sendContent;
              const retryMessage: UserMessage = effectiveHandoff
                ? (prependHandoffToUserMessage(
                    { type: 'user', content: retryBaseContent },
                    effectiveHandoff,
                  ) as UserMessage)
                : { type: 'user', content: retryBaseContent };
              assertAccount?.();
              const retryClientId = randomUUID();
              const readHookRetryAutoReviewHistory = readImRuntimePorts().readAutoReviewHistory;
              const retryOutcome = await sendHookTurn(session, retryMessage, req.origin.connectionId, {
                origin,
                planMode: false,
                ...(trustedChannelOrigin
                  ? {
                      [MAIN_OWNED_SEND_CONTEXT]: {
                        origin: trustedChannelOrigin,
                        rawChannelText: useContinuationPrompt ? CONTINUE_AFTER_ERROR_PROMPT : userText,
                        ...(autoReviewReferences ? { autoReviewReferences } : {}),
                      },
                    }
                  : {}),
                ...(ownerHookSource && readHookRetryAutoReviewHistory
                  ? {
                      resolveAutoReviewUserIntent: async () => {
                        const history = await readHookRetryAutoReviewHistory(session.id).catch(() => []);
                        if (useContinuationPrompt) return restoreAutoReviewUserIntent(history);
                        return restoreAutoReviewUserIntent(history, {
                          clientId: turnChangeAnchorClientId,
                          content: typeof userMessageContent === 'string' ? { text: userMessageContent } : userMessageContent,
                          authoredText: userText,
                        });
                      },
                    }
                  : {}),
                afterTurnReserved: () => {
                  if (isOfficialGroupTurn) {
                    releaseTelegramGroupTurnLease ??= session.acquireTurnLease();
                  }
                },
                beforeProviderStart: bindAttemptProviderHooks,
                onAccepted: async () => {
                  markHeadlessTurnDispatched();
                  assertAccount?.();
                  if (!userMessagePersisted) {
                    refineHookTaskTitle(req, req.userText?.trim() || req.source?.userText?.trim() || '');
                    await persistHookUserMessage();
                    void ports.touchUserSendInDb(session.id).catch(() => undefined);
                  } else if (useContinuationPrompt) {
                    await ports.createMessage(session.id, {
                      clientId: retryClientId,
                      role: 'user',
                      content: CONTINUE_AFTER_ERROR_PROMPT,
                      agentMeta: {
                        origin,
                        autoResume: true,
                        ...(sourceSwitch
                          ? {
                              autoResumeInfo: {
                                reason: UPSTREAM_OVERLOAD_REASON,
                                attempt: totalOverloadAttempts,
                                maxAttempts: recoveryMaxAttempts,
                                sessionTotal: totalOverloadAttempts,
                                agentSwitch: {
                                  from: sourceSwitch.from,
                                  to: sourceSwitch.to,
                                  cause: switchCause,
                                },
                              },
                            }
                          : {}),
                      },
                    });
                  }
                  await readImRuntimePorts().sessionControl.beginTurnChangeSetAtDispatch(
                    session,
                    useContinuationPrompt ? retryClientId : turnChangeAnchorClientId,
                  );
                  retryTurnChangeSetStarted = true;
                },
              });
              if (retryPendingHandoff && retryOutcome.dispatched) {
                readImRuntimePorts().pendingHandoff.consume(session.id);
              }
              if (!retryOutcome.dispatched) {
                if (retryTurnChangeSetStarted) clearPendingTurnChangeSets(session.id);
                observer.stop();
                const retryStartupErrData = buildHookStartupRejectionData(retryOutcome);
                if (
                  readImRuntimePorts().sessionControl.tryChannelModelGroupOverloadFallback &&
                  isChannelFallbackCandidateError(retryStartupErrData, retryOutcome.reason)
                ) {
                  pendingStartupFailure = {
                    errorData: retryStartupErrData,
                    errorReason: retryOutcome.reason,
                    errorMessage: `send not dispatched: ${retryOutcome.reason}`,
                  };
                  continue;
                }
                notifyTurnTerminalOnce();
                return fail(subscriptionAccountErrorNotice(retryStartupErrData) ?? `send not dispatched: ${retryOutcome.reason}`);
              }
              if (fromStartupFailure) {
                try {
                  await req.onProviderAccepted?.();
                } catch (acceptedErr) {
                  log.warn(
                    `provider-accepted callback failed for session=${session.id.slice(-8)}: ${
                      acceptedErr instanceof Error ? acceptedErr.message : String(acceptedErr)
                    }`,
                  );
                }
              }
            } catch (retryErr) {
              if (retryTurnChangeSetStarted) clearPendingTurnChangeSets(session.id);
              observer.stop();
              const retryErrMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
              if (
                readImRuntimePorts().sessionControl.tryChannelModelGroupOverloadFallback &&
                isChannelFallbackCandidateError(retryErr)
              ) {
                pendingStartupFailure = { errorData: retryErr, errorMessage: retryErrMsg };
                continue;
              }
              notifyTurnTerminalOnce();
              return await formatHookFailure(retryErr, undefined, retryErrMsg);
            } finally {
              releaseRetryLock();
            }
        }
      } finally {
        sharedPresenter.stopProgress();
        // 无论正常收口还是超时/错误,未决交互都按默认收口并释放中央 route 与组租约。幂等。
        finalizeInteractions();
      }

      // 已知 v1 取舍: 不做 scheduler 4.5.1 的完整 backfillSessionMeta。
      // provider_id 仍按建会话结果补写；Telegram 另补 source，让桌面/移动端
      // 能稳定展示渠道来源，既有 Slack source 兼容行为保持不变。
      // 出站附件: 文本引用 / 旁路图存在时才收集(读盘 + base64 只在需要时
      // 发生); 收集失败不拖垮收口 —— 附件是回帖增强, 文本永远要发出去
      const collected = await collectOutboundForFinalText(
        ports,
        session.id,
        turnTextsFor(observer),
        extraImageAbsPaths,
        allowedFileRoots,
        log,
        req.source?.im,
        req.relayXVideo,
      );
      let finalText = collected.finalText;
      const outAttachments = collected.attachments;
      const xMediaIds = collected.xMediaIds;
      if (inboundAttachmentFailures > 0) {
        const warning =
          `⚠️ Incoming attachment processing incomplete: ${inboundAttachmentFailures} ` +
          `item${inboundAttachmentFailures === 1 ? '' : 's'} could not be prepared.`;
        finalText = `${finalText.trimEnd()}${finalText.trim().length > 0 ? '\n\n' : ''}${warning}`;
      }
      const process = observer.processRecord();
      return {
        status: 'ok',
        finalText,
        errorMessage: null,
        durationMs: Date.now() - startedAt,
        ...(outAttachments !== undefined ? { attachments: outAttachments } : {}),
        ...(xMediaIds !== undefined ? { xMediaIds } : {}),
        ...(process ? { process } : {}),
      };
      } finally {
        releaseCurrentSendLock();
      }
    },

    watchContinuation(req) {
      // 归属已由 dispatcher 用 clientId 确认(见 uiContinuationSignal), 且本调用发生在
      // vendor dispatch **之前** —— live session 必然已就绪, 不需要等它出现, 也不需要
      // 靠"首个事件"猜这一轮是不是目标轮。
      const session = readImRuntimePorts().maker().getSession(req.sessionId);
      if (!session) {
        // 理论上不该发生(马上就要 dispatch)。保守放弃, 让 dispatcher 把记账还回去。
        log.warn(
          `hook continuation: live session vanished right before dispatch (${req.sessionId})`,
        );
        req.onAbandon();
        return () => undefined;
      }
      return beginContinuationWatch(ports, session, req, log);
    },
  } satisfies HookSessionRunner;

  return {
    ...runner,
    async run(req) {
      if (req.isNew) return runner.run(req);
      // A task that moved to another computer takes no input here; the chat learns where it went.
      const movedNotice = taskMoveImNotice(req.sessionId);
      if (movedNotice) return { status: 'error' as const, finalText: '', errorMessage: movedNotice, durationMs: 0 };
      const hookReqHasImages = Boolean(req.attachments?.some((a) => a.mimeType?.startsWith('image/')));
      const isCurrent = () => !req.isCancelRequested?.() && req.cancelSignal?.aborted !== true;
      const cancelledOutcome = (): HookRunOutcome => ({
        status: 'error', finalText: '', errorMessage: imText('imBot.text.hook.run.cancelledBeforeRun'), durationMs: 0,
      });
      const reportPreDispatchFailure = async (err: unknown): Promise<HookRunOutcome> => {
        const subscriptionNotice = subscriptionAccountErrorNotice(err);
        if (subscriptionNotice) return { status: 'error', finalText: '', errorMessage: subscriptionNotice, durationMs: 0 };
        if (isRemoteAgentFailure(err)) {
          const errorReason = remoteAgentFailureLogReason(err);
          return {
            status: 'error', finalText: '', errorMessage: await formatHookFailureMessage(req, err), durationMs: 0,
            ...(errorReason ? { errorReason } : {}),
          };
        }
        throw err;
      };
      const tryPreDispatchRecovery = async (
        err: unknown,
        allowAccountSwitch: boolean,
      ): Promise<'switched' | 'account-switched' | 'none'> => {
        if (!isCurrent() || !isPreDispatchFallbackCandidateError(err)) {
          return 'none';
        }
        const activeSessionControl = readImRuntimePorts().sessionControl;
        const allowPoolSwitch = allowAccountSwitch && isPreDispatchAccountSwitchError(err);
        const [modelGroupAutoSwitch, botFallback, canSwitchAccount] = await Promise.all([
          activeSessionControl.canUseModelGroupOverloadFallback
            ? activeSessionControl.canUseModelGroupOverloadFallback(req.sessionId).catch(() => false)
            : Promise.resolve(false),
          activeSessionControl.canUseBotRuntimeFallback
            ? activeSessionControl.canUseBotRuntimeFallback(req.sessionId).catch(() => false)
            : Promise.resolve(false),
          allowPoolSwitch
            ? activeSessionControl.canSwitchTaskAccount(req.sessionId).catch(() => false)
            : Promise.resolve(false),
        ]);
        if (!isCurrent()) return 'none';
        if (modelGroupAutoSwitch && activeSessionControl.tryChannelModelGroupOverloadFallback) {
          const decision = decideChannelFallbackRecovery({
            errorData: err,
            sameSourceAttempt: 0,
            totalAttempt: 0,
            hasOutput: false,
            hadInTurnOverloadRetry: false,
            canSwitchAccount: false,
            modelGroupAutoSwitch: true,
            botFallback,
            fromStartupFailure: true,
          });
          if (decision.action === 'switch-model-group') {
            try {
              const fallbackResult = await activeSessionControl.tryChannelModelGroupOverloadFallback(req.sessionId, {
                hasImages: hookReqHasImages,
                accountUnavailable: decision.accountUnavailable,
                providerGroupExhausted: decision.providerGroupExhausted,
                locationUnavailable: decision.locationUnavailable,
                fallbackReason: decision.cause,
                allowBotFallback: decision.allowBotFallback,
                isCurrent,
              });
              if (fallbackResult.outcome === 'switched') return 'switched';
            } catch (fallbackErr) {
              if (isImAccountScopeClosedError(fallbackErr)) throw fallbackErr;
              log.warn(
                `hook pre-dispatch Smart Routing fallback failed: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`,
              );
            }
          }
          return 'none';
        }
        if (canSwitchAccount) {
          try {
            const switched = await activeSessionControl.prepareUnhealthySessionForSend(req.sessionId);
            if (switched) return 'account-switched';
          } catch (accountErr) {
            if (isImAccountScopeClosedError(accountErr)) throw accountErr;
            log.warn(
              `hook pre-dispatch subscription account failover failed: ${accountErr instanceof Error ? accountErr.message : String(accountErr)}`,
            );
          }
        }
        if (isCurrent() && botFallback && activeSessionControl.tryChannelModelGroupOverloadFallback) {
          const decision = decideChannelFallbackRecovery({
            errorData: err,
            sameSourceAttempt: 0,
            totalAttempt: 0,
            hasOutput: false,
            hadInTurnOverloadRetry: false,
            canSwitchAccount: false,
            modelGroupAutoSwitch: false,
            botFallback: true,
            fromStartupFailure: true,
          });
          if (decision.action === 'switch-model-group') {
            try {
              const fallbackResult = await activeSessionControl.tryChannelModelGroupOverloadFallback(req.sessionId, {
                hasImages: hookReqHasImages,
                accountUnavailable: decision.accountUnavailable,
                providerGroupExhausted: decision.providerGroupExhausted,
                locationUnavailable: decision.locationUnavailable,
                fallbackReason: decision.cause,
                allowBotFallback: true,
                isCurrent,
              });
              if (fallbackResult.outcome === 'switched') return 'switched';
            } catch (fallbackErr) {
              if (isImAccountScopeClosedError(fallbackErr)) throw fallbackErr;
              log.warn(
                `hook pre-dispatch companion fallback failed: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}`,
              );
            }
          }
        }
        return 'none';
      };
      if (req.companionBotId && ports.prepareBotSessionForImSend) {
        let blocked: string | null = null;
        try {
          blocked = await ports.prepareBotSessionForImSend(req.sessionId, req.cancelSignal);
        } catch (err) {
          if (isImAccountScopeClosedError(err)) throw err;
          let finalErr: unknown = err;
          const recovery = await tryPreDispatchRecovery(err, true);
          if (!isCurrent()) return cancelledOutcome();
          if (recovery === 'switched') {
            finalErr = null;
          } else if (recovery === 'account-switched') {
            try {
              blocked = await ports.prepareBotSessionForImSend(req.sessionId, req.cancelSignal);
              finalErr = null;
            } catch (retryErr) {
              if (isImAccountScopeClosedError(retryErr)) throw retryErr;
              const botFallbackRecovery = await tryPreDispatchRecovery(retryErr, false);
              if (!isCurrent()) return cancelledOutcome();
              if (botFallbackRecovery === 'switched') {
                finalErr = null;
              } else {
                finalErr = retryErr;
              }
            }
          }
          if (finalErr !== null) {
            return reportPreDispatchFailure(finalErr);
          }
        }
        if (!isCurrent()) return cancelledOutcome();
        if (blocked) return { status: 'error' as const, finalText: '', errorMessage: blocked, durationMs: 0 };
      }
      // 切换可能重建引擎，必须先应用选择，再读 meta、建会话和挂观察器。
      // 与创建任务共用取值链：迁移前保留 server 偏好，迁移后由本机正本忽略旧便签。
      const overrides: HookDispatchOverrides = {
        agentKind: req.agentKind, model: req.model,
        effort: req.effort, permissionMode: req.permissionMode,
      };
      const workspace = { alias: req.workspaceAlias, teamId: req.source?.teamId ?? null };
      const follower = createDefaultRouteFollower({
        label: 'hook',
        // 找不到任务实际目录对应的别名时，不能把未知目录默认当成已清空。
        ownsRow: (row) => workspace.alias !== undefined && isHookDefaultRouteRow(row),
        fingerprint: () => hookDefaultsFingerprint(hookDefaultInputs(overrides, req.source?.im, workspace)),
        resolveTarget: async (providers, _row, options) => {
          const resolved = await resolveNewSessionConfig(ports, overrides, log, req.source?.im, workspace, providers, false, options);
          return { ...resolved, effort: resolved.effort ?? null };
        },
        // 新任务配置解析已校验来源和模型可用性。
        isRouteUsable: async () => true,
      });
      const acquireSwitch = () => readImRuntimePorts().sessionControl.acquirePendingAgentSwitchForImSend(
        req.sessionId,
        () => follower.syncUnderLock(req.sessionId),
        hookReqHasImages ? { hasImages: true } : undefined,
      );
      let release: (() => void) | undefined;
      try {
        release = await acquireSwitch();
      } catch (err) {
        if (isImAccountScopeClosedError(err)) throw err;
        let finalErr: unknown = err;
        const recovery = await tryPreDispatchRecovery(err, true);
        if (!isCurrent()) return cancelledOutcome();
        if (recovery !== 'none') {
          try {
            release = await acquireSwitch();
            finalErr = null;
          } catch (retryErr) {
            if (isImAccountScopeClosedError(retryErr)) throw retryErr;
            if (recovery === 'account-switched') {
              const botFallbackRecovery = await tryPreDispatchRecovery(retryErr, false);
              if (!isCurrent()) return cancelledOutcome();
              if (botFallbackRecovery === 'switched') {
                try {
                  release = await acquireSwitch();
                  finalErr = null;
                } catch (afterBotErr) {
                  if (isImAccountScopeClosedError(afterBotErr)) throw afterBotErr;
                  finalErr = afterBotErr;
                }
              } else {
                finalErr = retryErr;
              }
            } else {
              finalErr = retryErr;
            }
          }
        }
        if (finalErr !== null) {
          return reportPreDispatchFailure(finalErr);
        }
      }
      const releaseOnce = (): void => {
        const unlock = release;
        release = undefined;
        unlock?.();
      };
      try {
        if (!isCurrent()) return cancelledOutcome();
        return await runner.run(req, releaseOnce);
      } finally {
        // 建会话、目录检查等在 send 前提前退出时也释放。
        releaseOnce();
      }
    },
  };
}

/**
 * 挂上一次续跑观察(live session 已确定存在)。
 *
 * 与 run() 共用 observeHookTurn, 所以收口语义、文本累积形态、过程区渲染判据都只有
 * 一份实现(见 turnObserver.ts)。
 */
function beginContinuationWatch(
  ports: HookSessionRunnerPorts,
  session: HookSession,
  req: HookContinuationWatchRequest,
  log: { info(msg: string): void; warn(msg: string): void },
): () => void {
  // live 实例可能仍跑在搬迁前的旧目录里(与 run() 的同名校验同理, 见 PR #733)。
  // 记账里存的是失败那一轮的持久化目录, 只查它会让"旧目录已被移出映射、新目录仍在"
  // 的会话放行 —— 那样续跑的输出与文件会从一个已撤销的目录回流到渠道。
  if (req.isDirAuthorized && !req.isDirAuthorized(session.workDir)) {
    log.info(
      `hook continuation skipped: the live session runs in a directory that is no longer in the workspace map (${session.id})`,
    );
    req.onAbandon();
    return () => undefined;
  }
  const startedAt = Date.now();
  const extraImageAbsPaths: string[] = [];
  const allowedFileRoots = session.remoteHostId ? [] : [session.workDir];
  let claimed = false;
  let settled = false;
  const useTelegramProgressParity = req.source?.im === 'telegram';
  const observer = observeHookTurn(session, {
    onTurnTerminal: req.onSettling,
    renderCapabilities: EXTERNAL_IM_RENDER_CAPABILITIES,
    // 与 run() 同一呈现；Telegram 续跑同样累计正文并在 done 冲刷最后一帧。
    onProgress: (text) => {
      // 认领之前不发进度: 那时 server 还没把这条消息挂到新 requestId 上。
      if (claimed) req.onProgress(text);
    },
    ...(useTelegramProgressParity
      ? { progressBodyMode: 'whole' as const, flushProgressOnDone: true }
      : {}),
    onToolResult: (fullText) => {
      if (allowedFileRoots.length > 0) collectOutboundMedia(fullText, extraImageAbsPaths, log, req.source?.im);
    },
    onSilentStopSettled: (...args) => readImRuntimePorts().sessionControl.onSilentStopSettled(...args),
    log,
  });

  // **立刻认领**: 归属已由 clientId 确认, 且 dispatch 即将不可逆 —— 不需要再等首个
  // 事件来判断"这一轮到底是不是目标轮"。早先那套(等首个事件)恰恰是误认的来源:
  // 会话级观察器分不清事件属于哪条用户消息, 绕过 coordinator 的 turn 会顶替进来。
  claimed = true;
  req.onClaim();

  /** 收口一次(幂等)。errorMessage 非空 = 这一轮失败。 */
  const settle = (errorMessage: string | null): void => {
    if (settled) return;
    settled = true;
    observer.stop();
    // 已停止观察 —— 成功那一路还要 await 收集出站附件, 所以先同步告知一声, 让
    // dispatcher 把这一轮从"在观察"的账上摘掉(见 onSettling 的说明)。
    req.onSettling?.();
    if (!claimed) {
      // 从没认领过 -> server 侧对这条消息一无所知, 静默退场。
      req.onAbandon();
      return;
    }
    if (errorMessage !== null && observer.errorReason !== 'output-limit') {
      // 与 run() 一致：只有确定的输出上限失败携带已累计正文。
      req.onEnd({
        status: 'error',
        finalText: '',
        errorMessage,
        ...(observer.errorReason ? { errorReason: observer.errorReason } : {}),
        durationMs: Date.now() - startedAt,
      });
      return;
    }
    void (async () => {
      // workDir 以 live session 为权威(会话可能被移动过), 与 run() 里
      // isDirAuthorized 用 session.workDir 复核同理。
      const collected = await collectOutboundForFinalText(
        ports,
        session.id,
        turnTextsFor(observer),
        extraImageAbsPaths,
        allowedFileRoots,
        log,
        req.source?.im,
      );
      req.onEnd({
        status: errorMessage === null ? 'ok' : 'error',
        finalText: collected.finalText,
        errorMessage,
        ...(errorMessage !== null && observer.errorReason ? { errorReason: observer.errorReason } : {}),
        durationMs: Date.now() - startedAt,
        ...(collected.attachments !== undefined ? { attachments: collected.attachments } : {}),
      });
    })();
  };

  // 不设任何时长上限, 与 run() 及桌面端普通会话一致(见本文件「turn 时长策略」)。
  // 这条路径此前与 run() 一样有整轮硬超时, 也刻意没有叠加更短的"空转"超时 ——
  // 理由是「长 turn 完全可能几分钟不出事件, 或只出被本观察器忽略的账号级事件」。
  // 兜底统一交给 maker-core 的 turn stall 看门狗(它的终态 error 会让 observer 收口)。
  observer.finished.then(
    () => settle(null),
    (err: unknown) => settle(err instanceof Error ? err.message : String(err)),
  );

  return () => {
    // 撤销: 已认领的必须收口(否则渠道消息停在假的"进行中"), 未认领的静默退场。
    settle(claimed ? 'hook continuation cancelled' : null);
  };
}
