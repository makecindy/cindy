import { bindHookWorktree } from './bindHookWorktree.js';
import { queryRoot, queryTurn } from './projectAccess.js';
import { readProjectQueryRules } from './projectQueryRules.js';
import { channelQuestionAnswerOrigin } from '../maker-ipc/telegramQuestionReply.js';
import { beginOfficialCardTurn, observeOfficialFeishuReply } from './taskCards.js';

import { formatTaskTopicTitle } from '@cindy/maker-shared/session-title';
import { refineCreatedTaskTitle } from '../maker-ipc/createdTaskTitles.js';
import { beginChannelToolScope, type HookTurnScope } from '../im/shared/channelToolScope.js';
import { isImAccountScopeClosedError } from '../im/accountBoundary.js';
import { restoreAutoReviewUserIntent } from '../maker-ipc/autoReviewUserIntent.js';
import { getSessionRuntimeStartOverride } from '../maker-ipc/sessionRuntimeControl.js';
import { describeErrorChain } from '../utils/errorChain.js';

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
import { isValidJsonString } from '../../shared/messageContentShape.js';
import { normalizeWorkingDirForStorage, workingDirEquals } from '../../shared/workingDir.js';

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

import type { ImDefaultResolutionOptions } from '../im/shared/types.js';
import { getModelGroupStartBridge } from '../model-groups/startBridge.js';
import { isBelowReserveUnavailable, isCreditsExcludedFallback, type ModelGroupResolveResult } from '../../shared/modelGroups.js';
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
import {
  summarizeOpenPlan,
  buildPlanReconcileNote,
  toPlanSourceMessages,
} from '../maker-ipc/planReconcile.js';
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
  isPoisonedAcpRuntimeCatalogError,
  poisonedAcpCloseWarning,
  isPreDispatchAccountSwitchError,
  isPreDispatchFallbackCandidateError,
  requiresAcpTransientRuntimeRebuild,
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
  sessionBusyBeforeDispatchOutcome,
  type HookContinuationWatchRequest,
  type HookRunOutcome,
  type HookRunRequest,
  type HookSessionRunner,
} from './dispatcher.js';
import { isSessionRunningError } from '../maker-ipc/compactDispatchReceiptCore.js';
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
import { whenUserPromptInvalidationSettled } from '../maker-host/user-prompt-runtime-invalidation.js';
import { imText } from '../im/shared/imText.js';
import { taskMoveImNotice } from '../im/shared/taskMoveNotice.js';
import { modernLocaleOf, type SupportedLocale } from '../../shared/locale.js';
import { getAgentIslandService } from '../agent-island/current.js';

export interface HookSessionRunnerPorts {
  attachmentRoot(): string;
  ensureImWorktreeReady?(sessionId: string, workingDir: string): Promise<boolean>;
  updateQueuedWorkingDir?(sessionId: string, directory: string): void;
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
    case 'wecom':
    case 'dingtalk':
    case 'taptap':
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
    case 'wecom':
    case 'dingtalk':
      return { kind: 'hook', source: value };
    case 'slack':
    case 'wechat':
      return { kind: 'im', channel: value as MainOwnedImChannel };
    default:
      return value ? { kind: 'hook', source: value } : null;
  }
}

const SHARED_ACP_START_FAILURE_CODES = {
  'read-session': 'SESSION_SNAPSHOT_FAILED',
  'resolve-route': 'ROUTE_RESOLUTION_FAILED',
} as const;
const SHARED_ACP_START_WARNING_INTERVAL_MS = 60_000;

function isSharedAcpStartRejection(error: unknown): boolean {
  if (!(error instanceof Error) || ('dispatched' in error && error.dispatched !== false)
    || ('accepted' in error && error.accepted !== false)) return false;
  if ('phase' in error) {
    return error.phase === 'start' && (error.name === 'AgentStartupStoppedError' || error.name === 'AgentNotAuthenticatedError');
  }
  return error.name === 'Error' && subscriptionAccountErrorNotice(error) !== null;
}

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

const DISCORD_HOOK_SESSION_SOURCE = 'discord-hook';
const WECOM_HOOK_SESSION_SOURCE = 'wecom-hook';
const DINGTALK_HOOK_SESSION_SOURCE = 'dingtalk-hook';
const TAPTAP_HOOK_SESSION_SOURCE = 'taptap-hook';

function hookSessionSource(
  sourceIm: string | undefined,
): 'telegram' | 'x' | 'feishu' | 'discord-hook' | 'wecom-hook' | 'dingtalk-hook' | 'taptap-hook' | null {
  switch (sourceIm) {
    case 'telegram':
    case 'x':
    case 'feishu':
      return sourceIm;
    case 'discord':
      return DISCORD_HOOK_SESSION_SOURCE;
    case 'wecom':
      return WECOM_HOOK_SESSION_SOURCE;
    case 'dingtalk':
      return DINGTALK_HOOK_SESSION_SOURCE;
    case 'taptap':
      return TAPTAP_HOOK_SESSION_SOURCE;
    default:
      return null;
  }
}

function hookWorkspacePreferences(
  sourceIm: string | null | undefined,
  workspaceCtx: HookWorkspaceCtx | undefined,
  sharedProject = false,
) {
  const prefsChannel: HookPrefsChannel | null =
    sourceIm === 'telegram' || sourceIm === 'x' || sourceIm === 'slack' || sourceIm === 'feishu'
      ? sourceIm
      : null;
  const workspaceAlias = workspaceCtx?.alias;
  const sharedOnly = sourceIm === 'discord' || sourceIm === 'wecom' || sourceIm === 'dingtalk' || sourceIm === 'taptap';
  const shared =
    sharedProject || sharedOnly || (prefsChannel !== null && isSharedPrefsAdopted(prefsChannel));
  const readsPrefs = prefsChannel !== null || sharedOnly;
  const key: Parameters<typeof getWorkspacePref> | null =
    readsPrefs && workspaceAlias
      ? shared || prefsChannel === null
        ? [SHARED_PREFS_CHANNEL, null, workspaceAlias]
        : [prefsChannel, workspaceCtx.teamId, workspaceAlias]
      : null;
  return { prefsChannel, sharedOnly, key };
}

function hookDefaultInputs(
  overrides: HookDispatchOverrides,
  sourceIm: string | null | undefined,
  workspaceCtx: HookWorkspaceCtx | undefined,
  sharedProject = false,
) {
  const { prefsChannel, sharedOnly, key } = hookWorkspacePreferences(sourceIm, workspaceCtx, sharedProject);
  const mergedOverrides = resolveWorkspacePrefOverrides(
    key ? getWorkspacePref(...key) : null,
    overrides,
    sharedOnly ||
      (prefsChannel !== null && workspaceCtx?.alias !== undefined && isWorkspacePrefsMigrated(prefsChannel)),
  );
  const workdirRoute = key ? getWorkspaceProviderRoute(...key) : null;
  const workdirProviderId = workdirRoute?.providerId ?? null;
  const imDefaults = readImRuntimePorts().readDefaults();
  return { channel: prefsChannel, mergedOverrides, workdirProviderId, workdirRoute, imDefaults };
}

function hookDefaultsFingerprint(inputs: ReturnType<typeof hookDefaultInputs>): string {
  const { channel, mergedOverrides, workdirProviderId, workdirRoute, imDefaults } = inputs;
  return JSON.stringify(['hook', channel, mergedOverrides.agentKind, mergedOverrides.model,
    mergedOverrides.effort, workdirProviderId, fingerprintImDefaultSettings(imDefaults),
    ...(workdirRoute?.agentDeviceId ? [workdirRoute.agentDeviceId] : []),
    ...(workdirRoute?.modelGroup ? [workdirRoute.modelGroup] : [])]);
}

export function sharedImProjectFingerprint(alias: string): string {
  return JSON.stringify(hookDefaultInputs({ agentKind: null, model: null, effort: null, permissionMode: null },
    'slack', { alias, teamId: null }, true));
}

export function sharedImProjectDefaultsFingerprint(alias: string): string {
  return hookDefaultsFingerprint(hookDefaultInputs({ agentKind: null, model: null, effort: null, permissionMode: null },
    'slack', { alias, teamId: null }, true));
}

export function resolveSharedImProjectConfig(
  ports: HookRoutePorts,
  alias: string,
  log: { warn(msg: string): void },
  providerSnapshot?: ProviderView[],
  options?: ImDefaultResolutionOptions,
) {
  return resolveNewSessionConfig(ports, { agentKind: null, model: null, effort: null, permissionMode: null },
    log, 'slack', { alias, teamId: null }, providerSnapshot, true, options);
}

