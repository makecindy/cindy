import type { Maker } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';
import type * as sessionControl from '../../maker-ipc/register.js';
import type * as durableWrites from '../../messagePersistBroadcaster.desktop.js';
import type * as persistence from '../messagePersistence.js';
import type { DesktopCcPrefs } from '../index.js';
import type { resolveLenientSessionRoute, resolveNewTaskDefaultModelRoute } from '../../maker-host/model-route-guard-live.js';
import type { listPluginEngineViews } from '../../maker-ipc/pluginEnginesIpc.js';
import type { readDeviceProviderViews } from '../../remote-agent/controller/deviceCatalog.js';
import type { readImRemoteProviderRoute } from '../remoteProviderRoute.js';
import type { materializeTaskImageText } from '../../cindy-media/taskImageDelivery.js';
import type { getModelVisibilityOverride } from '../../maker-host/model-visibility-mirror.js';
import type { agentHandoffPending } from '../../maker-ipc/agentHandoffPendingSingleton.js';
import type { ImDefaultSettings, ImDefaultSettingsChannel } from '../../../shared/imDefaultSettings.js';
import type { parseOfferedPluginEngines } from '../../../shared/pluginEngines.js';
import type { AutoReviewHistory } from '../../maker-ipc/autoReviewUserIntent.js';
import type { createImCompanionRouteDeps } from './imBotBindingRuntime.js';

/** Task, presentation and storage ports of the process hosting the IM runtime. */
export interface ImRuntimePorts {
  maker(): Maker;
  createSession(options: Parameters<Maker['createSession']>[0]): ReturnType<Maker['createSession']>;
  /** Register the provisional Host turn and return cleanup for that attempt if send is not accepted. */
  prepareDirectTurn?(sessionId: string): Promise<(() => Promise<void>) | void>;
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
      canUseModelGroupOverloadFallback?: typeof sessionControl.canUseModelGroupOverloadFallback;
      canUseBotRuntimeFallback?: typeof sessionControl.canUseBotRuntimeFallback;
      tryChannelModelGroupOverloadFallback?: typeof sessionControl.tryChannelModelGroupOverloadFallback;
    };
  persistUserMessage: typeof persistence.persistUserMessage;
  readAutoReviewHistory?(sessionId: string): Promise<AutoReviewHistory>;
  enqueueDurableWrite<T>(sessionId: string, label: string, write: () => Promise<T>): Promise<T>;
  redactToolInputForUntrustedBoundary: typeof durableWrites.redactToolInputForUntrustedBoundary;
  resolveImageUrl(url: string): string;
  materializeTaskImageText: typeof materializeTaskImageText;
  getTaskDefaults(): DesktopCcPrefs | undefined;
  resolveLenientSessionRoute: typeof resolveLenientSessionRoute;
  resolveNewTaskDefaultModelRoute: typeof resolveNewTaskDefaultModelRoute;
  listPluginEngineViews: typeof listPluginEngineViews;
  readRemoteProviderViews(deviceId: string): ReturnType<typeof readDeviceProviderViews>;
  readRemoteProviderRoute: typeof readImRemoteProviderRoute;
  readRemotePluginEngines(deviceId: string, showRemoteError?: boolean): Promise<ReturnType<typeof parseOfferedPluginEngines>>;
  /** Look up a cached human-readable device name without network calls (null if unknown or a share id). */
  resolveDeviceName(deviceId: string): string | null;
  readGatewayKey(): string | null;
  interruptedTurnsResume(): boolean;
  pendingHandoff: Pick<typeof agentHandoffPending, 'peek' | 'consume'>;
  translate(key: string): string;
  sessionCreated(sessionId: string): void;
  sessionPatched(sessionId: string, patch: Record<string, unknown>): void;
  companionRoutes?: typeof createImCompanionRouteDeps;
}

// Desktop bootstrap imports im/index, which binds these ports before the
// official hook's defaults.ts, defaultRouteFollow.ts and session-runner.ts run.
let current: ImRuntimePorts | null = null;

export function bindImRuntimePorts(ports: ImRuntimePorts): () => void {
  current = ports;
  return () => { if (current === ports) current = null; };
}

export function readImRuntimePorts(): ImRuntimePorts {
  if (!current) throw new Error('IM runtime is not ready');
  return current;
}

export const getImMaker = () => readImRuntimePorts().maker();
export const listImProviders = (allowSideEffects = true) => readImRuntimePorts().listProviders(allowSideEffects);
export const readImDefaults = (channel?: ImDefaultSettingsChannel) => readImRuntimePorts().readDefaults(channel);
