import { assembleSystemPromptSections, resolveAgentCredentialMode, TASK_SYSTEM_PROMPT, type EngineKind, type Maker } from '@cindy/maker-core';
import { and, eq, ne } from 'drizzle-orm';
import { parseRuntimePluginSettings } from '../../shared/pluginRuntime.js';
import { RuntimePluginControlError, type createRuntimePluginControl } from '../cindy-brain/runtimeControl.js';
import { resolveGhostUserHookModel, withGhostUserHookModel } from '../cindy-brain/subscriptionGateway.js';
import type { createRuntimePluginHost } from '../cindy-brain/runtimePluginHostCore.js';
import { isAnthropicWireModel } from '../maker-host/claude-gateway-config.js';
import { hasClaudeNativeLogin as defaultHasClaudeNativeLogin } from '../maker-host/claude-native-auth.js';
import { hasCompanionPayloadPlugins, readCompanionPayloadGrants, readRuntimePluginSettings, readTaskRuntimePluginSettings, setCompanionPayloadPlugin, type writeRuntimePluginSettings as WriteRuntimePluginSettings } from '../maker-host/runtime-plugin-settings.js';
import { withRehydrateCloseSuppressed } from '../maker-host/rehydrateCloseSuppression.js';
import { createHostSendFailure } from '../maker-host/send-outcome.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { AgentInputCoordinatorDeps } from './agent-input-coordinator.js';
import type { MakerSendTransactionDeps } from './makerSendTransaction.js';
import { readCompanionPayloadTargets } from './companionPayloadPluginScope.js';
import { companionPayloadPlugins } from './companionPayloadPluginsCore.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { botProfiles } from '../localDb/schema.js';
import { activeDataOwnerId, isOwnerBoundaryPending, ownerGeneration } from '../ownerContext.js';
import {
  createTaskRuntimePlugins,
  formatRuntimePluginControlFailureMessage,
  logRuntimePluginSendRejection,
} from './runtimePlugins.js';
import type { MakerSessionCreateOpts as CreateOpts } from './sessionRequest.js';
import type { createReadSessionRuntimeProfiles } from './sessionRuntimeSelectionLanding.js';
import { stagedSelectionProfile } from './sessionRuntimeHarnessSelection.js';
import type { PendingAgentSwitchIntent } from './sessionAgentSwitchHandler.js';

type PluginHost = ReturnType<typeof createRuntimePluginHost>;
type ReadProfiles = ReturnType<typeof createReadSessionRuntimeProfiles>;

export function createRuntimePluginTaskPrompt({ maker, ghostTaskSystemPrompt, readSessionRuntimeProfiles }: {
  maker: Pick<Maker, 'createSession' | 'getSession' | 'closeSession'> & Partial<Pick<Maker, 'getSessionMeta'>>;
  ghostTaskSystemPrompt: PluginHost['ghostTaskSystemPrompt'];
  readSessionRuntimeProfiles: ReadProfiles;
}) {
  const appliedTaskPrompts = new WeakMap<Awaited<ReturnType<typeof maker.createSession>>, string>();
  const readTaskPrompt = (sessionId: string, agentKind: EngineKind, agentDeviceId?: string | null) =>
    agentKind === 'acp'
      ? ''
      : ghostTaskSystemPrompt(sessionId, agentKind === 'claude-code' ? 'cc' : agentKind, !(agentKind === 'pi' && agentDeviceId));
  const createSessionWithRuntimePlugins = (o: CreateOpts, signal?: AbortSignal, observer?: Parameters<Maker['createSession']>[2]) => {
    if (o.id && maker.getSession(o.id)) return maker.createSession(o, signal, observer);
    const taskPrompt = o.id ? readTaskPrompt(o.id, o.agentKind, o.agentDeviceId) : '';
    if (!taskPrompt) return maker.createSession(o, signal, observer);
    const runtimeOpts = { ...o,
      ...(o.agentKind === 'pi' ? { [TASK_SYSTEM_PROMPT]: taskPrompt } : {
        userPrompt: assembleSystemPromptSections(o.userPrompt?.trim() ?? '', [{ name: 'task', order: 0, text: taskPrompt }]),
      }),
    };
    return maker.createSession(runtimeOpts, signal, observer).then(session => {
      appliedTaskPrompts.set(session, taskPrompt);
      return session;
    });
  };
  const prepareTaskPromptForSend = (sessionId: string): Promise<void> | undefined => {
    const live = maker.getSession(sessionId);
    if (!live) {
      if (!readRuntimePluginSettings(sessionId)?.['system-prompt']?.length) return undefined;
      return readSessionRuntimeProfiles(sessionId).then(async profiles => {
        if (!profiles) {
          const meta = await maker.getSessionMeta?.(sessionId);
          if (meta?.agentKind === 'acp') {
            readTaskPrompt(sessionId, meta.agentKind);
            return;
          }
          throw new RuntimePluginControlError('block', '', true, 'task-unavailable');
        }
        readTaskPrompt(sessionId, profiles.effective.agentKind, profiles.effective.agentDeviceId);
      });
    }
    if (live.isTurnRunning() || (appliedTaskPrompts.get(live) ?? '') === readTaskPrompt(sessionId, live.agentKind, live.agentDeviceId)) return undefined;
    return withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId, 'agent-switch'));
  };
  const assertTaskPromptCurrent = (sessionId: string) => {
    const live = maker.getSession(sessionId);
    if (live && (appliedTaskPrompts.get(live) ?? '') !== readTaskPrompt(sessionId, live.agentKind, live.agentDeviceId)) {
      throw new RuntimePluginControlError('block', '', true, 'prompt-selection-changed');
    }
  };
  return { createSessionWithRuntimePlugins, prepareTaskPromptForSend, assertTaskPromptCurrent };
}