async function resolveNewSessionConfig(
  ports: HookRoutePorts,
  overrides: HookDispatchOverrides,
  log: { warn(msg: string): void },
  sourceIm?: string | null,
  workspaceCtx?: HookWorkspaceCtx,
  providerSnapshot?: ProviderView[],
  sharedProject = false,
  options?: ImDefaultResolutionOptions,
): Promise<ResolvedHookSessionConfig & {
  fingerprint: string;
  modelGroup?: string;
  modelGroupStart?: string;
  inheritedEffort?: string;
}> {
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
  let resolvedModelGroup: ModelGroupResolveResult | null = null;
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
      resolvedModelGroup = prepared?.unavailable ?? resolvedGroup;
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
          ...(options?.newTask && mergedOverrides.effort !== null ? { inheritedEffort: mergedOverrides.effort } : {}),
        };
      }
      const agentKind: 'claude-code' | 'codex' | 'pi' = route.agentKind === 'cc' ? 'claude-code' : route.agentKind;
      const requestedPermissionMode = mergedOverrides.permissionMode;
      let permissionMode: PermissionMode = 'bypassPermissions';
      if (route.agentDeviceId) {
        const permissionModes = requestedPermissionMode !== null
          ? await ports.readImRemotePermissionModes(route.agentDeviceId, agentKind)
          : [];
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
  if (options?.newTask && isBelowReserveUnavailable(resolvedModelGroup)) {
    throw new Error(`${HOOK_ROUTE_UNAVAILABLE_PREFIX} ${imText('modelGroups.why.belowReserve')}${routeReselectHint()}`);
  }
  let defaults = imDefaults;
  const selectedAgent = mergedOverrides.agentKind;
  const selectedBuiltinAgent =
    selectedAgent === 'claude-code' || selectedAgent === 'codex' || selectedAgent === 'pi'
      ? selectedAgent
      : null;
  const wantsPluginEngine =
    selectedAgent === 'acp' || (selectedBuiltinAgent === null && imDefaults.agentKind === 'acp');
  if (wantsPluginEngine) {
    const acp = imDefaults.agents.acp;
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

  const providerId = providers
    ? effectiveSourceIdForModel(providers, preferredProviderId, resolved.model, resolved.agentKind)
    : preferredProviderId;
  if (providers && preferredProviderId && !providerId) {
    throw new Error(
      `${HOOK_ROUTE_UNAVAILABLE_PREFIX} selected provider "${preferredProviderId}" cannot serve model "${resolved.model}"${routeReselectHint()}`,
    );
  }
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
  if (options?.newTask && isCreditsExcludedFallback(resolvedModelGroup, { providerId: lenient.providerId })) {
    throw new Error(`${HOOK_ROUTE_UNAVAILABLE_PREFIX} ${imText('newChat.modelSelector.source.emptyTitle')}${routeReselectHint()}`);
  }
  if (lenient.degraded) {
    log.warn(
      `hook saved route degraded (disabled in settings): model=${resolved.model} providerId=${providerId ?? 'null'} catalog=${providers ? 'ok' : 'outage'}`,
    );
  }
  return { ...resolved, model: lenient.model, providerId: lenient.providerId,
    fingerprint: automatic ? resolvedImDefaultFingerprint(fingerprint, defaults) : fingerprint };
}

function isRenderableImageUrl(u: string): boolean {
  return u.startsWith('xdt-image://') || u.startsWith('cindy-media://');
}

const AWAITING_INTERACTION_NOTICE_KEY: Record<string, string> = {
  permission: 'imBot.text.hook.run.awaitingPermission',
  ask_user_question: 'imBot.text.hook.run.awaitingAnswer',
  plan_review: 'imBot.text.hook.run.awaitingPlan',
};

function awaitingInteractionNotice(kind: string): string {
  return imText(AWAITING_INTERACTION_NOTICE_KEY[kind] ?? 'imBot.text.hook.run.awaitingFallback');
}

const PRODUCED_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp)$/i;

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
  if (Array.isArray(parsed.xdt_media_produced)) {
    for (const u of parsed.xdt_media_produced) {
      if (typeof u === 'string' && isRenderableImageUrl(u) && (PRODUCED_IMAGE_EXT_RE.test(u) || (provider === 'x' && /\.(mp4|mov)$/i.test(u)))) {
        urls.push(u);
      }
    }
  }
  return Array.from(new Set(urls));
}

function resolveRenderableImageUrl(url: string): { absPath: string } {
  return { absPath: readImRuntimePorts().resolveImageUrl(url) };
}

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

interface HookTurnTexts {
  readonly publicText: string;
  readonly wholeTurn: string;
}

function turnTextsFor(observer: HookTurnObserver): HookTurnTexts {
  const wholeTurn = observer.text();
  return {
    publicText: observer.finalText(),
    wholeTurn,
  };
}

