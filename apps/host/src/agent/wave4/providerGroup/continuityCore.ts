import type { AgentKind } from '@cindy/maker-core';
import { setTimeout as delay } from 'node:timers/promises';
import { interruptedTurnResumeDelayMs, type InterruptedTurnErrorSignals } from '../../../../../desktop/src/main/maker-ipc/interruptedTurnAutoResume.js';
import type { ProviderGroupDirectory } from '../../../../../desktop/src/main/provider-group/directory.js';
import {
  decideProviderGroupFailure, providerGroupFailureSignals, type ProviderGroupFailureDecision,
} from '../../../../../desktop/src/main/provider-group/failurePolicy.js';
import { PROVIDER_GROUP_TURN_WINDOW_MS, type ProviderGroupPickInput, type ProviderGroupRouter } from '../../../../../desktop/src/main/provider-group/router.js';
import {
  PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS, PROVIDER_GROUP_PROBE_TIMEOUT_MS, PROVIDER_GROUP_RECENT_DROP_MS, PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS,
} from '../../../../../desktop/src/main/provider-group/service.js';
import { withTimeout } from '../../../../../desktop/src/main/provider-group/sessionGroupCore.js';
import { providerGroupMemberUsageState } from '../../../../../desktop/src/main/provider-group/usage.js';
import type { ProviderGroupConfig, ProviderGroupMember } from '../../../../../desktop/src/shared/providerGroup.js';

type Probe = 'ok' | 'offline' | 'unavailable';
type Switching = ProviderGroupFailureDecision & { action: 'switch' };
export type ProviderGroupSleep = (ms: number, signal: AbortSignal) => Promise<void>;

export interface ProviderGroupContinuityTarget {
  readonly key: string;
  readonly providerId: string;
  readonly agentDeviceId: string | null;
}

export interface ProviderGroupContinuityTurn {
  readonly sessionId: string;
  readonly providerId: string;
  readonly config: ProviderGroupConfig;
  readonly agentKind: AgentKind;
  readonly model: string;
  readonly pick: Pick<ProviderGroupPickInput, 'reservePercent' | 'localTask' | 'ownComputer'>;
  readonly router: Pick<ProviderGroupRouter, 'pick' | 'markTried' | 'triedThisTurn' | 'coolingUntil' | 'resetTurn' | 'releaseReservation'>;
  readonly directory: Pick<ProviderGroupDirectory, 'resolveMembers' | 'probe' | 'offlineForMs'>;
  readonly signal: AbortSignal;
  check(): void;
  cool(memberKey: string, decision: Switching, signals: InterruptedTurnErrorSignals): void;
  returned(agentDeviceId: string): void;
  unreachable?(): Iterable<string>;
}

export type ProviderGroupTargetMove<T> = { moved: true; value: T } | { moved: false; error: unknown };
export type ProviderGroupSwitch<T> = { moved: true; value: T; from: string | undefined; to: string } | { moved: false; failed: boolean; exhausted?: true; stayed?: true };
export type ProviderGroupAttempt = (attempt: number) => void;

const pause: ProviderGroupSleep = (ms, signal) => delay(ms, undefined, { signal }).catch(() => undefined);

function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve, reject) => {
    const stop = () => resolve(undefined);
    signal.addEventListener('abort', stop, { once: true });
    work.then(value => {
      signal.removeEventListener('abort', stop);
      resolve(value);
    }, (error: unknown) => {
      signal.removeEventListener('abort', stop);
      reject(error);
    });
  });
}