export function createPrepareTaskRuntimePluginTurn({
  maker, runtimePluginControl, readSessionRuntimeProfiles, isPluginModelRouteAvailableNow, applyRoute, log,
  readClaudeApiKey, hasClaudeNativeLogin = defaultHasClaudeNativeLogin, managedAcpRequestSupported,
  readPendingSelection,
}: {
  maker: Pick<Maker, 'getSession'>;
  runtimePluginControl: ReturnType<typeof createRuntimePluginControl>;
  readSessionRuntimeProfiles: ReadProfiles;
  isPluginModelRouteAvailableNow: PluginHost['isPluginModelRouteAvailableNow'];
  applyRoute: Parameters<typeof createTaskRuntimePlugins>[0]['applyRoute'];
  log: Pick<MakerSendTransactionDeps['log'], 'info'> & Partial<Pick<MakerSendTransactionDeps['log'], 'warn'>>;
  readClaudeApiKey?(): string | null;
  hasClaudeNativeLogin?(): boolean;
  managedAcpRequestSupported?(sessionId: string): Promise<boolean>;
  readPendingSelection(sessionId: string): PendingAgentSwitchIntent | undefined;
}): NonNullable<MakerSendTransactionDeps['prepareRuntimeTurn']> {
  const readActiveProfile = async (sessionId: string) => {
    const profiles = await readSessionRuntimeProfiles(sessionId);
    if (profiles) return profiles.pendingMutation?.profile ?? profiles.effective;
    return stagedSelectionProfile(readPendingSelection(sessionId), null);
  };
  const taskRuntimePlugins = createTaskRuntimePlugins({
    control: runtimePluginControl, readSettings: readRuntimePluginSettings,
    hasCompanionPayloadPlugins,
    readCompanionPayloadTargets,
    managedAcpRequestSupported,
    requestSupported: async (sessionId, selected) => {
      if (maker.getSession(sessionId)?.remoteHostId) return false;
      if (selected.agentKind !== 'cc') return true;
      const active = await readActiveProfile(sessionId);
      if (active && !active.providerId) {
        const implicitMode = resolveAgentCredentialMode({
          agentKind: 'claude-code',
          providerId: null,
          model: active.model,
        });
        if (!implicitMode && !readClaudeApiKey?.() && hasClaudeNativeLogin()
          && (!active.model || isAnthropicWireModel(active.model))) {
          return false;
        }
      }
      return true;
    },
    readRoute: async sessionId => {
      const route = await readActiveProfile(sessionId);
      if (!route || route.agentKind === 'acp') return null;
      return { agentKind: route.agentKind === 'claude-code' ? 'cc' : route.agentKind,
        model: route.model, providerId: route.providerId ?? 'xd',
        ...(route.agentDeviceId ? { agentDeviceId: route.agentDeviceId } : {}),
        ...(route.effort ? { effort: route.effort } : {}), fastMode: route.fastMode };
    },
    routeAvailable: route => isPluginModelRouteAvailableNow({ ...route, effort: route.effort ?? '', fastMode: route.fastMode ?? false }),
    applyRoute,
    changed: (sessionId, pluginId, phase) => log.info('runtime plugin changed model request', { sessionId, pluginId, phase }),
    skipped: (sessionId, pluginId, reason) => log.info('runtime plugin skipped model request control', { sessionId, pluginId, reason }),
    diagnose: (stage, reason) => log.info('model request plugin diagnostic', { stage, reason }),
    skippedTurn: (sessionId, pluginId, reason) => log.info('runtime plugin skipped turn control', { sessionId, pluginId, reason }),
  });
  return (sessionId, message, signal, onPreparation) => {
    let prepared: ReturnType<typeof taskRuntimePlugins.prepare>;
    try {
      prepared = taskRuntimePlugins.prepare(sessionId, message, signal, onPreparation);
    } catch (error) {
      if (signal?.aborted) return Promise.resolve({});
      logRuntimePluginSendRejection(log, sessionId, 'turn', error);
      throw error;
    }
    return prepared?.then(options => ({ options })).catch(error => {
      if (signal?.aborted) return {};
      logRuntimePluginSendRejection(log, sessionId, 'turn', error);
      if (!(error instanceof RuntimePluginControlError)) throw error;
      const code = error.action === 'skip' ? 'PLUGIN_TURN_SKIPPED' as const : 'PLUGIN_TURN_BLOCKED' as const;
      return { failure: {
        accepted: false as const,
        reason: code,
        outcome: createHostSendFailure(code, formatRuntimePluginControlFailureMessage('turn', error)),
      } };
    });
  };
}