async function seedPresenterPlanHistory(
  sessionId: string,
  presenter: ReturnType<typeof createTurnPresenter>,
  log: { warn(msg: string): void },
): Promise<void> {
  try {
    const rows = await readImRuntimePorts().enqueueDurableWrite(
      sessionId,
      `plan-reconcile-read:${sessionId}`,
      () => listMessagesForAgentHandoff(sessionId, 1000),
    );
    presenter.seedPlanHistory(toPlanSourceMessages(rows));
  } catch (err) {
    log.warn(
      `hook plan history preload failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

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

function formatHookIncompleteNotice(ports: HookSessionRunnerPorts, skippedNames: string[]): string {
  const locale = ports.locale();
  const modern = modernLocaleOf(locale);
  const separator = modern === 'zh-CN' || modern === 'zh-TW' || modern === 'ja' ? '、' : ', ';
  const names = skippedNames.map((name) => name || ports.translate('imBot.unnamedAttachment'));
  return ports.translate('imBot.outboundAttachmentsIncomplete')
    .replace('{{count}}', String(skippedNames.length))
    .replace('{{names}}', names.join(separator));
}

async function collectOutboundForFinalText(
  ports: HookSessionRunnerPorts,
  sessionId: string,
  texts: HookTurnTexts,
  extraImageAbsPaths: string[],
  allowedFileRoots: string[],
  log: { warn(msg: string): void },
  provider?: string,
  relayXVideo?: HookRunRequest['relayXVideo'],
  transfer?: Pick<HookRunRequest, 'uploadAttachment' | 'onProgress' | 'cancelSignal'>,
  renderCapabilities: ClientRenderCapabilities = EXTERNAL_IM_RENDER_CAPABILITIES,
): Promise<{ finalText: string; attachments?: HookRunOutcome['attachments']; xMediaIds?: string[] }> {
  const canReadLocal = allowedFileRoots.length > 0;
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
  const oversizedLocalImages = new Set<string>();
  for (const failed of 'failures' in materialized ? materialized.failures : []) {
    const absPath = localTaskImagePath(failed);
    if (!absPath || isUnsafeLocalTaskImagePath(absPath)) continue;
    try {
      if ((await fs.stat(absPath)).size > TASK_IMAGE_MAX_BYTES) oversizedLocalImages.add(absPath);
    } catch { }
  }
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
  if (provider === 'taptap' || (!hasOutboundRefs(wholeTurn) && extraImageAbsPaths.length === 0)) {
    return { finalText: publicText };
  }
  try {
    const collected = await collectOutboundAttachments(publicText, canReadLocal ? extraImageAbsPaths : [], {
      resolveImageUrl: canReadLocal ? resolveRenderableImageUrl : () => {
        throw new Error('Remote media is not available on this host');
      },
      allowedFileRoots,
      provider: provider ?? 'slack',
      ...(canReadLocal && transfer?.uploadAttachment ? {
        uploadAttachment: transfer.uploadAttachment, uploadProgress: transfer.onProgress, signal: transfer.cancelSignal,
      } : {}),
      ...(canReadLocal && relayXVideo ? { relayVideo: relayXVideo } : {}),
      ...(wholeTurn !== publicText ? { refScanText: wholeTurn } : {}),
      formatIncompleteNotice: names => formatHookIncompleteNotice(ports, names),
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

function createAttachmentWriteReceipts() {
  return {
    imageUrls: new Map<number, string>(),
    mediaFileUrls: new Map<number, string>(),
    plainFilePaths: new Map<number, string>(),
    downloadPaths: new Map<number, string>(),
  };
}

async function recordAttachmentWrite(
  receipts: Map<number, string>,
  index: number,
  write: () => Promise<string>,
): Promise<string> {
  const recorded = receipts.get(index);
  if (recorded !== undefined) return recorded;
  const result = await write();
  receipts.set(index, result);
  return result;
}

async function readableAttachmentDirs(
  ports: Pick<HookSessionRunnerPorts, 'attachmentRoot'>,
  sessionId: string,
  log: { warn(msg: string): void },
): Promise<string[]> {
  try {
    const attachRoot = ports.attachmentRoot();
    const attachDir = path.join(attachRoot, sessionId);
    if (!attachDir.startsWith(attachRoot + path.sep)) throw new Error('INVALID_ATTACHMENT_DIR');
    await fs.mkdir(attachDir, { recursive: true });
    if (await fs.realpath(attachDir) !== path.join(await fs.realpath(attachRoot), sessionId)) throw new Error('INVALID_ATTACHMENT_DIR');
    return [attachDir];
  } catch (err) {
    log.warn(
      `hook attachment dir unavailable to read-only task (sessionId=${sessionId}): ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}

const MANAGED_BLOB_FILE_NAME = /^[0-9a-f]{64}\.[a-z0-9]+$/;

function withManagedImageUrl(block: UserContentBlock): UserContentBlock {
  if (block.type !== 'image') return block;
  const fileName = path.basename(block.path);
  return MANAGED_BLOB_FILE_NAME.test(fileName)
    ? { ...block, managedUrl: `cindy-media://blobs/${fileName}` }
    : block;
}

async function prepareInboundAttachments(
  ports: Pick<HookSessionRunnerPorts, 'attachmentRoot' | 'ingestMedia' | 'isCindyMediaMime' | 'resolveCindyMediaUrl'>,
  sessionId: string,
  attachments: HookRunRequest['attachments'],
  log: { warn(msg: string): void },
  writes = createAttachmentWriteReceipts(),
  transfer?: Pick<HookRunRequest, 'telegramDownload' | 'onProgress' | 'cancelSignal'>,
) {
  const decoded =
    attachments && attachments.length > 0
      ? decodeAttachments(attachments.filter(a => !a.telegramDownload), log)
      : { images: [], files: [], skipped: 0 };
  let inboundAttachmentFailures = decoded.skipped;
  const readOnlyAttachmentPaths: string[] = [];
  const imageBlocks: UserContentBlock[] = [];
  const imageRefs: Array<{ url: string; mimeType: string; originalName: string }> = [];
  const ingest = async (buffer: Buffer, mimeType: string): Promise<string> => {
    const { url } = await ports.ingestMedia({
      buffer,
      mimeType,
      refs: [{ refKind: 'session-attachment', refId: sessionId, originSessionId: sessionId, originKind: 'user' }],
    });
    return url;
  };
  for (const [index, img] of decoded.images.entries()) {
    try {
      const url = await recordAttachmentWrite(writes.imageUrls, index, () => ingest(img.bytes, img.mimeType));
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
  for (const [index, file] of decoded.files.entries()) {
    const mimeType = file.mimeType.trim().toLowerCase().split(';', 1)[0] ?? '';
    if (!ports.isCindyMediaMime(mimeType)) {
      if (/^(?:image|audio|video|model)\//.test(mimeType)) {
        inboundAttachmentFailures += 1;
        log.warn(`hook media attachment skipped (unsupported cindy-media MIME ${mimeType})`);
      } else {
        plainFiles.push(file);
      }
      continue;
    }
    try {
      const url = await recordAttachmentWrite(writes.mediaFileUrls, index, () => ingest(file.bytes, mimeType));
      const { absPath } = ports.resolveCindyMediaUrl(url);
      fileBlocks.push({ type: 'file', path: absPath, mimeType });
      readOnlyAttachmentPaths.push(absPath);
      const safeName = sanitizeAttachmentName(file.name);
      fileRefs.push({ name: safeName, path: url, mimeType });
    } catch (err) {
      inboundAttachmentFailures += 1;
      log.warn(
        `hook media ingest failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const downloads = attachments?.filter(a => a.telegramDownload) ?? [];
  if (plainFiles.length > 0 || downloads.length > 0) {
    const attachRoot = ports.attachmentRoot();
    const attachDir = path.join(attachRoot, sessionId);
    if (!attachDir.startsWith(attachRoot + path.sep)) {
      inboundAttachmentFailures += plainFiles.length + downloads.length;
      log.warn(
        `hook attachment dir escapes root (sessionId=${sessionId}), skipping file attachments`,
      );
    } else {
      let directoryReady: ReturnType<typeof fs.mkdir> | undefined;
      for (const [index, item] of downloads.entries()) {
        const ref = item.telegramDownload;
        const source = transfer?.telegramDownload;
        const name = sanitizeAttachmentName(item.name);
        try {
          if (!source || !ref) throw new Error('TELEGRAM_DOWNLOAD_UNAVAILABLE');
          const target = await recordAttachmentWrite(writes.downloadPaths, index, async () => {
            await (directoryReady ??= fs.mkdir(attachDir, { recursive: true }));
            if (await fs.realpath(attachDir) !== path.join(await fs.realpath(attachRoot), sessionId)) throw new Error('INVALID_ATTACHMENT_DIR');
            const dest = path.join(attachDir, randomUUID() + '-' + name);
            await source.read(source.requestId, ref, dest, transfer.cancelSignal, transfer.onProgress);
            return dest;
          });
          fileBlocks.push({ type: 'file', path: target, mimeType: item.mimeType });
          readOnlyAttachmentPaths.push(target);
          fileRefs.push({ name, path: target, mimeType: item.mimeType });
        } catch {
          transfer?.cancelSignal?.throwIfAborted();
          inboundAttachmentFailures++;
          log.warn('Telegram attachment download failed');
        }
      }
      for (const [index, file] of plainFiles.entries()) {
        const safeName = sanitizeAttachmentName(file.name);
        try {
          const absPath = await recordAttachmentWrite(writes.plainFilePaths, index, async () => {
            await (directoryReady ??= fs.mkdir(attachDir, { recursive: true }));
            const target = path.join(attachDir, `${randomUUID().slice(0, 8)}-${safeName}`);
            await fs.writeFile(target, file.bytes);
            return target;
          });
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
    }
  }
  return { inboundAttachmentFailures, readOnlyAttachmentPaths, imageBlocks, imageRefs, fileBlocks, fileRefs };
}

export function createMakerHookSessionRunner(
  ports: HookSessionRunnerPorts & { log: { info(msg: string): void; warn(msg: string): void } },
): HookSessionRunner {
  const { log } = ports;
  const lastStartupWarning = new Map<keyof typeof SHARED_ACP_START_FAILURE_CODES, number>();
  const warnStartupFailure = (stage: keyof typeof SHARED_ACP_START_FAILURE_CODES, error: unknown) => {
    if ((error instanceof Error && error.name === 'AbortError') || isImAccountScopeClosedError(error)) return;
    const now = performance.now();
    const last = lastStartupWarning.get(stage);
    if (last !== undefined && now - last < SHARED_ACP_START_WARNING_INTERVAL_MS) return;
    lastStartupWarning.set(stage, now);
    log.warn(`hook shared ACP startup fallback failed stage=${stage} code=${SHARED_ACP_START_FAILURE_CODES[stage]}`);
  };
  const attachmentWriteReceipts = new WeakMap<object, {
    sessionId: string;
    attachments: HookRunRequest['attachments'];
    writes: ReturnType<typeof createAttachmentWriteReceipts>;
  }>();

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
      supportsNewCommand: ['feishu', 'lark', 'telegram', 'discord', 'wecom', 'dingtalk', 'slack'].includes(req.source?.im ?? ''),
    };
    return terminalErrorText(errData, options);
  };

  const runner = {
    isBusy: (sessionId) => readImRuntimePorts().sessionControl.isSessionInTurn(sessionId),

    async inspect(sessionId) {
      const [meta, row] = await Promise.all([
        readImRuntimePorts().maker().getSessionMeta(sessionId),
        getSessionRowSnapshotStrict(sessionId),
      ]);
      if (!meta && !row) return null;
      const localTask = !!row && row.remoteHostId == null && row.orcaRole !== 'worker';
      const usable = localTask && row.status !== 'archived' && row.status !== 'deleted';
      const storedDir = meta?.workDir ?? row?.workingDir ?? null;
      const root = queryRoot(sessionId, row);
      return { workingDir: root ?? storedDir, usable, companionOwned: row?.source === 'bot',
        ...(root
          ? { requiresProjectAccess: true }
          : row && !row.projectDir && !row.worktreePath && row.workspaceKind !== 'dialogue'
            ? { directWorkspace: true }
            : {}) };
    },

    async run(
      req: HookRunRequest,
      releaseSendLock = (): void => {},
      initialSourceSwitch: { sourceSwitch?: { from: string; to: string }; cause: ModelGroupSwitchCause } | null = null,
    ) {
      let currentReleaseSendLock: (() => void) | null = releaseSendLock;
      const releaseCurrentSendLock = (): void => {
        const unlock = currentReleaseSendLock;
        currentReleaseSendLock = null;
        unlock?.();
      };
      try {
      const startedAt = Date.now();
      const hookReqHasImages = Boolean(req.attachments?.some((a) => a.mimeType?.startsWith('image/')));
      const runtime = readImRuntimePorts();
      const maker = runtime.maker();
      const captured = req.isNew || req.projectAccess || req.companionBotId || ports.assertCurrent ? captureChannelAccount() : undefined;
      const assertAccount = captured ? () => { ports.assertCurrent?.(); captured(); } : undefined;
      assertAccount?.();
      let initialSessionCreated = !req.isNew;
      const startSession: ImRuntimePorts['createSession'] = async options => {
        req.projectAccess?.assertCurrent();
        if (!initialSessionCreated && ports.prepareNewSession) {
          await ports.prepareNewSession(options);
          assertAccount?.();
        }
        const created = await runtime.createSession(options);
        if (req.projectAccess && (!workingDirEquals(created.workDir, options.workingDir) ||
          Boolean(created.imProjectQuery) !== Boolean(options.imProjectQuery))) {
          throw new Error(imText('imBot.text.hook.run.liveSessionDirUnmapped'));
        }
        initialSessionCreated = true;
        return created;
      };
      const accountStillCurrent = (): boolean => {
        try {
          assertAccount?.();
          return true;
        } catch {
          return false;
        }
      };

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
            undefined,
            false,
            { newTask: true },
          )
        : null;
      const recordNewTaskDefaultRoute = async (sessionId: string): Promise<void> => {
        if (!resolved || !['telegram', 'slack', 'x', 'feishu', 'discord', 'wecom', 'dingtalk', 'taptap'].includes(req.source?.im ?? '')) return;
        assertAccount?.();
        await writeHookDefaultRouteRecord(sessionId, resolved.fingerprint).catch((err) => {
          log.warn(`hook default route record failed: ${String(err)}`);
        });
      };
      let workingDir = req.workingDir;
      let isFirstTurn = req.isNew;
      let model: string | undefined = resolved?.model;
      let effort = resolved?.effort;
      let resumeSessionId: string | undefined;
      let companionFastMode: boolean | 'ultrafast' | undefined;
      let effectiveAgentKind: EngineKind = resolved?.agentKind ?? 'claude-code';
      let permissionMode: PermissionMode = (resolved?.permissionMode ??
        'bypassPermissions') as PermissionMode;
      let taskFullAccess = resolved?.permissionMode === 'bypassPermissions';

      let rowProviderId: string | null = null;
      let agentDeviceId = resolved?.agentDeviceId ?? null;
      if (!req.isNew) {
        const [meta, row] = await Promise.all([
          maker.getSessionMeta(req.sessionId).catch(() => null),
          getSessionRowSnapshot(req.sessionId),
        ]);
        if (req.projectAccess && (!row || !meta || row.status !== 'active' || row.worktreePath ||
          row.remoteHostId || !workingDirEquals(row.workingDir, meta.workDir) ||
          !workingDirEquals(queryRoot(req.sessionId, row) ?? row.workingDir, req.projectAccess.root))) {
          throw new Error(imText('imBot.text.hook.run.liveSessionDirUnmapped'));
        }
        if (row) {
          isFirstTurn = row.activeTurnStartedAt === null && row.lastTurnEndedAt === null && row.clearedAt === null;
        }
        if (meta) {
          workingDir = meta.workDir;
          model = meta.model;
          resumeSessionId = meta.sdkSessionId;
          effectiveAgentKind = meta.agentKind;
        }
        effort = req.companionBotId || effectiveAgentKind === 'acp' ? meta?.effort : undefined;
        companionFastMode = req.companionBotId ? meta?.fastMode : undefined;
        if (req.companionBotId && effectiveAgentKind !== 'acp') {
          setSessionEffort(req.sessionId, effort || undefined);
          setSessionFastMode(req.sessionId, companionFastMode ?? false);
        }
        permissionMode = meta?.permissionMode ?? 'bypassPermissions';
        taskFullAccess = meta?.permissionMode === 'bypassPermissions' && row?.permissionMode === 'bypassPermissions' && !row.planModeEnabled;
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

      const isOfficialGroupTurn =
        (req.source?.im === 'telegram' || req.source?.im === 'feishu' || req.source?.im === 'discord' ||
          req.source?.im === 'wecom' || req.source?.im === 'dingtalk') &&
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

      let effectiveModel = model?.trim()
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

      let providerId = req.isNew ? (resolved?.providerId ?? null) : rowProviderId;
      const access = req.projectAccess;
      const slackGroup = req.source?.im === 'slack' &&
        /^(?:(?:team-)?slack:)?(?:T[A-Z0-9]*:)?[CG][A-Z0-9]*:\d+(?:\.\d+)?$/.test(req.origin.externalKey);
      const hasGroupProjectAccess = () => {
        const { key } = hookWorkspacePreferences(req.source?.im, { alias: req.workspaceAlias, teamId: req.source?.teamId ?? null });
        return key !== null && getWorkspacePref(...key)?.permissionMode === 'bypassPermissions';
      };
      const canStartReadOnly = access && !req.worktreeContinuation && effectiveAgentKind !== 'acp';
      const checkoutForGroup = canStartReadOnly && (isOfficialGroupTurn || slackGroup) && taskFullAccess && hasGroupProjectAccess();
      const projectQuery = canStartReadOnly && !checkoutForGroup
        ? queryTurn(access.root, {
            allowGroupHistory: Boolean(req.groupHistoryAccess),
            imLazyWorktree: true,
          })
        : null;
      let workspaceHandoff = req.worktreeContinuation?.handoff;
      if (access) {
        const check = () => {
          assertAccount?.();
          access.assertCurrent();
          if (req.cancelSignal?.aborted || req.isCancelRequested?.()) throw new Error(imText('imBot.text.hook.run.cancelledBeforeRun'));
        };
        check();
        if (!req.isNew && readImRuntimePorts().sessionControl.isSessionInTurn(req.sessionId)) {
          return sessionBusyBeforeDispatchOutcome(Date.now() - startedAt);
        }
        const live = maker.getSession(req.sessionId);
        if (
          live &&
          (Boolean(live.imProjectQuery) !== Boolean(projectQuery) ||
            (Boolean(projectQuery) &&
              (req.isNew ||
                !workingDirEquals(live.workDir, workingDir) ||
                (live.agentKind !== undefined && live.agentKind !== effectiveAgentKind) ||
                (live.agentDeviceId !== undefined && (live.agentDeviceId ?? null) !== (agentDeviceId ?? null)))))
        ) {
          if (await maker.closeSessionIfCurrent(live, 'runtime-refresh', { onlyIfIdle: true }) !== 'closed') {
            return sessionBusyBeforeDispatchOutcome(Date.now() - startedAt);
          }
          check();
        }
        if (projectQuery) {
          if (req.isNew) workingDir = await access.scratch();
          check();
        } else {
          if (!req.isNew && workspaceHandoff === undefined) {
            const history = await listMessagesForAgentHandoff(req.sessionId, 400);
            if (history.length) workspaceHandoff = buildHandoffText(history, { fromLabel: 'Cindy', toLabel: 'Cindy' });
          }
          check();
          releaseCurrentSendLock();
          const prepared = await access.prepare();
          let bound = false;
          try {
            check();
            try {
              currentReleaseSendLock = await readImRuntimePorts().sessionControl.acquirePendingAgentSwitchForDirectSend(
                req.sessionId,
                req.cancelSignal,
                undefined,
                undefined,
                hookReqHasImages ? { hasImages: true } : undefined,
              );
            } catch (lockErr) {
              if (isSessionRunningError(lockErr)) {
                await prepared.cleanup().catch(() => undefined);
                return sessionBusyBeforeDispatchOutcome(Date.now() - startedAt);
              }
              throw lockErr;
            }
            check();
            if (!req.isNew && readImRuntimePorts().sessionControl.isSessionInTurn(req.sessionId)) {
              await prepared.cleanup().catch(() => undefined);
              return sessionBusyBeforeDispatchOutcome(Date.now() - startedAt);
            }
            const readAndValidatePreparedRow = async (stage: string) => {
              let row: Awaited<ReturnType<typeof getSessionRowSnapshotStrict>> = null;
              try {
                row = await getSessionRowSnapshotStrict(req.sessionId);
              } catch (readError) {
                log.warn(
                  `Failed to re-read session row after ${stage} (sessionId=${req.sessionId}): ${describeErrorChain(readError)}`,
                );
                throw new Error(imText('imBot.text.hook.run.liveSessionDirUnmapped'), { cause: readError });
              }
              check();
              if (
                !row ||
                row.status !== 'active' ||
                row.worktreePath ||
                row.remoteHostId ||
                !row.workingDir ||
                !workingDirEquals(row.workingDir, workingDir) ||
                !workingDirEquals(queryRoot(req.sessionId, row) ?? row.workingDir, access.root)
              ) {
                throw new Error(imText('imBot.text.hook.run.liveSessionDirUnmapped'));
              }
              return row;
            };
            let refreshedRow: Awaited<ReturnType<typeof getSessionRowSnapshotStrict>> = null;
            if (!req.isNew) {
              refreshedRow = await readAndValidatePreparedRow('worktree preparation');
            } else {
              check();
            }
            let nextAgentKind = refreshedRow?.agentKind
              ? dbToMakerEngineKind(refreshedRow.agentKind)
              : effectiveAgentKind;
            let nextAgentDeviceId = refreshedRow?.agentDeviceId !== undefined
              ? (refreshedRow.agentDeviceId ?? null)
              : agentDeviceId;
            const liveAfterPrepare = maker.getSession(req.sessionId);
            let closedLiveAfterPrepare = false;
            if (
              liveAfterPrepare &&
              (Boolean(liveAfterPrepare.imProjectQuery) !== Boolean(projectQuery) ||
                !workingDirEquals(liveAfterPrepare.workDir, prepared.path) ||
                (liveAfterPrepare.agentKind !== undefined && liveAfterPrepare.agentKind !== nextAgentKind) ||
                (liveAfterPrepare.agentDeviceId !== undefined &&
                  (liveAfterPrepare.agentDeviceId ?? null) !== (nextAgentDeviceId ?? null)))
            ) {
              if (await maker.closeSessionIfCurrent(liveAfterPrepare, 'runtime-refresh', { onlyIfIdle: true }) !== 'closed') {
                await prepared.cleanup().catch(() => undefined);
                return sessionBusyBeforeDispatchOutcome(Date.now() - startedAt);
              }
              closedLiveAfterPrepare = true;
              check();
            }
            if (closedLiveAfterPrepare && !req.isNew) {
              refreshedRow = await readAndValidatePreparedRow('closing live session');
              nextAgentKind = refreshedRow.agentKind
                ? dbToMakerEngineKind(refreshedRow.agentKind)
                : effectiveAgentKind;
              nextAgentDeviceId = refreshedRow.agentDeviceId !== undefined
                ? (refreshedRow.agentDeviceId ?? null)
                : agentDeviceId;
            }
            if (checkoutForGroup) {
              if (!hasGroupProjectAccess() || (!req.isNew && (refreshedRow?.permissionMode !== 'bypassPermissions' || refreshedRow.planModeEnabled))) {
                throw new Error(imText('imBot.text.hook.dispatch.worktreeRetry'));
              }
            }
            if (!req.isNew && refreshedRow && refreshedRow.workingDir) {
              const persistedRoot = queryRoot(req.sessionId, refreshedRow) ?? refreshedRow.workingDir;
              await bindHookWorktree(
                req.sessionId,
                refreshedRow.workingDir,
                persistedRoot,
                prepared.path,
                check,
              );
              bound = true;
              check();
              const previousAgentKind = effectiveAgentKind;
              const previousModel = model;
              effectiveAgentKind = nextAgentKind;
              agentDeviceId = nextAgentDeviceId;
              if (typeof refreshedRow.model === 'string' && refreshedRow.model.trim()) {
                model = refreshedRow.model;
              }
              if (typeof refreshedRow.permissionMode === 'string' && refreshedRow.permissionMode) {
                permissionMode = refreshedRow.permissionMode as PermissionMode;
              }
              if (effectiveAgentKind === 'acp') {
                rowProviderId = refreshedRow.providerId ?? null;
                providerId = rowProviderId;
                if (refreshedRow.effort) effort = refreshedRow.effort as Effort;
                else if (refreshedRow.effort !== undefined) effort = undefined;
                companionFastMode = undefined;
              } else {
                const runtimeOverride = getSessionRuntimeStartOverride(
                  req.sessionId,
                  effectiveAgentKind,
                  agentDeviceId,
                );
                providerId = runtimeOverride.providerId === undefined
                  ? (refreshedRow.providerId ?? null)
                  : runtimeOverride.providerId;
                rowProviderId = providerId;
                if (runtimeOverride.model) model = runtimeOverride.model;
                const nextEffort = runtimeOverride.model
                  ? runtimeOverride.effort
                  : (refreshedRow.effort !== undefined ? ((refreshedRow.effort || undefined) as Effort | undefined) : effort);
                effort = nextEffort;
                if (runtimeOverride.fastMode !== undefined || refreshedRow.fastMode !== undefined) {
                  companionFastMode = runtimeOverride.fastMode ?? refreshedRow.fastMode ?? false;
                  setSessionFastMode(req.sessionId, companionFastMode);
                }
                if (runtimeOverride.model || refreshedRow.effort !== undefined) {
                  setSessionEffort(req.sessionId, nextEffort);
                }
              }
              if (model !== previousModel || effectiveAgentKind !== previousAgentKind) {
                effectiveModel = model?.trim()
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
              }
              const storedPath = normalizeWorkingDirForStorage(prepared.path) ?? prepared.path;
              ports.updateQueuedWorkingDir?.(req.sessionId, storedPath);
              runtime.sessionPatched(req.sessionId, { workingDir: storedPath, worktreePath: storedPath, sdkSessionId: null });
            }
            access.activated(prepared.path);
            workingDir = prepared.path;
            resumeSessionId = undefined;
          } catch (error) {
            if (!bound) await prepared.cleanup().catch(() => undefined);
            throw error;
          }
        }
      }

      let session: Awaited<ReturnType<ReturnType<ImRuntimePorts['maker']>['createSession']>>;
      const createOpts: Parameters<ReturnType<ImRuntimePorts['maker']>['createSession']>[0] = {
        id: req.sessionId,
        agentKind: effectiveAgentKind,
        workingDir,
        ...(projectQuery && access ? {
          readOnlyTools: true as const, imProjectQuery: projectQuery, projectDir: access.root,
          extraDirs: [access.root, ...await readableAttachmentDirs(ports, req.sessionId, log)],
        } : {}),
        model: effectiveModel,
        ...(agentDeviceId ? { agentDeviceId } : {}),
        ...(providerId !== null ? { providerId } : {}),
        ...(effort ? { effort } : {}),
        permissionMode,
        ...(companionFastMode !== undefined ? { fastMode: companionFastMode } : {}),
        ...(req.isNew && req.workspaceKind !== undefined
          ? { workspaceKind: req.workspaceKind }
          : {}),
        title: req.isNew ? (req.title ?? undefined) : undefined,
        ...((req.isNew || req.companionBotId)
          ? {
              vendorOptions: {
                source:
                  req.source?.im === 'telegram'
                    ? 'telegram'
                    : req.source?.im === 'x'
                      ? 'x'
                      : req.source?.im === 'feishu'
                        ? 'feishu-hook'
                        : req.source?.im === 'discord'
                          ? DISCORD_HOOK_SESSION_SOURCE
                          : req.source?.im === 'wecom'
                            ? WECOM_HOOK_SESSION_SOURCE
                            : req.source?.im === 'dingtalk'
                              ? DINGTALK_HOOK_SESSION_SOURCE
                              : req.source?.im === 'taptap'
                                ? TAPTAP_HOOK_SESSION_SOURCE
                                : 'slack-hook',
              },
            }
          : {}),
        resumeSessionId,
      };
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
        const reason =
          normalizedExplicit &&
          normalizedExplicit !== 'agent-start-failed' &&
          normalizedExplicit !== 'provider-rejected-before-dispatch' &&
          (normalizedExplicit !== 'turn-failed' || !remoteReason)
            ? normalizedExplicit
            : remoteReason ?? normalizedExplicit;
        return fail(message, '', reason);
      };
      const applyRecoveredRowToCreateOpts = (
        recovered: NonNullable<Awaited<ReturnType<typeof getSessionRowSnapshot>>>,
        options: { forModelGroupSwitch: boolean; updateProviderStore: boolean },
      ): void => {
        const recoveredAgentKind = recovered.agentKind
          ? dbToMakerEngineKind(recovered.agentKind)
          : effectiveAgentKind;
        effectiveAgentKind = recoveredAgentKind;
        createOpts.agentKind = recoveredAgentKind;
        if (recovered.model) createOpts.model = recovered.model;
        if (recovered.agentDeviceId) createOpts.agentDeviceId = recovered.agentDeviceId;
        else if (recovered.agentDeviceId === null || options.forModelGroupSwitch) {
          delete createOpts.agentDeviceId;
        }
        agentDeviceId = createOpts.agentDeviceId ?? null;
        if (recovered.permissionMode) createOpts.permissionMode = recovered.permissionMode as PermissionMode;
        if (recovered.sdkSessionId !== undefined || options.forModelGroupSwitch) {
          createOpts.resumeSessionId = recovered.sdkSessionId ?? undefined;
        }
        if (recoveredAgentKind === 'acp') {
          if (recovered.providerId !== undefined || options.forModelGroupSwitch) {
            createOpts.providerId = recovered.providerId ?? null;
          }
          if (recovered.effort) createOpts.effort = recovered.effort as Effort;
          else if (recovered.effort !== undefined || options.forModelGroupSwitch) delete createOpts.effort;
          delete createOpts.fastMode;
        } else {
          const runtimeOverride = getSessionRuntimeStartOverride(req.sessionId, recoveredAgentKind, createOpts.agentDeviceId);
          const nextProviderId = runtimeOverride.providerId === undefined
            ? (recovered.providerId !== undefined ? recovered.providerId : (createOpts.providerId ?? null))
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
          if (options.updateProviderStore) {
            setSessionProvider(req.sessionId, nextProviderId);
          }
        }
        rowProviderId = createOpts.providerId ?? null;
        sessionProviderId = rowProviderId;
      };
      const refreshCreateOptsFromRecoveredRow = async (forModelGroupSwitch: boolean): Promise<void> => {
        createOpts.resumeSessionId = undefined;
        const recovered = await getSessionRowSnapshotStrict(req.sessionId);
        assertAccount?.();
        if (!recovered || recovered.status === 'deleted' || recovered.status === 'archived') {
          throw new Error('The task route changed');
        }
        applyRecoveredRowToCreateOpts(recovered, { forModelGroupSwitch, updateProviderStore: true });
      };
      const syncCreateOptsForSameSourceRetry = async (): Promise<{ routeChanged: boolean }> => {
        const recovered = await getSessionRowSnapshot(req.sessionId);
        assertAccount?.();
        if (recovered) {
          if (recovered.status === 'deleted' || recovered.status === 'archived') {
            throw new Error('The task route changed');
          }
          const prevAgentKind = effectiveAgentKind;
          const prevProviderId = createOpts.providerId ?? null;
          applyRecoveredRowToCreateOpts(recovered, { forModelGroupSwitch: false, updateProviderStore: false });
          const routeChanged =
            effectiveAgentKind !== prevAgentKind || (createOpts.providerId ?? null) !== prevProviderId;
          if (routeChanged && effectiveAgentKind !== 'acp') {
            setSessionProvider(req.sessionId, createOpts.providerId ?? null);
          }
          return { routeChanged };
        }
        const meta = await maker.getSessionMeta(req.sessionId).catch(() => null);
        assertAccount?.();
        if (!meta) {
          throw new Error('The task route changed');
        }
        createOpts.resumeSessionId = meta.sdkSessionId || undefined;
        return { routeChanged: false };
      };
      let startupFallbackAttempts = 0;
      const startupSourceSwitchState: {
        current: { sourceSwitch?: { from: string; to: string }; cause: ModelGroupSwitchCause } | null;
      } = { current: initialSourceSwitch };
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
      const startNewSession = async () => {
        const token = resolved?.modelGroupStart;
        const bridge = token ? getModelGroupStartBridge() : null;
        const shared = token && bridge && effectiveAgentKind === 'acp' && isProviderShareAgentDeviceId(agentDeviceId);
        let lastRejection: unknown;
        const attempted = new Set<string>();
        const current = () => !req.cancelSignal?.aborted && !req.isCancelRequested?.() && accountStillCurrent();
        const canRetry = async () => {
          if (!current() || initialSessionCreated) return false;
          const absent = await getSessionRowSnapshotStrict(req.sessionId).then(row => row === null, error => {
            warnStartupFailure('read-session', error);
            return false;
          });
          return absent && current() && !maker.getSession(req.sessionId) && !runtime.sessionControl.isSessionInTurn(req.sessionId);
        };
        try {
          while (true) {
            const result = await openChannelSession(req.sessionId, newSessionRoute, async admitted => {
              sessionProviderId = admitted.providerId;
              createOpts.model = admitted.model;
              if (admitted.providerId !== null) createOpts.providerId = admitted.providerId;
              if (admitted.effort !== undefined) createOpts.effort = admitted.effort || undefined;
              if (token && bridge && !shared && accountStillCurrent()) bridge.attach(req.sessionId, token);
              if (attempted.size && !await canRetry()) throw lastRejection;
              try {
                return { session: await startSession({ ...createOpts }) };
              } catch (error) {
                if (!shared || !isSharedAcpStartRejection(error)) throw error;
                return { error };
              }
            }, assertAccount);
            if (result.session) {
              if (token && bridge && shared && accountStillCurrent()) bridge.attach(req.sessionId, token);
              return result.session;
            }
            const { error } = result;
            if (!shared || !agentDeviceId || !current()) throw error;
            lastRejection = error;
            const recovery = decideChannelFallbackRecovery({
              errorData: error, sameSourceAttempt: 0, totalAttempt: startupFallbackAttempts, hasOutput: false,
              hadInTurnOverloadRetry: false, canSwitchAccount: false, modelGroupAutoSwitch: true, fromStartupFailure: true,
            });
            if (recovery.action !== 'switch-model-group' || !recovery.accountUnavailable || !await canRetry()) throw error;
            attempted.add(agentDeviceId);
            const next = await bridge.retrySharedAcp(token, attempted, hookReqHasImages).catch(routeError => {
              warnStartupFailure('resolve-route', routeError);
              return null;
            });
            if (!next?.route.agentDeviceId || !current()) throw error;
            startupFallbackAttempts += 1;
            startupSourceSwitchState.current = { cause: recovery.cause };
            agentDeviceId = next.route.agentDeviceId;
            const route = {
              agentDeviceId, providerId: next.route.providerId,
              effort: (next.route.effort ?? resolved?.inheritedEffort) as Effort | undefined,
            };
            Object.assign(newSessionRoute, route);
            Object.assign(createOpts, route);
          }
        } finally {
          if (token && shared) bridge?.discard(token);
        }
      };
      if (req.createOnly) {
        if (!req.isNew) return fail('create-only requires a new task');
        try {
          const admittedProviderId = await openChannelSession(
            req.sessionId,
            newSessionRoute,
            async (admitted) => {
              await ports.createDraft({
                id: req.sessionId,
                agentKind: effectiveAgentKind,
                workDir: workingDir,
                ...(projectQuery && access ? { projectDir: access.root } : {}),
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
        if (!req.isNew) {
          await whenUserPromptInvalidationSettled();
          const existing = readImRuntimePorts().maker().getSession(req.sessionId);
          if (existing?.hasPendingSoftRetirement?.() && !existing.isTurnRunning()) {
            await existing.closeAfterCurrentTurn({ soft: true }).catch(() => {});
          }
        }
        session = req.isNew
          ? await startNewSession()
          : await startReusedSessionWithFallback();
      } catch (err) {
        if (req.isNew && ports.getWorktree(req.sessionId)) {
          void ports.removeWorktree(req.sessionId).catch(() => undefined);
        }
        return await formatHookFailure(err);
      }

      let driftedRecycled = false;
      if (session.agentKind !== 'acp') {
        try {
          driftedRecycled = await maker.recyclePiRuntimeIfResourcesDrifted(session);
        } catch {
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
          if (req.isNew && ports.getWorktree(req.sessionId)) {
            void ports.removeWorktree(req.sessionId).catch(() => undefined);
          }
          return await formatHookFailure(err);
        }
      }

      let fenceRetired = false;
      if (session.hasStartedClosing?.()) {
        fenceRetired = true;
      } else if ((session.hasPendingSoftRetirement?.() ?? false) && !session.isTurnRunning()) {
        const retired = await session
          .closeAfterCurrentTurn({ soft: true })
          .catch(() => undefined);
        fenceRetired = retired === 'closed';
      }
      if (fenceRetired) {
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
            : await startSession(createOpts);
        } catch (err) {
          if (req.isNew && ports.getWorktree(req.sessionId)) {
            void ports.removeWorktree(req.sessionId).catch(() => undefined);
          }
          return fail(err instanceof Error ? err.message : String(err));
        }
        if (session.hasStartedClosing?.()) {
          return fail(imText('imBot.text.hook.run.rebuiltButRetired'));
        }
      }
      if (session.agentKind !== 'acp') {
        if (req.isNew) {
          if (sessionProviderId && accountStillCurrent()) {
            setSessionProvider(session.id, sessionProviderId);
          }
        } else {
          hydrateSessionProvider(session.id, rowProviderId);
        }
      }

      if (req.isCancelRequested?.()) {
        return {
          status: 'error',
          finalText: '',
          errorMessage: imText('imBot.text.hook.run.cancelledBeforeRun'),
          durationMs: Date.now() - startedAt,
        };
      }

      if (!req.isNew && req.isDirAuthorized && !req.isDirAuthorized(session.workDir)) {
        log.warn(
          `hook run aborted: live session ${req.sessionId} runs in a directory that is no longer in the workspace map`,
        );
        return fail(imText('imBot.text.hook.run.liveSessionDirUnmapped'));
      }

      readImRuntimePorts().sessionControl.wireSessionToIpcExternal(session);

      const ownInteractionIds = new Set<string>();
      const pendingInteractionNotices = new Map<string, string>();
      let interactionRouteLease: InteractionRouteLease | null = null;
      const headlessTurn = {
        closed: false,
        release: null as (() => void) | null,
      };
      const markHeadlessTurnDispatched = (): void => {
        if (headlessTurn.closed || headlessTurn.release) return;
        headlessTurn.release = ports.beginHeadlessGhostSetupTurn(session.id);
      };
      let activeObserver: HookTurnObserver | null = null;
      const handleHookInteraction: InteractionHandler = async (ireq, sharedPermission) => {
        if (req.onInteraction) {
          const sendCard = req.onInteraction;
          const sendCancel = req.onInteractionCancel;
          const composed = composeInteractionCard(ireq);
          if (!composed) {
            if (ireq.kind === 'plan_review') {
              return {
                kind: 'plan_review',
                behavior: 'deny',
                reason: 'not_renderable',
                dismissed: true,
              };
            }
            if (ireq.kind === 'permission') {
              return { kind: 'permission', behavior: 'deny', reason: 'not_renderable' };
            }
            return { kind: 'ask_user_question', answers: {} };
          }
          ownInteractionIds.add(ireq.requestId);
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
      let releaseFeishuCards: (() => void) | undefined;
      let releaseXCompanionScope: (() => void) | undefined;
      let activeHookTurnScope: (HookTurnScope & { inputClientId?: string }) | undefined;
      let hookUserMessagePersisted = Boolean(req.worktreeContinuation || req.busyRetryInputId);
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
        pendingInteractionNotices.clear();
        releaseTelegramGroupTurn();
        releaseGroupHistory();
      };
      const finalizeInteractions = (): void => {
        headlessTurn.closed = true;
        releaseAttemptResources();
      };
      if (req.isNew && accountStillCurrent()) {
        await ports.touchUserSendInDb(session.id).catch((err) => {
          log.warn(
            `hook touchUserSend failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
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
      if (req.isNew && accountStillCurrent()) {
        const wtMeta = ports.getWorktree(session.id);
        if (wtMeta) {
          void ports.setWorktreePathInDb(session.id, wtMeta.path);
        }
      }

      const extraImageAbsPaths: string[] = [];
      const allowedFileRoots = session.remoteHostId ? [] : [workingDir];
      const useTelegramProgressParity = req.source?.im === 'telegram';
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
        if (projectQuery && session.imProjectQuery?.requested) return;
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

      const origin = {
        kind: 'scheduler',
        scheduleId: `hook:${req.origin.connectionId}`,
        scheduleName: `Hook · ${req.origin.connectionName}`,
        ...(req.source?.im ? { surface: 'im' as const } : {}),
      } as const;

      const attachmentKey = req.attachmentPreparationKey;
      let preparation = attachmentKey ? attachmentWriteReceipts.get(attachmentKey) : undefined;
      if (attachmentKey && (preparation?.sessionId !== session.id || preparation.attachments !== req.attachments)) {
        preparation = { sessionId: session.id, attachments: req.attachments, writes: createAttachmentWriteReceipts() };
        attachmentWriteReceipts.set(attachmentKey, preparation);
      }
      const { inboundAttachmentFailures, imageBlocks, imageRefs, fileBlocks, fileRefs, readOnlyAttachmentPaths } =
        await prepareInboundAttachments(ports, session.id, req.attachments, log, preparation?.writes, req);
      const contextImageBlocks: UserContentBlock[] = [];
      for (const img of req.contextImages ?? []) {
        contextImageBlocks.push({ type: 'image', path: img.absPath, mimeType: img.mimeType });
        readOnlyAttachmentPaths.push(img.absPath);
      }
      const publicCompanionNote = req.companionBotId && req.source?.im === 'x'
        ? '\n[渠道说明] 本轮是用户通过官方 X 账号绑定发起的公开提问，最终回答将公开回帖。请勿公开伙伴记忆或工作目录中的私人信息。回复由当前 X 通道投递，不要另用 X Manager 发帖。'
        : '';
      const promptWithNote = `${req.prompt}\n\n${buildHookPromptNote(req.source?.im, !!req.uploadAttachment, req.uploadAttachment?.maxBytes)}${publicCompanionNote}`;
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
              ...(projectQuery ? imageBlocks.map(withManagedImageUrl) : imageBlocks),
              ...fileBlocks,
              ...(projectQuery ? contextImageBlocks.map(withManagedImageUrl) : contextImageBlocks),
            ]
          : promptWithNote;
      const originalContent = replacementHandoff
        ? (prependHandoffToUserMessage(
            { type: 'user', content: sendContentBase },
            replacementHandoff,
          ) as UserMessage).content
        : sendContentBase;
      let projectRules: string | undefined;
      if (projectQuery && access && isFirstTurn) {
        assertAccount?.();
        access.assertCurrent();
        projectRules = await readProjectQueryRules(access.root, log);
      }
      if (session.imProjectQuery) session.imProjectQuery.requested = false;
      const sendContent = projectQuery
        ? (prependNoteToWireUserMessage(
            { type: 'user', content: originalContent },
            projectRules
              ? `${projectQuery.note}\n\nFollow the authorized project root's AGENTS.md within the current read-only permissions.\n<project_rules>\n${projectRules}\n</project_rules>`
              : projectQuery.note,
          ) as UserMessage).content
        : workspaceHandoff
          ? (prependHandoffToUserMessage({ type: 'user', content: originalContent }, workspaceHandoff) as UserMessage).content
          : originalContent;
      const userText = req.userText ?? req.source?.userText ?? req.prompt;
      const userMessageContent =
        imageRefs.length > 0 || fileRefs.length > 0
          ? { text: userText, images: imageRefs, files: fileRefs }
          : isValidJsonString(userText)
            ? { text: userText }
            : userText;

      const turnChangeAnchorClientId = req.worktreeContinuation?.inputId ?? req.busyRetryInputId ?? randomUUID();
      let turnChangeSetStarted = false;
      const trustedChannelOrigin = mainOwnedChannelOrigin(req.source?.im);
      const ownerHookSource = ownerAuthenticatedHookSource(req.source?.im);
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
        req.projectAccess?.assertCurrent();
        if (req.source?.im === 'feishu') releaseFeishuCards = beginOfficialCardTurn(session.id, session.instanceId, req.feishuCardCaller);
        if (req.onRuntimeRecovery) bindRuntimeRecoveryNotice(session, async (text) => {
          if (readImRuntimePorts().maker().getSession(session.id) !== session) return false;
          return req.onRuntimeRecovery!(text);
        }, log);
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
            ...(req.feishuPlacementRequestId && req.source?.feishuGroup ? {
              feishuPlacementRequestId: req.feishuPlacementRequestId,
              feishuPlacementChatId: req.source.feishuGroup.chatId,
            } : {}),
            botId: req.origin.connectionId,
            laneUserId: req.origin.externalKey,
            chatId: req.origin.externalKey,
            chatKind: req.laneKind === 'group'
              || (ownerHookSource === 'slack' && !/^(?:(?:team-)?slack:)?dm:/.test(req.origin.externalKey)) ? 'group' : 'direct',
            requesterIsOwner: true,
            companion: Boolean(req.companionBotId),
            assertCurrent: () => {
              assertAccount?.();
              if (req.isCancelRequested?.() || req.cancelSignal?.aborted === true) {
                throw new Error('HOOK_TURN_CANCELLED');
              }
            },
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
        if (req.source?.im === 'taptap') {
          interactionRouteLease = beginInteractionRoute(session, {
            route: {
              sessionId: session.id,
              turnId: randomUUID(),
              origin: routeOrigin,
              interactionSurface: 'desktop',
              sourceDescription: describeInteractionSource({
                channelName: 'TapTap',
                chatId: req.source.channelName ?? 'TapTap',
                text: req.userText ?? req.source.userText ?? '',
              }),
            },
          });
          return;
        }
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
                  const answerOrigin = channelQuestionAnswerOrigin(origin, activate, ownerHookSource === 'feishu' && req.laneKind !== 'group');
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
        let userMessagePersisted = hookUserMessagePersisted;
        let providerDispatched = Boolean(req.worktreeContinuation);
        const busyOutcome = (): HookRunOutcome => ({
          ...sessionBusyBeforeDispatchOutcome(Date.now() - startedAt),
          ...(userMessagePersisted ? { busyRetryInputId: turnChangeAnchorClientId } : {}),
        });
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
          const pendingHandoff = await readImRuntimePorts().pendingHandoff.peek(session.id, req.busyRetryInputId);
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
              sharedPresenter.seedPlanHistory(toPlanSourceMessages(rows));
              const summary = summarizeOpenPlan(rows);
              return summary ? buildPlanReconcileNote(summary) : null;
            } catch {
              return null;
            }
          })() : null;
          const withPlanReconcile: UserMessage = planReconcileNote
            ? (prependNoteToWireUserMessage(withHandoff, planReconcileNote) as UserMessage)
            : withHandoff;
          const goalInactiveNote = await readImRuntimePorts().enqueueDurableWrite(session.id, `goal-inactive-read:${session.id}`, () =>
            peekGoalInactiveNote(session.id),
          ).catch(() => null);
          const outgoingMessage: UserMessage = goalInactiveNote
            ? (prependNoteToWireUserMessage(withPlanReconcile, goalInactiveNote) as UserMessage)
            : withPlanReconcile;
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
              if (isOfficialGroupTurn) {
                releaseTelegramGroupTurnLease ??= session.acquireTurnLease();
              }
            },
            beforeProviderStart: bindAttemptProviderHooks,
            onAccepted: async () => {
              markHeadlessTurnDispatched();
              assertAccount?.();
              refineHookTaskTitle(req, req.userText?.trim() || req.source?.userText?.trim() || '');
              await persistHookUserMessage();
              await readImRuntimePorts().sessionControl.beginTurnChangeSetAtDispatch(session, turnChangeAnchorClientId);
              turnChangeSetStarted = true;
              void ports.touchUserSendInDb(session.id).catch(() => undefined);
            },
          });
          if (outcome.dispatched) providerDispatched = true;
          if (pendingHandoff && outcome.dispatched) {
            readImRuntimePorts().pendingHandoff.consume(session.id);
          }
          if (outcome.dispatched && ownerHookSource === 'feishu' && req.laneKind !== 'group' && !req.worktreeContinuation) {
            try { getAgentIslandService()?.noteAcceptedUserInput(session.id); } catch (err) { log.warn(`restored question reminder update failed: ${String(err)}`); }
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
          if (!providerDispatched && isSessionRunningError(err)) return busyOutcome();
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
          releaseCurrentSendLock();
        }

        let sameSourceRetryAttempt = 0;
        let totalOverloadAttempts = startupFallbackAttempts;
        let hadAnyOutput = false;
        let forceContinuation = false;
        let firstBeatCatalogRecovery = false;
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
            if (
              !fromStartupFailure &&
              !session.remoteHostId &&
              !session.agentDeviceId &&
              isPoisonedAcpRuntimeCatalogError(errData, errReason, createOpts.providerId ?? sessionProviderId) &&
              maker.getSession(req.sessionId) === session &&
              session.hasStartedClosing?.() !== true
            ) {
              if (typeof maker.closeSessionIfCurrent === 'function') {
                await maker.closeSessionIfCurrent(session, 'runtime-refresh', { afterCurrentTurn: true })
                  .catch((error: unknown) => log.warn(poisonedAcpCloseWarning('closeSessionIfCurrent', error)));
              } else {
                await maker.closeSession(req.sessionId, 'runtime-refresh')
                  .catch((error: unknown) => log.warn(poisonedAcpCloseWarning('closeSession', error)));
              }
            }
            const collected = !fromStartupFailure && errReason === 'output-limit'
              ? await collectOutboundForFinalText(
                ports,
                session.id, turnTextsFor(observer), extraImageAbsPaths, allowedFileRoots, log, req.source?.im, req.relayXVideo, req,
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
                hasRecoverableSessionContext:
                  hadAnyOutput ||
                  (!firstBeatCatalogRecovery &&
                    (session.resumedFromNativeSession === true || Boolean(createOpts.resumeSessionId))),
                providerId: createOpts.providerId ?? sessionProviderId,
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
          const isSafetyModelSwitch = recovery.action === 'switch-model-group' && recovery.excludeCurrentModel === true;
          forceContinuation = isSafetyModelSwitch ? false : (forceContinuation || recovery.forceContinuation);
          const useContinuationPrompt = !isSafetyModelSwitch && (hadAnyOutput || forceContinuation);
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
            const fallbackResult = activeSessionControl.tryChannelModelGroupOverloadFallback
              ? await activeSessionControl.tryChannelModelGroupOverloadFallback(req.sessionId, {
                  hasImages,
                  ...(!useContinuationPrompt && userMessagePersisted ? { retryClientId: turnChangeAnchorClientId } : {}),
                  ...(recovery.accountUnavailable ? { accountUnavailable: true } : {}),
                  ...(recovery.excludeCurrentModel ? { excludeCurrentModel: true } : {}),
                  ...(recovery.locationUnavailable ? { locationUnavailable: true } : {}),
                  ...(recovery.providerGroupExhausted ? { providerGroupExhausted: true } : {}),
                  ...(recovery.fallbackReason
                    ? { fallbackReason: recovery.fallbackReason }
                    : recovery.cause !== 'overload'
                      ? { fallbackReason: recovery.cause }
                      : {}),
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
            if (recovery.firstBeatCatalog === true) firstBeatCatalogRecovery = true;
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
              const failingSession = session;
              const needsAcpTransientRebuild =
                recovery.action === 'retry-same-source' &&
                !preparedUnhealthy &&
                requiresAcpTransientRuntimeRebuild(errData, errReason, createOpts.providerId ?? sessionProviderId);
              if (
                needsAcpTransientRebuild &&
                maker.getSession(req.sessionId) === failingSession &&
                failingSession.getStatus() === 'active' &&
                failingSession.hasStartedClosing?.() !== true
              ) {
                if (typeof maker.closeSessionIfCurrent === 'function') {
                  await maker.closeSessionIfCurrent(failingSession, 'runtime-refresh');
                } else {
                  await maker.closeSession(req.sessionId, 'runtime-refresh');
                }
                assertAccount?.();
              }
              const needsRouteRefresh = recovery.action === 'switch-model-group' || preparedUnhealthy;
              let syncedRouteChanged = false;
              if (needsRouteRefresh) {
                await refreshCreateOptsFromRecoveredRow(recovery.action === 'switch-model-group');
              } else {
                const synced = await syncCreateOptsForSameSourceRetry();
                syncedRouteChanged = synced.routeChanged;
              }
              if (req.isCancelRequested?.()) {
                notifyTurnTerminalOnce();
                return fail(imText('imBot.text.hook.run.cancelledBeforeRun'), '', observer.errorReason);
              }
              session = await startSession(createOpts);
              if (session.agentKind !== 'acp') {
                if (needsRouteRefresh || syncedRouteChanged) {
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
              if (retryOutcome.dispatched) providerDispatched = true;
              if (retryPendingHandoff && retryOutcome.dispatched) {
                readImRuntimePorts().pendingHandoff.consume(session.id);
              }
              if (!retryOutcome.dispatched) {
                if (retryTurnChangeSetStarted) clearPendingTurnChangeSets(session.id);
                observer.stop();
                const retryStartupErrData = buildHookStartupRejectionData(retryOutcome);
                if (
                  readImRuntimePorts().sessionControl.tryChannelModelGroupOverloadFallback &&
                  isChannelFallbackCandidateError(retryStartupErrData, retryOutcome.reason, createOpts.providerId ?? sessionProviderId)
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
              if (!providerDispatched && isSessionRunningError(retryErr)) return busyOutcome();
              const retryErrMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
              if (
                readImRuntimePorts().sessionControl.tryChannelModelGroupOverloadFallback &&
                isChannelFallbackCandidateError(retryErr, undefined, createOpts.providerId ?? sessionProviderId)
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
        finalizeInteractions();
      }

      if (projectQuery && session.imProjectQuery?.requested && req.projectAccess) {
        req.projectAccess.assertCurrent();
        const history = await listMessagesForAgentHandoff(req.sessionId, 400);
        const current = history.findIndex(row => row.clientId === turnChangeAnchorClientId);
        const prior = current < 0 ? history : history.slice(0, current);
        const handoff = prior.length ? buildHandoffText(prior, { fromLabel: 'Cindy', toLabel: 'Cindy' }) : '';
        return { status: 'ok', finalText: '', errorMessage: null, durationMs: Date.now() - startedAt,
          requestWorktree: { inputId: turnChangeAnchorClientId, handoff } };
      }
      const collected = await collectOutboundForFinalText(
        ports,
        session.id,
        turnTextsFor(observer),
        extraImageAbsPaths,
        allowedFileRoots,
        log,
        req.source?.im,
        req.relayXVideo, req,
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
      const session = readImRuntimePorts().maker().getSession(req.sessionId);
      if (!session) {
        log.warn(
          `hook continuation: live session vanished right before dispatch (${req.sessionId})`,
        );
        req.onAbandon();
        return () => undefined;
      }
      return beginContinuationWatch(ports, session, req, log);
    },
  } satisfies HookSessionRunner;

  const lockedRunner: HookSessionRunner = {
    ...runner,
    async run(req) {
      if (req.isNew) return runner.run(req);
      const movedNotice = taskMoveImNotice(req.sessionId);
      if (movedNotice) return { status: 'error' as const, finalText: '', errorMessage: movedNotice, durationMs: 0 };
      const hookReqHasImages = Boolean(req.attachments?.some((a) => a.mimeType?.startsWith('image/')));
      const isCurrent = () => !req.isCancelRequested?.() && req.cancelSignal?.aborted !== true;
      const cancelledOutcome = (): HookRunOutcome => ({
        status: 'error', finalText: '', errorMessage: imText('imBot.text.hook.run.cancelledBeforeRun'), durationMs: 0,
      });
      const reportPreDispatchFailure = async (err: unknown): Promise<HookRunOutcome> => {
        if (isSessionRunningError(err)) return sessionBusyBeforeDispatchOutcome(0);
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
      let preDispatchSourceSwitch: { sourceSwitch?: { from: string; to: string }; cause: ModelGroupSwitchCause } | null = null;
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
              if (fallbackResult.outcome === 'switched') {
                preDispatchSourceSwitch = { sourceSwitch: fallbackResult.sourceSwitch, cause: decision.cause };
                return 'switched';
              }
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
              if (fallbackResult.outcome === 'switched') {
                preDispatchSourceSwitch = { sourceSwitch: fallbackResult.sourceSwitch, cause: decision.cause };
                return 'switched';
              }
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
      const overrides: HookDispatchOverrides = {
        agentKind: req.agentKind, model: req.model,
        effort: req.effort, permissionMode: req.permissionMode,
      };
      const workspace = { alias: req.workspaceAlias, teamId: req.source?.teamId ?? null };
      const follower = createDefaultRouteFollower({
        label: 'hook',
        ownsRow: (row) => workspace.alias !== undefined && isHookDefaultRouteRow(row),
        fingerprint: () => hookDefaultsFingerprint(hookDefaultInputs(overrides, req.source?.im, workspace)),
        resolveTarget: async (providers, _row, options) => {
          const resolved = await resolveNewSessionConfig(ports, overrides, log, req.source?.im, workspace, providers, false, options);
          return { ...resolved, effort: resolved.effort ?? null };
        },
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
        if (ports.ensureImWorktreeReady && !req.companionBotId &&
          !await ports.ensureImWorktreeReady(req.sessionId, req.workingDir)) {
          return { status: 'error', finalText: '', errorMessage: imText('imBot.text.hook.run.liveSessionDirUnmapped'), durationMs: 0 };
        }
        if (!isCurrent()) return cancelledOutcome();
        return await runner.run(req, releaseOnce, preDispatchSourceSwitch);
      } finally {
        releaseOnce();
      }
    },
  };
  return { ...lockedRunner, run: req => {
    const scope = readImRuntimePorts().withInputAttempt;
    const execute = async (): Promise<HookRunOutcome> => {
      const first = await lockedRunner.run(req);
      if (!first.requestWorktree || !req.projectAccess) return first;
      req.projectAccess.assertCurrent();
      return lockedRunner.run({ ...req, isNew: false, worktreeContinuation: first.requestWorktree,
        onProviderAccepted: undefined, replacementOfSessionId: undefined, replacementPrompt: undefined });
    };
    return scope ? scope(execute) : execute();
  } };
}

function beginContinuationWatch(
  ports: HookSessionRunnerPorts,
  session: HookSession,
  req: HookContinuationWatchRequest,
  log: { info(msg: string): void; warn(msg: string): void },
): () => void {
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
  const presenter = createTurnPresenter({
    mode: 'finalized-segments',
    renderCapabilities: EXTERNAL_IM_RENDER_CAPABILITIES,
    onProgress: (text, meta) => {
      if (claimed) req.onProgress(text, meta);
    },
    ...(useTelegramProgressParity ? { progressBodyMode: 'whole' as const } : {}),
  });
  const presenterPlanHistoryReady = seedPresenterPlanHistory(session.id, presenter, log);
  const observer = observeHookTurn(session, {
    presenter,
    onTurnTerminal: req.onSettling,
    renderCapabilities: EXTERNAL_IM_RENDER_CAPABILITIES,
    ...(useTelegramProgressParity
      ? { progressBodyMode: 'whole' as const, flushProgressOnDone: true }
      : {}),
    onToolResult: (fullText) => {
      if (allowedFileRoots.length > 0) collectOutboundMedia(fullText, extraImageAbsPaths, log, req.source?.im);
    },
    onSilentStopSettled: (...args) => readImRuntimePorts().sessionControl.onSilentStopSettled(...args),
    log,
  });

  claimed = true;
  req.onClaim();

  const settle = (errorMessage: string | null): void => {
    if (settled) return;
    settled = true;
    observer.stop();
    presenter.stopProgress();
    req.onSettling?.();
    if (!claimed) {
      req.onAbandon();
      return;
    }
    void (async () => {
      await presenterPlanHistoryReady;
      if (errorMessage !== null && observer.errorReason !== 'output-limit') {
        const process = observer.processRecord();
        req.onEnd({
          status: 'error',
          finalText: '',
          errorMessage,
          ...(observer.errorReason ? { errorReason: observer.errorReason } : {}),
          durationMs: Date.now() - startedAt,
          ...(process ? { process } : {}),
        });
        return;
      }
      const collected = await collectOutboundForFinalText(
        ports,
        session.id,
        turnTextsFor(observer),
        extraImageAbsPaths,
        allowedFileRoots,
        log,
        req.source?.im, undefined, req,
      );
      const process = observer.processRecord();
      req.onEnd({
        status: errorMessage === null ? 'ok' : 'error',
        finalText: collected.finalText,
        errorMessage,
        ...(errorMessage !== null && observer.errorReason ? { errorReason: observer.errorReason } : {}),
        durationMs: Date.now() - startedAt,
        ...(collected.attachments !== undefined ? { attachments: collected.attachments } : {}),
        ...(process ? { process } : {}),
      });
    })();
  };

  observer.finished.then(
    () => settle(null),
    (err: unknown) => settle(err instanceof Error ? err.message : String(err)),
  );

  return () => {
    settle(claimed ? 'hook continuation cancelled' : null);
  };
}
