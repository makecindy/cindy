import type { AgentDeps } from '@cindy/maker-core';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import type { GhostTurnUsageSegment } from '../../shared/ghost.js';
import type { GhostOwnerScope } from './ghostOwnerScope.js';
import {
  isPrPublishFallbackTurnOrigin,
  trackPendingPrPublishFallback,
  TurnPrPublishTracker,
} from './prPublishFallback.js';
import type { createRuntimePluginHost } from './runtimePluginHostCore.js';
import {
  GhostActivityTracker, GhostTapPendingQueue, GhostTurnOriginTracker, GhostTurnTranslator, isIndependentChildUsageReceipt,
  normalizeTurnUsage, readStatusIsRunning, type GhostInteractionActivityKind, type GhostSubscriptionGateway, type MinimalAgentEvent,
} from './subscriptionGateway.js';
import type { GhostTaskEventIndex } from './taskEventIndex.js';

type PrRefs = ReturnType<TurnPrPublishTracker['finishTurn']>;
type IsEligible = ReturnType<typeof createRuntimePluginHost>['isGhostEligibleSession'];

export interface GhostSessionTapPorts {
  gateway(): Pick<GhostSubscriptionGateway, 'publish'> & Partial<Pick<GhostSubscriptionGateway, 'deliverModelRequestUsage' | 'hasUsageTarget'>>;
  isEligible: IsEligible;
  observeTool(sessionId: string, event: MinimalAgentEvent): void;
  onUnhandledPrs?(sessionId: string, prs: PrRefs): void;
  log: Record<'debug' | 'warn', (message: string, meta?: Record<string, unknown>) => void>;
}

export interface GhostSessionTap {
  handleEvent(ev: MinimalAgentEvent & { turnOrigin?: { kind?: string } }): void;
  interactionObserver: {
    onStart(request: PendingActivityRequest, route?: { origin?: { kind?: string } }): void;
    onEnd(request: PendingActivityRequest, route?: { origin?: { kind?: string } }): void;
  };
  dispose(): void;
}

export interface GhostSessionNotifierPorts {
  ownerScope: GhostOwnerScope;
  gateway(): Pick<GhostSubscriptionGateway, 'preparePublish'>;
  isEligible: IsEligible;
}

type PendingActivityRequest = {
  kind: GhostInteractionActivityKind;
  requestId: string;
};

