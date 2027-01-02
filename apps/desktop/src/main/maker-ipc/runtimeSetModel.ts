import { withRehydrateCloseSuppressed } from '../maker-host/rehydrateCloseSuppression.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { AgentKind, Effort, EngineKind } from '@cindy/maker-core';
import { hasBuiltinAgentKind } from '../maker-host/engineKind.js';

import {
  getSessionProvider,
  hasSessionProvider,
  normalizeSessionProviderId,
  setSessionProvider,
} from '../maker-host/session-provider-store.js';
import { recordSourceSwitchBestEffort } from './sourceSwitchStore.js';
import type { CodexProxyAuthInjection } from '../maker-host/codex-proxy-host.desktop.js';
import {
  CredentialModeSwitchBusyError,
  isCredentialModeSwitchBusyError,
  isLocalSessionBusy,
  prepareLocalSessionCredentialModeSwitch,
  shouldCloseSessionForCredentialSwitch,
} from '../maker-host/codex-credential-switch.js';
import type { PendingCredentialSwitch, PendingCredentialSwitchTarget } from './pendingCredentialSwitch.js';

interface RuntimeSetModelSession {
  appliedClaudeToolSearch?: string;
  agentKind: EngineKind;
  remoteHostId?: string | null;
  codexProxyActive?: boolean | null;
  codexThreadModelProviderId?: string | null;
  codexCindyRemoteCompactionCompatible?: boolean | null;
  model: string;
  setModel: (
    model: string,
    opts?: { providerId?: string | null; effort?: Effort; contextWindowBudget?: number | null; thinkingEnabled?: boolean },
  ) => Promise<void>;
  requiresModelSwitchRebuild?: (
    model: string,
    opts?: { providerId?: string | null; contextWindowBudget?: number | null },
  ) => boolean | Promise<boolean>;
  previewModelSwitch?: (
    model: string,
    opts?: { providerId?: string | null; contextWindowBudget?: number | null },
  ) => Promise<{
    action: 'hot' | 'refresh' | 'rebuild' | 'unavailable';
    targetContextWindow: number | null;
    windowVerified: boolean;
    reason?: string;
    modelNotOffered?: true;
  } | undefined>;
}

interface RuntimeSetModelActiveSession {
  id: string;
  agentKind: EngineKind;
  remoteHostId?: string | null;
  isTurnRunning?: () => boolean;
  isCompacting?: () => boolean;
}

export interface RuntimeSetModelMaker {
  getSession: (sessionId: string) => RuntimeSetModelSession | undefined;
  listActiveSessions: () => RuntimeSetModelActiveSession[];
  closeSession: (sessionId: string, reason?: 'runtime-refresh') => Promise<void>;
}

interface RuntimeSetModelLogger {
  debug: (message: string, meta?: Record<string, unknown>) => void;
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn?: (message: string, meta?: Record<string, unknown>) => void;
}

export interface ApplyRuntimeSetModelChangeInput {
  maker: RuntimeSetModelMaker;
  sessionId: string;
  model: string;
  providerId?: string | null;
  effort?: Effort;
  thinkingEnabled?: boolean;
  forceSessionRebuild?: boolean;
  contextWindowBudget?: number | null;
  refreshPiConfiguration?: boolean;
  assertSessionCloseSupported?: (piTargetWindow?: number | null) => void;
  admit?: () => void;
  beforeMutation?: () => Promise<void>;
  isSessionInTurn?: (sessionId: string) => boolean;
  registerPendingCredentialSwitch?: (
    sessionId: string,
    target: PendingCredentialSwitchTarget,
  ) => void | Promise<void>;
  deferBusyCredentialSwitch?: boolean;
  deferredSelection?: PendingCredentialSwitch['deferredSelection'];
  clearPendingCredentialSwitch?: (sessionId: string, opts?: { wake?: boolean }) => void;
  wakeSessionInputQueue?: (sessionId: string) => void;
  getPendingCredentialSwitch?: (
    sessionId: string,
  ) => PendingCredentialSwitchTarget | undefined;
  codexAuthInjection?: CodexProxyAuthInjection | null;
  requiresCodexThreadRelink?: boolean | (() => Promise<boolean>);
  relinkCodexThread?: () => Promise<void>;
  handOffCodexThread?: boolean;
  logger?: RuntimeSetModelLogger;
}

