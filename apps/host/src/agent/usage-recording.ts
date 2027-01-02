import { AsyncLocalStorage } from 'node:async_hooks';
import { acpHostProviderIdFromProviderId, type AgentEvent, type Session } from '@cindy/maker-core';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';
import { bindUsageBroadcastPorts } from '../../../desktop/src/main/usageBroadcastPorts.ts';
import { bindTurnUsagePorts } from '../../../desktop/src/main/maker-ipc/turnUsagePorts.ts';
import {
  broadcastSessionSpend,
  broadcastSessionTokens,
  recordSessionTurnSpend,
  recordSessionTurnTokens,
} from '../../../desktop/src/main/sessionSpendBroadcasterCore.ts';
import {
  broadcastTurnCostPayload,
  codexUsageToTokens,
  piUsageToTokens,
  recordSchedulerTurnCost,
  recordTurnCostOnMessage,
  recordTurnUsageOnMessage,
  type TurnCostDeps,
} from '../../../desktop/src/main/turnCostBroadcasterCore.ts';
import {
  broadcastModelMismatchPayload,
  recordModelMismatchOnMessage,
} from '../../../desktop/src/main/modelMismatchBroadcasterCore.ts';
import {
  rebroadcastTodaySpend,
  recordCodexTurnUsage,
  recordModelTurnUsage,
  recordTurnSpend,
  USAGE_TODAY_SPEND_CHANGED,
} from '../../../desktop/src/main/usageBroadcasterCore.ts';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
  type DataOwnerBroadcastScope,
} from '../../../desktop/src/main/device-link/broadcast-tap.ts';
import { recordSessionAcpTurnUsage } from '../../../desktop/src/main/maker-ipc/sessionAcpTurnUsageCore.ts';
import { recordSessionClaudeTurnUsage } from '../../../desktop/src/main/maker-ipc/sessionClaudeTurnUsageCore.ts';
import { recordSessionCodexTurnUsage } from '../../../desktop/src/main/maker-ipc/sessionCodexTurnUsageCore.ts';
import { recordSessionPiTurnUsage } from '../../../desktop/src/main/maker-ipc/sessionPiTurnUsageCore.ts';
import { captureSessionTurnUsageContext, type TurnUsageContext } from '../../../desktop/src/main/maker-ipc/turnUsageContextCore.ts';
import { flushSessionPiTurnUsage, retryPendingPiUsageReceipts } from '../../../desktop/src/main/maker-ipc/piUsageReceiptsCore.ts';
import { ProductTurnUsageTargetTracker, ProductTurnWallClockTracker } from '../../../desktop/src/main/maker-ipc/turnWallClock.ts';
import { readSessionModelForUsage, unpricedSubscriptionValueMarker } from '../../../desktop/src/main/maker-ipc/turnUsageSessionDefaults.ts';
import { ClaudeOutputLagTimingGuard, type ModelUsageCumulative } from '../../../desktop/src/main/usage/modelUsageDelta.ts';
import { getModelPriceQuote } from '../../../desktop/src/main/usage/modelPricingCore.ts';
import { beginCompanyTurn } from '../../../desktop/src/main/usage/companyTokenFacts.ts';
import { getSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import { readPriorUserRoundCost } from '../../../desktop/src/main/localDb/ipc/localHistoryViewReader.ts';
import { patchMessageAgentMetaWithResultRow } from '../../../desktop/src/main/localDb/messageMutations.ts';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.ts';
import { applyScheduleRunCostMetaChange, recordScheduleRunCostDirect } from '../../../desktop/src/main/scheduler-host/runCostLedger.ts';
import { onUsagePricingChanged } from '../../../desktop/src/main/usage/pricingChanges.ts';
import type { CodexProxyAuthInjection } from '../../../desktop/src/main/maker-host/codex-proxy-host.ts';
import { createLogger } from '../../../desktop/src/main/logger.ts';
import { settleHostCodexAccountUsage } from './codexAccountUsageCore.ts';
import { notifyHostScheduleChanged } from './schedule-changed.ts';
import type { HostUsagePricing } from './usage-pricing.ts';

const log = createLogger('host-usage-recording');
const TODAY_SPEND_REFRESH_MS = 5_000;

type HistoryQueue = { enqueueDurableWrite<T>(label: string, fn: () => Promise<T> | T): Promise<T> };
interface RecordingContext {
  sessionId: string;
  owner: CurrentDbClientSnapshot;
  scope: DataOwnerBroadcastScope;
  history: HistoryQueue;
}

export interface HostUsageQuotaRefreshers {
  triggerClaudeAccountUsageRefresh?: (force?: boolean) => Promise<void>;
  triggerClaudeSubscriptionUsageRefresh?: (
    providerId?: string,
    options?: { source?: 'turn' | 'poll' | 'manual' },
  ) => void;
  triggerXaiSubscriptionUsageRefresh?: (
    providerId?: string,
    options?: { source?: 'turn' | 'poll' | 'manual' },
  ) => void;
}

export interface HostUsageRecordingOptions {
  pricing: Pick<HostUsagePricing, 'getGatewayModelPricing' | 'getGatewayModelPricingForModel' | 'getGatewayAccountCurrency'>;
  isOpenAiSubscriptionProviderId(providerId?: string | null): boolean;
  readGatewayKey(): string | null;
  loadDeviceProviders(deviceId: string): Promise<unknown>;
  codexProxyAuthInjection(): CodexProxyAuthInjection;
  isProfileHeld(): boolean;
  getOwner?: () => CurrentDbClientSnapshot | null;
  recordPartyUsage?: (session: Session, event: AgentEvent) => void;
  onUsagePush?: (channel: string, payload: unknown, ownerStamp?: unknown) => void;
}

export function createHostUsageRecording(options: HostUsageRecordingOptions) {
  const getOwner = options.getOwner ?? getCurrentDbClientSnapshot;
  const context = new AsyncLocalStorage<RecordingContext>();
  let accepting = true;
  const tracked = new Set<Promise<unknown>>();
  let closed = false;
  let todaySpendTimer: NodeJS.Timeout | null = null;
  let retryDeferred = false;
  let quotaRefreshers: HostUsageQuotaRefreshers = {};

  function writeAllowed(port: string): RecordingContext | null {
    const current = context.getStore();
    if (!current) {
      log.warn('usage write outside a task context dropped', { port });
      return null;
    }
    if (!accepting) {
      log.info('usage write dropped: the owner teardown began', { port });
      return null;
    }
    return ownerHolds(current, port) ? current : null;
  }
  function ownerHolds(current: RecordingContext, port: string): boolean {
    if (current.owner === getOwner()) return true;
    log.info('usage write dropped: the account changed', { port });
    return false;
  }
  function track<T>(promise: Promise<T>): Promise<T> {
    tracked.add(promise);
    void promise.then(() => tracked.delete(promise), () => tracked.delete(promise));
    return promise;
  }
  function scheduleTodaySpendRefresh(): void {
    if (closed || !accepting || todaySpendTimer) return;
    todaySpendTimer = context.exit(() => setTimeout(() => {
      todaySpendTimer = null;
      void rebroadcastTodaySpend(captureDataOwnerBroadcastScope());
    }, TODAY_SPEND_REFRESH_MS));
    todaySpendTimer.unref();
  }
  function cancelTodaySpendRefresh(): void {
    if (todaySpendTimer) clearTimeout(todaySpendTimer);
    todaySpendTimer = null;
  }
  function pushTodaySpend(payload: unknown): void {
    const scope = context.getStore()?.scope ?? captureDataOwnerBroadcastScope();
    if (closed || !isDataOwnerBroadcastScopeCurrent(scope)) return;
    options.onUsagePush!(USAGE_TODAY_SPEND_CHANGED, payload, scope.ownerStamp);
  }
  const guardedWrite = <A extends unknown[], R>(port: string, write: (...args: A) => Promise<R>, dropped: R) =>
    (...args: A): Promise<R> => (writeAllowed(port) ? track(write(...args)) : Promise.resolve(dropped));

  const turnCostDeps = (current: RecordingContext): TurnCostDeps => ({
    patchAgentMeta: (sessionId, clientId, patch) => (ownerHolds(current, 'patchAgentMeta')
      ? patchMessageAgentMetaWithResultRow(current.owner.client, sessionId, clientId, patch) : Promise.resolve(null)),
    applyScheduleRunCostChange: (previous, next) => (ownerHolds(current, 'applyScheduleRunCostChange')
      ? applyScheduleRunCostMetaChange(previous, next) : Promise.resolve()),
    readPriorUserRoundCost: (sessionId, clientId) => readPriorUserRoundCost(sessionId, clientId, current.owner.client),
    enqueue: (label, fn) => current.history.enqueueDurableWrite(label, fn),
    broadcast: payload => broadcastTurnCostPayload(payload, null),
    broadcastWithOwnerScope: (payload, ownerScope) => broadcastTurnCostPayload(payload, ownerScope),
  });
  const messageWrite = <A, R>(port: string, write: (args: A, current: RecordingContext) => Promise<R>, dropped: R) =>
    (args: A): Promise<R> => {
      const current = writeAllowed(port);
      return current ? track(write(args, current)) : Promise.resolve(dropped);
    };

  const syntheticUsageWindows = options.onUsagePush
    ? [{
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, payload?: unknown, ownerStamp?: unknown) => {
            if (channel === USAGE_TODAY_SPEND_CHANGED) pushTodaySpend(payload);
            else options.onUsagePush!(channel, payload, ownerStamp);
          },
        },
      }]
    : [];
  bindUsageBroadcastPorts({
    getAllWindows: () => syntheticUsageWindows,
    isTrustedAppRendererWindow: () => Boolean(options.onUsagePush),
    getGatewayModelPricing: () => options.pricing.getGatewayModelPricing(),
  });
  bindTurnUsagePorts({
    isOpenAiSubscriptionProviderId: providerId => options.isOpenAiSubscriptionProviderId(providerId),
    readClaudeApiKey: () => options.readGatewayKey(),
    loadDeviceProviders: deviceId => options.loadDeviceProviders(deviceId),
    getCodexProxyAuthInjection: () => options.codexProxyAuthInjection(),
    recordSessionTurnSpend: guardedWrite('recordSessionTurnSpend', recordSessionTurnSpend, undefined),
    recordSessionTurnTokens: guardedWrite('recordSessionTurnTokens', recordSessionTurnTokens, undefined),
    recordModelTurnUsage: guardedWrite('recordModelTurnUsage', recordModelTurnUsage, undefined),
    recordTurnSpend: guardedWrite('recordTurnSpend', recordTurnSpend, undefined),
    recordSchedulerTurnCost: messageWrite('recordSchedulerTurnCost', (args: Parameters<typeof recordSchedulerTurnCost>[0], current) =>
      recordSchedulerTurnCost(args, {
        recordOnMessage: messageArgs => recordTurnCostOnMessage(messageArgs, turnCostDeps(current)),
        recordDirect: direct => (ownerHolds(current, 'recordScheduleRunCostDirect') ? recordScheduleRunCostDirect(direct) : Promise.resolve(null)),
      }), null),
    recordTurnUsageOnMessage: messageWrite('recordTurnUsageOnMessage', (args: Parameters<typeof recordTurnUsageOnMessage>[0], current) =>
      recordTurnUsageOnMessage(args, turnCostDeps(current)), false),
    recordModelMismatchOnMessage: messageWrite('recordModelMismatchOnMessage',
      (args: Parameters<typeof recordModelMismatchOnMessage>[0], current) => recordModelMismatchOnMessage(args, {
        patchAgentMeta: async (sessionId, clientId, patch) => (await turnCostDeps(current).patchAgentMeta(sessionId, clientId, patch)) !== null,
        enqueue: (label, fn) => current.history.enqueueDurableWrite(label, fn),
        broadcast: payload => broadcastModelMismatchPayload(payload, null),
        broadcastWithOwnerScope: (payload, ownerScope) => broadcastModelMismatchPayload(payload, ownerScope),
      }), undefined),
    recordCodexTurnUsage: usage => { if (writeAllowed('recordCodexTurnUsage')) recordCodexTurnUsage(usage); },
    getGatewayAccountCurrency: (...args) => options.pricing.getGatewayAccountCurrency(...args),
    getGatewayModelPricing: () => options.pricing.getGatewayModelPricing(),
    getGatewayModelPricingForModel: () => options.pricing.getGatewayModelPricingForModel(),
    codexUsageToTokens,
    piUsageToTokens,
    getModelPriceQuote,
    broadcastSessionSpend,
    broadcastSessionTokens,
    rebroadcastTodaySpend: async () => scheduleTodaySpendRefresh(),
    rebroadcastCodexTodayUsage: () => {},
    broadcastSchedulerChanged: scheduleId => {
      const current = context.getStore();
      if (current && ownerHolds(current, 'broadcastSchedulerChanged')) notifyHostScheduleChanged(scheduleId);
    },
    triggerClaudeAccountUsageRefresh: (force) =>
      quotaRefreshers.triggerClaudeAccountUsageRefresh?.(force) ?? Promise.resolve(),
    triggerClaudeSubscriptionUsageRefresh: (providerId, opts) => {
      quotaRefreshers.triggerClaudeSubscriptionUsageRefresh?.(providerId, opts);
    },
    triggerCodexAccountUsageRefresh: () => {},
    triggerXaiSubscriptionUsageRefresh: (providerId, opts) => {
      quotaRefreshers.triggerXaiSubscriptionUsageRefresh?.(providerId, opts);
    },
    recordProviderAccountActivity: () => {},
    recordSubscriptionCapacityTurn: () => false,
  });

  const lastReportedCostUsdBySession = new Map<string, number>();
  const lastReportedModelUsageBySession = new Map<string, Map<string, ModelUsageCumulative>>();
  const turnModelPromiseBySession = new Map<string, Promise<string>>();
  const turnUsageContextBySession = new Map<string, TurnUsageContext>();
  const productTurnWallClockTracker = new ProductTurnWallClockTracker();
  const productTurnUsageTargetTracker = new ProductTurnUsageTargetTracker();
  const claudeOutputLagTimingGuard = new ClaudeOutputLagTimingGuard();
  const inTurn = new Set<string>();
  const recorderDeps = {
    turnUsageContextBySession,
    turnModelPromiseBySession,
    readSessionModelForUsage,
    lastReportedModelUsageBySession,
    claudeOutputLagTimingGuard,
    lastReportedCostUsdBySession,
    log,
    unpricedSubscriptionValueMarker,
  };

  function retryPending(signal?: AbortSignal): Promise<void> {
    if (!accepting || signal?.aborted) return Promise.resolve();
    if (options.isProfileHeld()) {
      retryDeferred = true;
      return Promise.resolve();
    }
    retryDeferred = false;
    return retryPendingPiUsageReceipts(signal);
  }
  const stopPricingRecovery = onUsagePricingChanged(() => { void retryPending(); });

  return {
    productTurnWallClockTracker,
    productTurnUsageTargetTracker,

    noteRunningStatus(session: Session, event: AgentEvent): void {
      const wasInTurn = inTurn.has(session.id);
      if (!wasInTurn && event.source === 'claude-code') {
        const startedProductTurn = productTurnWallClockTracker.start(session.id);
        if (startedProductTurn) productTurnUsageTargetTracker.clear(session.id);
      }
      if ((event.data as { isRunning?: boolean } | undefined)?.isRunning) inTurn.add(session.id);
      else inTurn.delete(session.id);
      if ((event.source === 'claude-code' || event.source === 'codex' || event.source === 'pi')
        && !turnModelPromiseBySession.has(session.id)) {
        turnModelPromiseBySession.set(session.id, readSessionModelForUsage(session.id));
      }
      if (accepting && session.agentKind === 'acp' && !wasInTurn && !session.remoteHostId && !session.agentDeviceId
        && !acpHostProviderIdFromProviderId(getSessionProvider(session.id))?.startsWith('byok-')) {
        beginCompanyTurn(session, getSessionProvider(session.id), 'acp', event.sessionTurnGeneration ?? session.getTurnGeneration());
      }
      if ((event.source === 'pi' || event.source === 'codex' || event.source === 'claude-code')
        && (!wasInTurn || !turnUsageContextBySession.has(session.id))) {
        const turnContext = captureSessionTurnUsageContext(session, event.source);
        if (accepting && !session.remoteHostId && !session.agentDeviceId) {
          beginCompanyTurn(turnContext, turnContext.providerId, event.source);
        }
        turnUsageContextBySession.set(session.id, turnContext);
      }
    },

    noteTurnEnded(sessionId: string): void { inTurn.delete(sessionId); },

    noteTerminalError(event: AgentEvent, sessionId: string): void {
      if (event.source === 'claude-code' || event.source === 'codex' || event.source === 'pi') {
        turnModelPromiseBySession.delete(sessionId);
      }
    },

    usageTarget(sessionId: string, event: AgentEvent, consumed: string | undefined, pendingFailed: Map<string, string>,
      isTerminalError: boolean): string | undefined {
      let target = consumed;
      if (isTerminalError && event.type !== 'done') {
        if (target) pendingFailed.set(sessionId, target);
      } else {
        const handedOver = pendingFailed.get(sessionId);
        if (!target && handedOver) target = handedOver;
        pendingFailed.delete(sessionId);
      }
      if (event.type === 'done' && event.source === 'claude-code') {
        if (isTurnContinuationBoundaryEvent(event)) productTurnUsageTargetTracker.remember(sessionId, target);
        else target = productTurnUsageTargetTracker.finish(sessionId, target);
      }
      return target;
    },

    record(session: Session, event: AgentEvent, persistId: string | undefined, history: HistoryQueue,
      owner: CurrentDbClientSnapshot | null | undefined): void {
      const isContinuationBoundary = isTurnContinuationBoundaryEvent(event);
      const silentStopDone = event.type === 'done' && (event.data as { silentStop?: boolean } | null | undefined)?.silentStop === true;
      const completedTurnWallClockMs = event.type === 'done' && event.source === 'claude-code' && !isContinuationBoundary && !silentStopDone
        ? productTurnWallClockTracker.finish(session.id) : undefined;
      if (!accepting || !owner || owner !== getOwner()) return;
      context.run({ sessionId: session.id, owner, scope: captureDataOwnerBroadcastScope(), history }, () => {
        recordSessionClaudeTurnUsage(recorderDeps, session, event, persistId, completedTurnWallClockMs, isContinuationBoundary);
        recordSessionCodexTurnUsage(recorderDeps, session, event, persistId);
        recordSessionPiTurnUsage(recorderDeps, session, event, persistId);
        recordSessionAcpTurnUsage(session, event, persistId);
      });
      options.recordPartyUsage?.(session, event);
    },

    clear(sessionId: string): void {
      lastReportedCostUsdBySession.delete(sessionId);
      lastReportedModelUsageBySession.delete(sessionId);
      turnModelPromiseBySession.delete(sessionId);
      turnUsageContextBySession.delete(sessionId);
      productTurnWallClockTracker.clear(sessionId);
      productTurnUsageTargetTracker.clear(sessionId);
      claudeOutputLagTimingGuard.clear(sessionId);
      inTurn.delete(sessionId);
    },

    bindQuotaRefreshers(next: HostUsageQuotaRefreshers): void { quotaRefreshers = next; },

    retryPending,
    onProfileReleased(): void {
      if (retryDeferred) void retryPending();
      void settleHostCodexAccountUsage();
    },

    async drain(): Promise<void> {
      accepting = false;
      while (tracked.size) await Promise.allSettled([...tracked]);
      await flushSessionPiTurnUsage();
      cancelTodaySpendRefresh();
    },
    open(): void {
      accepting = true;
      closed = false;
    },
    close(): void {
      closed = true;
      stopPricingRecovery();
      cancelTodaySpendRefresh();
    },
  };
}

export type HostUsageRecording = ReturnType<typeof createHostUsageRecording>;