export function createRuntimePluginSettingsHandler<Owner, Caller = unknown>({
  maker, assertCaller, captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent, assertReviewSettingsUnlocked,
  resolveGhostControlPointPlugin, writeRuntimePluginSettings, broadcastSessionPatched,
}: {
  maker: Pick<Maker, 'getSessionMeta'>;
  assertCaller(caller: Caller): void;
  captureDataOwnerBroadcastScope(): Owner;
  isDataOwnerBroadcastScopeCurrent(owner: Owner): boolean;
  assertReviewSettingsUnlocked(sessionId: string): Promise<void>;
  resolveGhostControlPointPlugin: PluginHost['resolveGhostControlPointPlugin'];
  writeRuntimePluginSettings: typeof WriteRuntimePluginSettings;
  broadcastSessionPatched(sessionId: string, patch: { runtimePluginsSelected: boolean }): void;
}) {
  return async (caller: Caller, sessionId: unknown, value: unknown) => {
    assertCaller(caller);
    const owner = captureDataOwnerBroadcastScope();
    if (typeof sessionId !== 'string' || !sessionId || !await maker.getSessionMeta(sessionId)) {
      throwIpcError('NOT_FOUND', 'Task not found');
    }
    if (!isDataOwnerBroadcastScopeCurrent(owner)) throwIpcError('PRECONDITION_FAILED', 'Account changed');
    if (value === undefined) return readTaskRuntimePluginSettings(sessionId) ?? {};
    await assertReviewSettingsUnlocked(sessionId);
    const settings = parseRuntimePluginSettings(value);
    if (!settings) throwIpcError('INVALID_PARAMS', 'Invalid runtime plugin settings');
    for (const [point, targets] of Object.entries(settings)) {
      for (const target of targets ?? []) resolveGhostControlPointPlugin(point as Parameters<typeof resolveGhostControlPointPlugin>[0], target.pluginId);
    }
    if (!isDataOwnerBroadcastScopeCurrent(owner)) throwIpcError('PRECONDITION_FAILED', 'Account changed');
    await writeRuntimePluginSettings(sessionId, settings);
    if (!isDataOwnerBroadcastScopeCurrent(owner)) throwIpcError('PRECONDITION_FAILED', 'Account changed');
    broadcastSessionPatched(sessionId, { runtimePluginsSelected: !!readTaskRuntimePluginSettings(sessionId) });
    return readTaskRuntimePluginSettings(sessionId) ?? {};
  };
}