export type ApplyRuntimeSetModelChangeResult =
  | { status: 'applied'; persistedRoute?: true; retiredRuntime?: true }
  | { status: 'deferred'; persistedRoute?: never };

export async function closeRejectedRuntimeAndRestoreControlStores(input: {
  closeRuntime: () => Promise<void>;
  restoreControlStores: () => void;
  reportCloseError: (error: unknown) => void;
  assertRuntimeClosed: () => void;
}): Promise<void> {
  try {
    await input.closeRuntime();
  } catch (error) {
    input.reportCloseError(error);
  } finally {
    input.restoreControlStores();
  }
  input.assertRuntimeClosed();
}

export function isRemoteModelSwitchRouteChangeError(error: unknown): boolean {
  return (
    (error as { code?: unknown } | null)?.code === 'REMOTE_MODEL_SWITCH_ROUTE_CHANGE' ||
    (error instanceof Error && error.message.includes('[REMOTE_MODEL_SWITCH_ROUTE_CHANGE]'))
  );
}

export async function applyRuntimeSetModelChange(
  input: ApplyRuntimeSetModelChangeInput,
): Promise<ApplyRuntimeSetModelChangeResult> {
  const { maker, sessionId, model, providerId, effort, isSessionInTurn, logger } = input;
  const registerDeferredSwitch = input.deferBusyCredentialSwitch === false
    ? undefined : input.registerPendingCredentialSwitch;
  const restorePending = async (target: PendingCredentialSwitchTarget) => {
    try {
      await input.registerPendingCredentialSwitch?.(sessionId, target);
    } catch (error) {
      logger?.warn?.('set-model: could not restore pending credential switch', {
        sessionId, error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const normalizedProviderId = normalizeSessionProviderId(providerId);
  const pluginEngineSession = maker.getSession(sessionId);
  if (pluginEngineSession && pluginEngineSession.agentKind === 'acp') {
    await pluginEngineSession.setModel(model, effort ? { effort } : undefined);
    logger?.info('runtime set-model applied to plugin engine', { sessionId, model });
    return { status: 'applied' };
  }
  const sess = pluginEngineSession && hasBuiltinAgentKind(pluginEngineSession) ? pluginEngineSession : undefined;
  const currentProviderId = getSessionProvider(sessionId);
  const pendingTarget =
    normalizedProviderId === undefined ? input.getPendingCredentialSwitch?.(sessionId) : undefined;
  const nextProviderId =
    normalizedProviderId !== undefined
      ? normalizedProviderId
      : pendingTarget !== undefined
        ? pendingTarget.providerId
        : currentProviderId;
  const targetOptions = {
    ...(normalizedProviderId !== undefined || hasSessionProvider(sessionId) || pendingTarget !== undefined
      ? { providerId: nextProviderId }
      : {}),
    ...(input.contextWindowBudget !== undefined ? { contextWindowBudget: input.contextWindowBudget } : {}),
  };
  const credentialModeRequiresRebuild = sess
    ? shouldCloseSessionForCredentialSwitch({
        sessionId,
        agentKind: sess.agentKind,
        remoteHostId: sess.remoteHostId,
        currentProviderId,
        nextProviderId,
        currentModel: sess.model,
        nextModel: model,
        currentCodexProxyActive: sess.codexProxyActive,
        appliedClaudeToolSearch: sess.appliedClaudeToolSearch,
        currentCodexThreadModelProviderId: sess.codexThreadModelProviderId,
        currentCodexCindyRemoteCompactionCompatible: sess.codexCindyRemoteCompactionCompatible,
        codexAuthInjection: input.codexAuthInjection,
      })
    : false;
  const needsPiPreview = sess?.agentKind === 'pi' &&
    (sess.model !== model || currentProviderId !== nextProviderId || input.refreshPiConfiguration === true ||
      input.contextWindowBudget !== undefined ||
      (input.forceSessionRebuild !== true && sess.previewModelSwitch !== undefined));
  const piPreview = needsPiPreview
    ? await sess.previewModelSwitch?.(model, targetOptions)
    : undefined;
  if (needsPiPreview && !piPreview) {
    throw new Error('Pi model switch preview is unavailable; runtime selection was not changed');
  }
  if (piPreview?.action === 'unavailable') {
    if (piPreview.modelNotOffered) throwIpcError('MODEL_SELECTION_UNAVAILABLE', piPreview.reason ?? 'Select an available model');
    throw new Error(piPreview.reason ?? 'Pi target model is unavailable; runtime selection was not changed');
  }
  const handOffCodexThread = input.handOffCodexThread === true;
  let requiresCodexThreadRelink = !handOffCodexThread && (typeof input.requiresCodexThreadRelink === 'function'
    ? await input.requiresCodexThreadRelink() : input.requiresCodexThreadRelink === true);
  const modelSwitchRequiresRebuild =
    sess &&
    sess.agentKind !== 'pi' &&
    input.forceSessionRebuild !== true &&
    !credentialModeRequiresRebuild &&
    !requiresCodexThreadRelink
      ? await sess.requiresModelSwitchRebuild?.(model, targetOptions) ?? false
      : false;
  const shouldCloseSession = Boolean(sess) && (
    input.forceSessionRebuild === true ||
    modelSwitchRequiresRebuild ||
    credentialModeRequiresRebuild ||
    piPreview?.action === 'rebuild'
  );
  if (shouldCloseSession && !handOffCodexThread && typeof input.requiresCodexThreadRelink === 'function') {
    requiresCodexThreadRelink = await input.requiresCodexThreadRelink();
  }
  if (requiresCodexThreadRelink && !input.relinkCodexThread) {
    throw new Error(`Codex provider thread relink is required for session ${sessionId}`);
  }
  let selfBusyMemo: boolean | undefined;
  const isSelfBusy = (): boolean => {
    if (selfBusyMemo !== undefined) return selfBusyMemo;
    const active = maker.listActiveSessions().find((candidate) => candidate.id === sessionId);
    selfBusyMemo = active
      ? isLocalSessionBusy(active, isSessionInTurn)
      : isSessionInTurn?.(sessionId) === true;
    return selfBusyMemo;
  };

  if (requiresCodexThreadRelink && isSelfBusy()) {
    throw new CredentialModeSwitchBusyError(
      [sessionId],
      `Cannot rebuild Codex provider thread while the session is busy: ${sessionId}`,
    );
  }

  if (!sess && requiresCodexThreadRelink) {
    if (input.beforeMutation) await input.beforeMutation();
    input.admit?.();
    await input.relinkCodexThread?.();
    if (providerId !== undefined) setSessionProvider(sessionId, nextProviderId);
    input.wakeSessionInputQueue?.(sessionId);
    return { status: 'applied', persistedRoute: true };
  }

  if (
    (sess?.agentKind === 'codex' || sess?.agentKind === 'pi') &&
    !sess.remoteHostId &&
    !shouldCloseSession &&
    currentProviderId !== nextProviderId &&
    isSelfBusy()
  ) {
    if (registerDeferredSwitch) {
      if (input.beforeMutation) await input.beforeMutation();
      input.admit?.();
      await registerDeferredSwitch(sessionId, {
        model,
        providerId: nextProviderId,
        ...(input.deferredSelection ? { deferredSelection: input.deferredSelection } : {}),
      });
      logger?.info('set-model: provider route switch deferred until turn end', {
        sessionId,
        currentProviderId,
        nextProviderId,
        fromModel: sess.model,
        toModel: model,
      });
      return { status: 'deferred' };
    }
    throw new CredentialModeSwitchBusyError(
      [sessionId],
      `Cannot switch provider route while the session is busy: ${sessionId}`,
    );
  }

  if (sess && (shouldCloseSession || requiresCodexThreadRelink)) {
    input.assertSessionCloseSupported?.(piPreview?.targetContextWindow);
    if (input.beforeMutation) await input.beforeMutation();
    input.admit?.();
    const busy = isSelfBusy();
    if (busy && input.deferBusyCredentialSwitch === false) {
      throw new CredentialModeSwitchBusyError([sessionId]);
    }
    if (busy && registerDeferredSwitch) {
      await registerDeferredSwitch(sessionId, {
        model,
        providerId: nextProviderId,
        ...(input.deferredSelection ? { deferredSelection: input.deferredSelection } : {}),
        ...(shouldCloseSession ? { forceSessionRebuild: true } : {}),
      });
      logger?.info('set-model: session rebuild deferred until turn end', {
        sessionId,
        agentKind: sess.agentKind,
        reason: input.forceSessionRebuild === true
          ? 'forced'
          : modelSwitchRequiresRebuild
            ? 'model-context-host'
            : 'credential-mode',
        currentProviderId,
        nextProviderId,
        fromModel: sess.model,
        toModel: model,
      });
      return { status: 'deferred' };
    }
    const clearedPending = input.getPendingCredentialSwitch?.(sessionId);
    input.clearPendingCredentialSwitch?.(sessionId, { wake: false });
    try {
      if (sess.remoteHostId && shouldCloseSession) {
        if (isSelfBusy()) throw new CredentialModeSwitchBusyError([sessionId]);
        await withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId, 'runtime-refresh'));
      } else {
        await prepareLocalSessionCredentialModeSwitch({
          maker,
          sessionId,
          isSessionInTurn,
        });
      }
    } catch (err) {
      if (
        !requiresCodexThreadRelink &&
        isCredentialModeSwitchBusyError(err) &&
        registerDeferredSwitch
      ) {
        await registerDeferredSwitch(sessionId, {
          model,
          providerId: nextProviderId,
          ...(input.deferredSelection ? { deferredSelection: input.deferredSelection } : {}),
          ...(shouldCloseSession ? { forceSessionRebuild: true } : {}),
        });
        logger?.info('set-model: credential switch deferred after busy race', {
          sessionId,
          agentKind: sess.agentKind,
        });
        return { status: 'deferred' };
      }
      if (clearedPending && input.registerPendingCredentialSwitch) {
        await restorePending(clearedPending);
      }
      throw err;
    }
    let relinkAfterClose = false;
    try {
      relinkAfterClose = !handOffCodexThread && (requiresCodexThreadRelink ||
        (typeof input.requiresCodexThreadRelink === 'function' && await input.requiresCodexThreadRelink()));
      if (relinkAfterClose) {
        if (!input.relinkCodexThread) throw new Error(`Codex provider thread relink is required for session ${sessionId}`);
        await input.relinkCodexThread();
      }
    } catch (error) {
      if (clearedPending && input.registerPendingCredentialSwitch) {
        await restorePending(clearedPending);
      }
      throw error;
    }
    if (providerId !== undefined) {
      setSessionProvider(sessionId, nextProviderId);
      if (handOffCodexThread) await recordSourceSwitchBestEffort(sessionId, nextProviderId);
    }
    input.wakeSessionInputQueue?.(sessionId);
    logger?.info('set-model: closed live session for route rebuild', {
      sessionId,
      agentKind: sess.agentKind,
      reason: input.forceSessionRebuild === true
        ? 'forced'
        : requiresCodexThreadRelink
          ? 'provider-thread-relink'
          : modelSwitchRequiresRebuild
            ? 'model-context-host'
            : 'credential-mode',
      currentProviderId,
      nextProviderId,
      fromModel: sess.model,
      toModel: model,
    });
    return relinkAfterClose && input.relinkCodexThread
      ? { status: 'applied', persistedRoute: true, retiredRuntime: true }
      : { status: 'applied', retiredRuntime: true };
  }

  if (input.beforeMutation) await input.beforeMutation();
  input.admit?.();
  if (providerId !== undefined) {
    setSessionProvider(sessionId, nextProviderId);
    if (handOffCodexThread) await recordSourceSwitchBestEffort(sessionId, nextProviderId);
    input.clearPendingCredentialSwitch?.(sessionId);
  } else if (pendingTarget !== undefined) {
    input.clearPendingCredentialSwitch?.(sessionId);
    logger?.info('set-model: cancelled stale pending credential switch after model-only change', {
      sessionId,
      pendingProviderId: pendingTarget.providerId,
      toModel: model,
    });
  }
  if (!sess) {
    logger?.debug('set-model: session not found, no-op', { sessionId });
    return { status: 'applied' };
  }
  try {
    await sess.setModel(model, {
      ...targetOptions,
      ...(effort !== undefined ? { effort } : {}),
      ...(input.thinkingEnabled !== undefined ? { thinkingEnabled: input.thinkingEnabled } : {}),
    });
  } catch (err) {
    if (providerId !== undefined) {
      setSessionProvider(sessionId, currentProviderId);
    }
    if (pendingTarget && input.registerPendingCredentialSwitch) {
      await restorePending(pendingTarget);
    }
    throw err;
  }
  return { status: 'applied' };
}

export async function refreshActiveModelContextSettings(input: {
  runtime: Omit<ApplyRuntimeSetModelChangeInput, 'sessionId' | 'model' | 'providerId'>;
  targets?: readonly { agent: AgentKind; providerId: string; modelId: string }[];
  inferProviderId: (model: string, agent: AgentKind) => string | null;
  assertCurrent: () => void;
  hasPendingSelection: (sessionId: string) => boolean;
  withSessionLock: (sessionId: string, run: () => Promise<void>) => Promise<void>;
  applyPiRefresh?: (sessionId: string, model: string, providerId: string | null) => Promise<void>;
}): Promise<void> {
  const { runtime, targets, inferProviderId, assertCurrent } = input;
  for (const active of runtime.maker.listActiveSessions()) {
    await input.withSessionLock(active.id, async () => {
      assertCurrent();
      const session = runtime.maker.getSession(active.id);
      if (!session || !hasBuiltinAgentKind(session)) return;
      const source = getSessionProvider(active.id) ?? inferProviderId(session.model, session.agentKind);
      if (targets && !targets.some((t) => t.agent === session.agentKind &&
        (source === null || t.providerId === source) && t.modelId === session.model)) return;
      const hasPending = () => input.hasPendingSelection(active.id) || !!runtime.getPendingCredentialSwitch?.(active.id);
      if (hasPending()) return;
      if (session.agentKind === 'pi') {
        if (!input.applyPiRefresh) {
          throw new Error('Pi model settings refresh requires the model-window host transaction');
        }
        const budgetChanged = await session.requiresModelSwitchRebuild?.(
          session.model, { providerId: source },
        ) ?? false;
        const preview = await session.previewModelSwitch?.(session.model, { providerId: source });
        assertCurrent();
        if (hasPending() || runtime.maker.getSession(active.id) !== session) return;
        if (!preview || preview.action === 'unavailable') {
          runtime.logger?.info('Pi catalog refresh requires explicit runtime action', {
            sessionId: active.id,
            reason: preview?.reason ?? 'model switch preview unavailable',
          });
          return;
        }
        if (!targets && !budgetChanged && preview.action === 'hot') return;
        if (isLocalSessionBusy(active, runtime.isSessionInTurn)) {
          await runtime.registerPendingCredentialSwitch?.(active.id, {
            model: session.model,
            providerId: getSessionProvider(active.id),
            selectionSource: 'agent',
          });
          return;
        }
        try {
          await input.applyPiRefresh(active.id, session.model, getSessionProvider(active.id));
        } catch (error) {
          assertCurrent();
          runtime.logger?.info('Pi catalog refresh failed', {
            sessionId: active.id,
            error: error instanceof Error ? error.message : String(error),
          });
          if (targets) throw error;
        }
        return;
      }
      if ((!targets || source === null) && !await session.requiresModelSwitchRebuild?.(session.model, { providerId: source })) return;
      assertCurrent();
      if (hasPending() || runtime.maker.getSession(active.id) !== session) return;
      try {
        await applyRuntimeSetModelChange({ ...runtime, sessionId: active.id, model: session.model,
          providerId: getSessionProvider(active.id), forceSessionRebuild: true });
      } catch (error) {
        if (targets || !runtime.registerPendingCredentialSwitch) throw error;
        assertCurrent();
        if (!hasPending() && runtime.maker.getSession(active.id) === session) {
          await runtime.registerPendingCredentialSwitch(active.id, {
            model: session.model, providerId: getSessionProvider(active.id), forceSessionRebuild: true,
          });
        }
        runtime.logger?.info('catalog context reload failed; continuing remaining tasks', {
          sessionId: active.id, error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }
  assertCurrent();
}
