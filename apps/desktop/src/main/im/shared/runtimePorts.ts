import { releaseImPortsWhenUnowned } from '../accountBoundary.js';
import type { Maker } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';
import type * as sessionControl from '../../maker-ipc/register.js';
import type * as durableWrites from '../../messagePersistBroadcaster.desktop.js';
import type * as persistence from '../messagePersistence.js';
import type { DesktopCcPrefs } from '../index.js';
import type { resolveLenientSessionRoute, resolveNewTaskDefaultModelRoute } from '../../maker-host/model-route-guard-live.js';
import type { listPluginEngineViews, listPluginEngineViewsForAdmission } from '../../maker-ipc/pluginEnginesIpc.js';
import type { readDeviceProviderViews } from '../../remote-agent/controller/deviceCatalog.js';
import type { readImRemoteProviderRoute } from '../remoteProviderRoute.js';
import type { materializeTaskImageText } from '../../cindy-media/taskImageDelivery.js';
import type { getModelVisibilityOverride } from '../../maker-host/model-visibility-mirror.js';
import type { agentHandoffPending } from '../../maker-ipc/agentHandoffPendingSingleton.js';
import type { ImDefaultSettings, ImDefaultSettingsChannel } from '../../../shared/imDefaultSettings.js';
import type { parseOfferedPluginEngines } from '../../../shared/pluginEngines.js';
import type { AutoReviewHistory } from '../../maker-ipc/autoReviewUserIntent.js';
import type { createImCompanionRouteDeps } from './imBotBindingRuntime.js';

export interface ImRuntimePorts {
  maker(): Maker;
  isExecutionPaused(sessionId: string): boolean;
  createSession(options: Parameters<Maker['createSession']>[0]): ReturnType<Maker['createSession']>;
  personalTransport?(channel: string): import('@cindy/im').TextChannelIM | undefined;
  runInbound?<T>(channel: string, operation: (check?: () => void) => T, source?: 'personal' | 'teammate'): T | undefined;
  withInputAttempt?<T>(run: () => Promise<T>): Promise<T>;
  persistQueuedClaim?(sessionId: string, clientId: string): (startedAt?: number) => void;
  rejectClaimedInput?(sessionId: string, clientId: string, startedAt: number | undefined, failure: { code: string; message: string }, notify?: boolean): void;
  claimQueuedInput?(): (() => boolean) | undefined;
  captureNewInput?: () => (() => void) | undefined;
  prepareDirectTurn?(sessionId: string, checkNew?: () => void, markerWritten?: (startedAt: number) => void, failOnWriterLock?: boolean): Promise<((dispatched?: boolean) => Promise<void>) | void>;
  listProviders(allowSideEffects: boolean): Promise<ProviderView[]>;
  prepareModelVisibility(): Promise<typeof getModelVisibilityOverride>;
  readDefaults(channel?: ImDefaultSettingsChannel): ImDefaultSettings;
  sessionControl: Pick<typeof sessionControl,
    | 'acquirePendingAgentSwitchForImSend'
    | 'applySessionRouteUnderSendLock' | 'cancelPendingAgentSwitchForSession'
    | 'readPendingAgentSwitchRoute' | 'prepareUnhealthySessionForSend' | 'canSwitchTaskAccount'
    | 'registerSwitchedSessionVendorOptionsResolver' | 'wireSessionToIpcExternal'
    | 'takePendingInteractionsForSession' | 'beginTurnChangeSetAtDispatch'
    | 'noteSilentStopUserSend' | 'stopSessionTurnExplicitly' | 'onSilentStopSettled'
    | 'applyPiImModelSelectionUnderLock' | 'clearPendingCredentialSwitchForSession'
    | 'getPendingCredentialSwitchTarget' | 'registerPendingCredentialSwitchForSession'
    | 'isSessionInTurn' | 'wakeSessionInputAfterCredentialSwitch'> & {
      acquirePendingAgentSwitchForDirectSend(
        sessionId: string,
        selection?: unknown,
        scheduledModelOverride?: unknown,
        preSendPolicy?: unknown,
        options?: { scheduled?: boolean; hasImages?: boolean; skipPrepareUnhealthySession?: boolean },
      ): Promise<() => void>;
      startSessionRuntimeFallbackTurn?: typeof sessionControl.startSessionRuntimeFallbackTurn;
      isChannelBoundSourceDisabled?: typeof sessionControl.isChannelBoundSourceDisabled;
      canUseModelGroupOverloadFallback?: typeof sessionControl.canUseModelGroupOverloadFallback;
      canUseBotRuntimeFallback?: typeof sessionControl.canUseBotRuntimeFallback;
      tryChannelModelGroupOverloadFallback?: typeof sessionControl.tryChannelModelGroupOverloadFallback;
    };
  persistDispatchError(sessionId: string, content: { reason: string; message: string; source: string }): Promise<void>;
  persistUserMessage: typeof persistence.persistUserMessage;
  recordStartupError(sessionId: string, message: string, requestId: string, category?: { source: string; reason: string }): void;
  readAutoReviewHistory?(sessionId: string): Promise<AutoReviewHistory>;
  enqueueDurableWrite<T>(sessionId: string, label: string, write: () => Promise<T>): Promise<T>;
  redactToolInputForUntrustedBoundary: typeof durableWrites.redactToolInputForUntrustedBoundary;
  resolveImageUrl(url: string): string;
  materializeTaskImageText: typeof materializeTaskImageText;
  getTaskDefaults(register?: (check: () => void) => void): DesktopCcPrefs | undefined | Promise<DesktopCcPrefs | undefined>;
  resolveLenientSessionRoute: typeof resolveLenientSessionRoute;
  resolveNewTaskDefaultModelRoute: typeof resolveNewTaskDefaultModelRoute;
  listPluginEngineViews: typeof listPluginEngineViews;
  listPluginEngineViewsForAdmission: typeof listPluginEngineViewsForAdmission;
  readRemoteProviderViews(deviceId: string): ReturnType<typeof readDeviceProviderViews>;
  readRemoteProviderRoute: typeof readImRemoteProviderRoute;
  readRemotePluginEngines(deviceId: string, showRemoteError?: boolean): Promise<ReturnType<typeof parseOfferedPluginEngines>>;
  resolveDeviceName(deviceId: string): string | null;
  readGatewayKey(): string | null;
  interruptedTurnsResume(): boolean;
  pendingHandoff: Pick<typeof agentHandoffPending, 'peek' | 'consume'>;
  translate(key: string): string;
  sessionCreated(sessionId: string): void;
  sessionPatched(sessionId: string, patch: Record<string, unknown>): void;
  companionRoutes?: typeof createImCompanionRouteDeps;
}

let current: ImRuntimePorts | null = null;

export function bindImRuntimePorts(ports: ImRuntimePorts, account?: { key: string; onUnbind(): void }): () => void {
  current = ports;
  const release = () => {
    if (current !== ports) return;
    current = null;
    account?.onUnbind();
  };
  return () => {
    if (current !== ports) return;
    if (account) releaseImPortsWhenUnowned(account.key, release);
    else release();
  };
}

export function readImRuntimePorts(): ImRuntimePorts {
  if (!current) throw new Error('IM runtime is not ready');
  return current;
}

export function peekImRuntimePorts(): ImRuntimePorts | null {
  return current;
}

export const getImMaker = () => readImRuntimePorts().maker();
export const listImProviders = (allowSideEffects = true) => readImRuntimePorts().listProviders(allowSideEffects);
export const readImDefaults = (channel?: ImDefaultSettingsChannel) => readImRuntimePorts().readDefaults(channel);