export function createCompanionPayloadPluginHandler<Owner, Caller>({
  assertCaller, captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent, resolveGhostControlPointPlugin, capturePluginTarget,
}: {
  assertCaller(caller: Caller): void;
  captureDataOwnerBroadcastScope(): Owner;
  isDataOwnerBroadcastScopeCurrent(owner: Owner): boolean;
  resolveGhostControlPointPlugin: PluginHost['resolveGhostControlPointPlugin'];
  capturePluginTarget(pluginId: string): string | null;
}) {
  return async (caller: Caller, botId: unknown, pluginId?: unknown, enabled?: unknown, scope: unknown = 'main') => {
    assertCaller(caller);
    const owner = captureDataOwnerBroadcastScope();
    const generation = ownerGeneration();
    const db = getCurrentDbClientSnapshot();
    const assertCurrent = () => {
      if (generation !== ownerGeneration() || !db || db !== getCurrentDbClientSnapshot() || db.userId !== activeDataOwnerId()
        || isOwnerBoundaryPending() || !isDataOwnerBroadcastScopeCurrent(owner)) {
        throwIpcError('PRECONDITION_FAILED', 'Account changed');
      }
    };
    return companionPayloadPlugins({
      assertCurrent() { assertCaller(caller); assertCurrent(); },
      botExists: async id => {
        const [bot] = await db!.client.drizzle.select({ id: botProfiles.id }).from(botProfiles)
          .where(and(eq(botProfiles.id, id), ne(botProfiles.status, 'archived'))).limit(1);
        return !!bot;
      },
      capturePluginTarget,
      resolvePlugin: id => resolveGhostControlPointPlugin('will-model-request', id),
      set: setCompanionPayloadPlugin,
      read: readCompanionPayloadGrants,
    }, botId, pluginId, enabled, scope);
  };
}

type InputHooks = 'screenUserMessage' | 'onUserMessageBlocked' | 'onUserMessageRewritten';
type InputItem = Parameters<NonNullable<AgentInputCoordinatorDeps['screenUserMessage']>>[2];
export function createRuntimePluginInputHooks({
  getStableSessionForTurnBoundary, screenGhostUserMessage, rollbackAgentIslandUserPrompt, revokeTrustedDesktopQueueOrigin,
  broadcastGhostMessageBlocked, broadcastGhostMessageRewritten,
}: {
  getStableSessionForTurnBoundary(sessionId: string): ReturnType<Maker['getSession']> | null;
  screenGhostUserMessage: PluginHost['screenGhostUserMessage'];
  rollbackAgentIslandUserPrompt(sessionId: string, clientId: string, source: string): void;
  revokeTrustedDesktopQueueOrigin(item: InputItem): void;
  broadcastGhostMessageBlocked: typeof import('../cindy-brain/index.js').broadcastGhostMessageBlocked;
  broadcastGhostMessageRewritten: typeof import('../cindy-brain/index.js').broadcastGhostMessageRewritten;
}): Required<Pick<AgentInputCoordinatorDeps, InputHooks>> {
  return {
    screenUserMessage: (sessionId, agentFacingText, item) => {
      const session = getStableSessionForTurnBoundary(sessionId);
      const model = resolveGhostUserHookModel(
        session?.isTurnRunning() === true,
        session?.model,
        item.createOpts.model,
      );
      return withGhostUserHookModel(model, () =>
        screenGhostUserMessage(sessionId, agentFacingText),
      );
    },
    onUserMessageBlocked: (sessionId, item, verdict) => {
      rollbackAgentIslandUserPrompt(sessionId, item.clientId, 'blocked');
      broadcastGhostMessageBlocked({
        sessionId,
        clientId: item.clientId,
        text: item.text,
        ...verdict,
      });
    },
    onUserMessageRewritten: (sessionId, item, info) => (revokeTrustedDesktopQueueOrigin(item), broadcastGhostMessageRewritten({ sessionId, clientId: item.clientId, ...info })),
  };
}