export function createProviderGroupContinuity(sleep: ProviderGroupSleep = pause, now: () => number = Date.now) {
  const reconnects = new Map<string, Map<string, { used: number; at: number }>>();

  function nextAttempt(sessionId: string, memberKey: string): number | null {
    const at = now();
    const perMember = reconnects.get(sessionId) ?? new Map<string, { used: number; at: number }>();
    const previous = perMember.get(memberKey);
    const used = previous && at - previous.at <= PROVIDER_GROUP_TURN_WINDOW_MS ? previous.used : 0;
    if (used >= PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS) return null;
    perMember.set(memberKey, { used: used + 1, at });
    reconnects.set(sessionId, perMember);
    return used + 1;
  }

  function open(turn: ProviderGroupContinuityTurn) {
    const { sessionId, providerId, router, directory, signal } = turn;
    function settle() {
      signal.throwIfAborted();
      turn.check();
    }

    async function probe(target: ProviderGroupContinuityTarget): Promise<Probe> {
      if (!target.agentDeviceId) return 'ok';
      const state = await until(withTimeout(directory.probe(target.agentDeviceId, target.providerId), PROVIDER_GROUP_PROBE_TIMEOUT_MS), signal);
      settle();
      return state ?? 'offline';
    }

    async function knownDown(target: ProviderGroupContinuityTarget): Promise<boolean> {
      if (router.coolingUntil(providerId, target.key, turn.model) !== null) return true;
      if (!target.agentDeviceId || !directory.offlineForMs) return false;
      const offlineFor = await until(withTimeout(directory.offlineForMs(target.agentDeviceId), PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS), signal);
      settle();
      return typeof offlineFor === 'number' && offlineFor >= PROVIDER_GROUP_RECENT_DROP_MS;
    }

    async function moveAwayReason(memberKey: string, reservePercent = 0): Promise<{ reason: string } | false | null> {
      const resolved = await until(withTimeout(directory.resolveMembers(providerId, turn.config), PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS), signal);
      settle();
      const state = resolved?.find(r => r.member.key === memberKey);
      if (!state) return null;
      const usage = state.providerContinuity?.stale ? null : providerGroupMemberUsageState(state, turn.model, now(), turn.agentKind);
      if (reservePercent > 0 && (usage?.limited || (usage?.minWindowLeft != null && usage.minWindowLeft <= reservePercent))) {
        return { reason: 'below-reserve' };
      }
      const cooling = router.coolingUntil(providerId, memberKey, turn.model) !== null || usage?.limited === true;
      if (state.state === 'ok' && !cooling) return false;
      return { reason: cooling ? 'cooling' : state.state };
    }

    type Wait = { knownOffline?: boolean; connectionLost?: boolean; knownDown?: boolean };
    async function awaitReturn(target: ProviderGroupContinuityTarget, options: Wait, attempted?: ProviderGroupAttempt) {
      const outcome = await waitFor(target, options, attempted);
      if (outcome === 'back' && target.agentDeviceId) {
        turn.returned(target.agentDeviceId);
        settle();
      }
      return outcome;
    }

    async function waitFor(target: ProviderGroupContinuityTarget, options: Wait, attempted?: ProviderGroupAttempt) {
      if (!target.agentDeviceId) return 'gone' as const;
      if (!options.knownOffline) {
        const first = await probe(target);
        if (first === 'unavailable') return 'gone' as const;
        if (first === 'ok') {
          if (!options.connectionLost) return 'reachable' as const;
          const attempt = nextAttempt(sessionId, target.key);
          if (attempt === null) return 'gone' as const;
          attempted?.(attempt);
          return 'back' as const;
        }
      }
      if (options.knownDown && await knownDown(target)) return 'gone' as const;
      for (;;) {
        settle();
        const attempt = nextAttempt(sessionId, target.key);
        if (attempt === null) return 'gone' as const;
        attempted?.(attempt);
        await sleep(interruptedTurnResumeDelayMs(attempt), signal);
        settle();
        const state = await probe(target);
        if (state === 'ok') return 'back' as const;
        if (state === 'unavailable') return 'gone' as const;
      }
    }

    async function switchAway<T>(from: string, move: (member: ProviderGroupMember) => Promise<ProviderGroupTargetMove<T>>,
      onWait?: ProviderGroupAttempt, otherAccount = false): Promise<ProviderGroupSwitch<T>> {
      if (!otherAccount) router.markTried(sessionId, from);
      const waiting: ProviderGroupMember[] = [];
      const retrying = new Set<string>();
      let failed = false;
      for (;;) {
        settle();
        const exclude = new Set(router.triedThisTurn(sessionId));
        if (!otherAccount) exclude.add(from);
        for (const key of retrying) exclude.delete(key);
        for (const key of turn.unreachable?.() ?? []) exclude.add(key);
        const pick = await router.pick({
          providerId, model: turn.model, agentKind: turn.agentKind, ...turn.pick, exclude, fresh: true, reserveFor: sessionId,
        } as ProviderGroupPickInput);
        settle();
        if (pick.kind !== 'member' || pick.member.kind === 'share' || exclude.has(pick.member.key)
          || pick.resolved.find(r => r.member.key === pick.member.key)?.providerContinuity?.stale) {
          router.releaseReservation?.(sessionId);
          if (pick.kind === 'unavailable') {
            let back = false;
            for (let member = waiting.pop(); member && !back; member = waiting.pop()) {
              back = await awaitReturn(member, { knownOffline: true }, onWait) === 'back';
              if (back) retrying.add(member.key);
            }
            if (back) continue;
          }
          if (!failed) router.resetTurn(sessionId);
          return pick.kind === 'member' ? { moved: false, failed } : { moved: false, failed, exhausted: true };
        }
        const member = pick.member;
        if (member.key === from) {
          router.releaseReservation?.(sessionId);
          return { moved: false, failed, stayed: true };
        }
        const result = await move(member);
        if (result.moved) {
          const left = pick.resolved.find(r => r.member.key === from);
          return { ...result, from: left && !left.pending ? left.label : undefined, to: pick.label };
        }
        router.releaseReservation?.(sessionId);
        settle();
        const signals = providerGroupFailureSignals(result.error);
        const decision = decideProviderGroupFailure(signals, 'target');
        if (decision.action !== 'switch') return { moved: false, failed };
        failed = true;
        router.markTried(sessionId, member.key);
        if (decision.cool) turn.cool(member.key, decision, signals);
        retrying.delete(member.key);
        if (decision.connection === 'lost' && !waiting.some(m => m.key === member.key)) waiting.push(member);
      }
    }

    return { probe, moveAwayReason, awaitReturn, switchAway };
  }

  return { open, settled: (sessionId: string) => { reconnects.delete(sessionId); } };
}