export function createGhostSessionTapWith(ports: GhostSessionTapPorts, sessionId: string, initialAgent = 'unknown'): GhostSessionTap {
  let prPublishTranslator: GhostTurnTranslator | null = null;
  let prPublishTracker: TurnPrPublishTracker | null = null;
  let disposed = false;
  let state: 'unknown' | 'resolving' | 'eligible' | 'pr-fallback-only' | 'ineligible' = 'unknown';
  const origin = new GhostTurnOriginTracker();
  let attempts = 0;
  const MAX_ATTEMPTS = 5;
  const MAX_PENDING = 32;
  type Publication = Parameters<GhostSubscriptionGateway['publish']>;
  const pending = new GhostTapPendingQueue<Publication>(MAX_PENDING, () => {
    ports.log.warn('ghost session tap pending overflow while resolving eligibility', {
      sessionId,
      cap: MAX_PENDING,
    });
  });
  const prPending: MinimalAgentEvent[] = [];
  const pushPrPending = (ev: MinimalAgentEvent): void => {
    if (prPending.length >= MAX_PENDING) prPending.shift();
    prPending.push(ev);
  };
  const dispatchPrPublishEvent = (ev: MinimalAgentEvent): void => {
    if (!prPublishTranslator || !prPublishTracker) return;
    if (ev.type === 'done') {
      prPublishTracker.handleEvent(ev);
      prPublishTranslator.handleEvent(ev);
      return;
    }
    prPublishTranslator.handleEvent(ev);
    prPublishTracker.handleEvent(ev);
  };
  const initPrPublishFallback = (agentKind: string | undefined): void => {
    prPublishTracker = new TurnPrPublishTracker();
    prPublishTranslator = new GhostTurnTranslator({
      sessionId,
      agent: agentKind ?? 'unknown',
      trackModelRequests: false,
      now: () => Date.now(),
      sink: {
        turnStart: () => {
          prPublishTracker?.beginTurn();
        },
        turnEnd: (d) => {
          const unhandledPrs = prPublishTracker?.finishTurn(d.endReason === 'completed') ?? [];
          if (unhandledPrs.length > 0) {
            ports.onUnhandledPrs?.(sessionId, unhandledPrs);
          }
        },
      },
    });
  };

  const publish = (...event: Publication): void => {
    if (state === 'eligible') ports.gateway().publish(...event);
    else if (!disposed && (state === 'unknown' || state === 'resolving')) pending.push(event);
  };
  const activity = new GhostActivityTracker({
    sessionId,
    sink: { activity: (name, data) => publish('activity', name, data) },
  });
  let agent = initialAgent;
  const hasUsageTarget = () => {
    try { return ports.gateway().hasUsageTarget?.(sessionId) === true; }
    catch { return false; }
  };
  const deliver = (requests?: GhostTurnUsageSegment[]) => {
    if (!requests?.some(row => row.requestId)) return;
    try { ports.gateway().deliverModelRequestUsage?.(sessionId, requests); }
    catch { ports.log.warn('model request usage projection failed'); }
  };
  let automation: GhostTurnTranslator | undefined;
  const observeAutomation = (ev: MinimalAgentEvent, starting: boolean) => {
    if (starting) {
      if (!hasUsageTarget()) {
        automation?.dispose();
        automation = undefined;
        return;
      }
      translator.dispose();
    } else if (!automation) return;
    automation ??= new GhostTurnTranslator({
      sessionId,
      get agent() { return agent; },
      now: () => Date.now(),
      sink: {
        turnStart: () => {},
        subagentUsage: d => deliver(d.requests),
        turnEnd: d => deliver(d.usage?.requests),
      },
    });
    automation.handleEvent(ev);
  };
  const translator = new GhostTurnTranslator({
    sessionId,
    get agent() { return agent; },
    now: () => Date.now(),
    sink: {
      turnStart: d => {
        publish('turn', 'did-turn-start', d);
        if (state !== 'ineligible' && state !== 'pr-fallback-only') activity.beginTurn();
      },
      subagentUsage: d => {
        deliver(d.requests);
        publish('turn', 'did-subagent-usage', d);
      },
      turnEnd: d => {
        deliver(d.usage?.requests);
        activity.finishTurn();
        publish('turn', 'did-turn-end', d);
      },
    },
  });
  const discardSubscription = (): void => {
    state = 'ineligible';
    pending.clear();
    if (!hasUsageTarget()) translator.dispose();
    activity.reset();
  };

  const failOrRetryResolve = (): void => {
    if (attempts >= MAX_ATTEMPTS) {
      discardSubscription();
      prPending.length = 0;
      return;
    }
    state = 'unknown';
  };

  const describeResolveError = (err: unknown): string => {
    try {
      if (err instanceof Error) return err.name || 'Error';
      if (typeof err === 'string') return 'string';
      return typeof err;
    } catch {
      return 'unknown';
    }
  };

  const handleResolveError = (err: unknown): void => {
    if (disposed) return;
    const attempt = attempts;
    failOrRetryResolve();
    const reason = describeResolveError(err);
    try {
      ports.log.warn('ghost session tap eligibility check failed', {
        sessionId,
        attempt,
        reason,
      });
    } catch {
    }
  };

  const kickResolve = (): void => {
    if (disposed || state !== 'unknown') return;
    if (attempts >= MAX_ATTEMPTS) {
      discardSubscription();
      prPending.length = 0;
      return;
    }
    state = 'resolving';
    attempts += 1;
    let eligibilityPromise: Promise<Awaited<ReturnType<IsEligible>>>;
    try {
      eligibilityPromise = Promise.resolve(ports.isEligible(sessionId));
    } catch (err) {
      handleResolveError(err);
      return;
    }
    const resolution = eligibilityPromise.then((info) => {
      if (disposed) return;
      if (info.outcome === 'retry') {
        failOrRetryResolve();
        return;
      }
      if (info.outcome === 'ineligible') {
        discardSubscription();
        if (info.prPublishFallbackEligible && ports.onUnhandledPrs) {
          initPrPublishFallback(info.agentKind);
          state = 'pr-fallback-only';
          const replayPr = prPending.splice(0);
          for (const ev of replayPr) dispatchPrPublishEvent(ev);
          return;
        }
        prPending.length = 0;
        return;
      }
      agent = info.agentKind ?? initialAgent;
      if (ports.onUnhandledPrs) initPrPublishFallback(info.agentKind);
      state = 'eligible';
      const replay = pending.drain();
      const replayPr = prPending.splice(0);
      ports.log.debug('ghost session tap eligible', {
        sessionId,
        replay: replay.length,
        ...(pending.dropped > 0 ? { droppedPending: pending.dropped } : {}),
      });
      for (const event of replay) publish(...event);
      for (const ev of replayPr) dispatchPrPublishEvent(ev);
    }, handleResolveError);
    if (ports.onUnhandledPrs) {
      trackPendingPrPublishFallback(sessionId, resolution);
    }
    void resolution;
  };

  return {
    handleEvent(ev) {
      if (disposed) return;
      try { ports.observeTool(sessionId, ev); }
      catch { ports.log.warn('tool observation projection failed'); }
      origin.noteEvent(ev);
      const isChildReceipt = ev.type === 'account_usage' && isIndependentChildUsageReceipt(ev.data);
      const userOrigin = !ev.turnOrigin?.kind || ev.turnOrigin.kind === 'user';
      const isUserTurn = userOrigin || isChildReceipt;
      const isPrTurn = isPrPublishFallbackTurnOrigin(ev.turnOrigin?.kind);
      if (ev.type === 'account_usage' && ev.source === 'pi' && !isChildReceipt) {
        deliver(normalizeTurnUsage(ev.data, undefined, { sessionId, agent: 'pi' })?.requests);
      }
      const starting = readStatusIsRunning(ev) === true && !isTurnContinuationBoundaryEvent(ev);
      if (userOrigin && starting) automation?.dispose();
      if (!userOrigin || (isChildReceipt && !origin.isUserTurn())) observeAutomation(ev, starting);
      if (!isUserTurn && !isPrTurn) return;
      if (isUserTurn) {
        if (state !== 'ineligible' && state !== 'pr-fallback-only') {
          activity.handleEvent(ev);
          translator.handleEvent(ev);
        } else if (readStatusIsRunning(ev) !== true || hasUsageTarget()) {
          translator.handleEvent(ev);
        }
      }
      if (state === 'ineligible') return;
      if (state === 'eligible' || state === 'pr-fallback-only') {
        if (isPrTurn) dispatchPrPublishEvent(ev);
        return;
      }
      const snapshot: MinimalAgentEvent = {
        type: ev.type,
        data: ev.data,
        source: ev.source,
        ...(ev.turnContinuationId !== undefined
          ? { turnContinuationId: ev.turnContinuationId }
          : {}),
      };
      if (isPrTurn) {
        pushPrPending(snapshot);
      }
      kickResolve();
    },
    interactionObserver: {
      onStart(request, route) {
        if (disposed || state === 'ineligible' || state === 'pr-fallback-only') return;
        if (!origin.acceptsInteraction(route)) return;
        activity.startInteraction(request.kind, request.requestId);
        if (state !== 'eligible') kickResolve();
      },
      onEnd(request, route) {
        if (disposed || state === 'ineligible' || state === 'pr-fallback-only') return;
        void route;
        activity.endInteraction(request.kind, request.requestId);
        if (state !== 'eligible') kickResolve();
      },
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      const guard = (stage: string, fn: () => void): void => {
        try {
          fn();
        } catch (err) {
          ports.log.warn('ghost session tap dispose failed', {
            sessionId,
            stage,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      };
      guard('activity', () => activity.finishAll());
      guard('turn', () => translator.dispose());
      guard('automation', () => automation?.dispose());
      guard('prPublish', () => prPublishTranslator?.dispose());
      activity.reset();
      prPublishTranslator = null;
      prPublishTracker = null;
      pending.clear();
      prPending.length = 0;
      state = 'ineligible';
    },
  };
}

export function createGhostSessionNotifier(ports: GhostSessionNotifierPorts) {
  return function notifyGhostSessionEvent(
    kind: 'created' | 'archived' | 'switched' | 'updated',
    data: { sessionId: string; workdir?: string; changes?: { title?: string } },
    shouldPublish: () => boolean | Promise<boolean> = () => true,
    onRetry: (resetPrimary?: boolean) => void = () => {},
  ): void {
    void (async () => {
      try {
        const owner = ports.ownerScope.capture();
        let publishSessionEvent: Awaited<ReturnType<GhostSubscriptionGateway['preparePublish']>>;
        try {
          publishSessionEvent = await ports.gateway().preparePublish('session');
        } catch {
          onRetry(true);
          return;
        }
        if (!publishSessionEvent) {
          if (ports.ownerScope.isCurrent(owner) && ports.ownerScope.isStable(owner)) {
            await shouldPublish();
          }
          return;
        }
        const info = await ports.isEligible(
          data.sessionId,
          kind === 'switched' ? 'session-switch' : 'default',
        );
        if (info.outcome !== 'eligible') {
          if (info.outcome === 'retry') onRetry();
          return;
        }
        const payload =
          data.workdir === undefined && info.workdir !== undefined
            ? { ...data, workdir: info.workdir }
            : data;
        if (!(await shouldPublish())) return;
        if (!ports.ownerScope.isCurrent(owner) || !ports.ownerScope.isStable(owner)) return;
        publishSessionEvent(
          kind === 'created'
            ? 'did-session-created'
            : kind === 'archived'
              ? 'did-session-archived'
              : kind === 'updated'
                ? 'did-session-updated'
                : 'did-session-switched',
          payload,
        );
      } catch {
      }
    })();
  };
}

export function createGhostNativeRecoveryObserver(ports: {
  index(): GhostTaskEventIndex | null;
  ownerStamp(): DataOwnerPushStamp | undefined;
  isCurrent(owner: DataOwnerPushStamp): boolean;
  gateway(): GhostSubscriptionGateway;
  log: Pick<GhostSessionTapPorts['log'], 'warn'>;
}): NonNullable<AgentDeps['nativeRecoveryObserver']> {
  const guarded = <T>(action: () => T): T | undefined => {
    try { return action(); }
    catch { ports.log.warn('native recovery event delivery failed'); return undefined; }
  };
  return sessionId => {
    const owner = guarded(() => ports.index()?.wantsNativeRecovery() ? ports.ownerStamp() : undefined);
    return owner && {
      publish: (engine, nativeEvent, metadata) => guarded(() => {
        const index = ports.isCurrent(owner) ? ports.index() : null;
        if (index?.wantsNativeRecovery()) index.publishNativeRecovery({ sessionId, engine, nativeEvent, metadata }, owner, ports.gateway);
      }),
    };
  };
}
