import type { IsAwaitingCodexAccount } from '../subscription-accounts/accountServiceError.js';
import { formatUnavailableModelGroup, isAcpSourceUnavailableError } from '@cindy/maker-shared/error-redaction';
import { throwIpcError } from '../utils/ipcValidate.js';
import { readModelGroupReserveForDispatch, readModelGroupReservePolicyForDispatch } from '../model-groups/sessionBindings.js';
import { isPluginGroupProviderId } from '../../shared/pluginGroupIdentity.js';
import { pluginGroupSessionMemberKey, type PluginGroupSessionRow } from './pluginGroupSessionEligibility.js';
import type { AgentKind, EngineKind } from '@cindy/maker-core';
import type { UsageLimitRecoveryOptions } from '../maker-ipc/usageLimitAutoResume.js';

import {
  USAGE_LIMIT_RESET_AUTO_RESUME_REASON,
  type AutoResumeInfo,
} from '../../shared/agentInputQueue.js';
import type {
  ProviderGroupConfig,
  ProviderGroupCoolingInfo,
  ProviderGroupMember,
  ProviderGroupMemberQuota,
  ProviderGroupRebalanceSuggestion,
  ProviderGroupRemoteCoolCause,
  ProviderGroupRemotePick,
  ProviderGroupSessionGroup,
  ProviderGroupView,
  ProviderGroupUsageLimit,
} from '../../shared/providerGroup.js';
import { providerGroupMemberKey } from '../../shared/providerGroup.js';
import { promptCacheTtlMsForProvider } from '../../shared/modelGroups.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import {
  localGroupMemberKey,
  PROVIDER_GROUP_ADOPT_TIMEOUT_MS,
  readProviderGroupSessionGroup,
  remoteGroupMemberKey,
  remoteGroupProviderId,
  withTimeout,
  type ProviderGroupSessionRow,
} from './sessionGroupCore.js';
import {
  interruptedTurnResumeDelayMs,
  type InterruptedTurnErrorSignals,
} from '../maker-ipc/interruptedTurnAutoResume.js';
import type { ProviderGroupBinding, ProviderGroupRef } from './bindings.desktop.js';
import type { ProviderGroupDirectory } from './directory.js';
import type { ProviderGroupGuestSwitch } from './guestSwitch.js';
import type { DirectGuestRecovery } from '../remote-agent/controller/service.js';
import { isProviderGroupLocalCapacityError } from './localCapacity.js';
import { providerGroupMemberUsageState, providerGroupRebalanceTarget } from './usage.js';
import {
  PROVIDER_GROUP_DEFAULT_COOLDOWN_MS,
  PROVIDER_GROUP_FAILURE_COOLDOWN_MS,
  PROVIDER_GROUP_TURN_WINDOW_MS,
  type ProviderGroupRouter,
} from './router.js';
import {
  PROVIDER_GROUP_SUPERSEDED_ERROR,
  ProviderGroupMemberBlockedError,
  decideProviderGroupFailure,
  describeProviderGroupFailure,
  isProviderGroupModelUnavailable,
  providerGroupUnavailableError,
  providerGroupFailureSignals,
  type ProviderGroupFailureCause,
  type ProviderGroupFailureDecision,
  type ProviderGroupFailurePhase,
} from './failurePolicy.js';

export {
  PROVIDER_GROUP_SUPERSEDED_ERROR,
  PROVIDER_GROUP_UNAVAILABLE_ERROR,
  ProviderGroupMemberBlockedError,
} from './failurePolicy.js';

export type { ProviderGroupSessionRow } from './sessionGroupCore.js';
export { PROVIDER_GROUP_ADOPT_TIMEOUT_MS } from './sessionGroupCore.js';

export interface ProviderGroupRemoteSessionRow {
  agentKind: AgentKind | 'acp';
  model: string | null;
  providerId: string | null;
  agentDeviceId: string | null;
  remoteHostId: string | null;
  sdkSessionId: string | null;
}

export interface ProviderGroupRoute {
  agentDeviceId: string | null;
  providerId: string | null;
}

export interface ProviderGroupSwitchTargetResult extends ProviderGroupRoute {
  commitBinding(): Promise<void>;
}

export interface ProviderGroupStartContext {
  sessionId: string;
  groupProviderId: string;
  groupDeviceId: string | null;
  agentKind: AgentKind;
  model: string;
  member: ProviderGroupMember;
  route: ProviderGroupRoute;
  overrideRoute: boolean;
  localProviderId: string | null;
  pendingGroupAdoption?: boolean;
  config?: ProviderGroupConfig;
  offlineRouting?: boolean;
}

interface Logger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface ProviderGroupRemoteGroups {
  boundReserve?(deviceId: string, providerId: string, sessionId: string, model: string, reservePercent: number): Promise<boolean | undefined>;
  readGroup(ownerDeviceId: string, providerId: string,
    options?: { allowSnapshot?: boolean }): Promise<ProviderGroupConfig | null | undefined>;
  readSnapshotGroup?(ownerDeviceId: string, providerId: string): Promise<ProviderGroupConfig | null>;
  pick(ownerDeviceId: string, input: {
    sessionId: string;
    providerId: string;
    agentKind: 'claude-code' | 'codex' | 'pi';
    model: string;
    exclude: readonly string[];
    quotaRebalance?: string;
    reservePercent?: number;
    allowOffline?: boolean;
  }): Promise<ProviderGroupRemotePick>;
  cool(ownerDeviceId: string, input: {
    providerId: string;
    memberKey: string;
    cause: ProviderGroupRemoteCoolCause;
    resetAt: number | null;
    model?: string;
  }): Promise<void>;
  view(ownerDeviceId: string, providerId: string, model?: string, agentKind?: AgentKind, reservePercent?: number): Promise<ProviderGroupView>;
  invalidate(ownerDeviceId: string): void;
}

export type ProviderGroupEligibilityContext =
  | { kind: 'failure'; token: number; lease?: object | null; reason?: InterruptedTurnErrorSignals['reason'] }
  | { kind: 'before-send'; clientId?: string; scheduled?: boolean }
  | { kind: 'rebalance' | 'reconnect' }
  | { kind: 'restart'; verifiedGroup?: true };

export interface ProviderGroupServiceDeps {
  isLocalApiAccount?(providerId: string): boolean;
  readBoundQuotaBelowReserve?(
    sessionId: string, row: ProviderGroupSessionRow, percent: number,
  ): Promise<boolean | undefined>;
  router: ProviderGroupRouter;
  directory: ProviderGroupDirectory;
  readGroup(providerId: string): ProviderGroupConfig | null;
  prepareLocalAccountPool?(providerId: string): Promise<void>;
  isMigratedLocalAccountGroup?(providerId: string): boolean;
  remote?: ProviderGroupRemoteGroups;
  localDeviceId?(): string | null;
  readBinding(sessionId: string): ProviderGroupBinding | null;
  writeBinding(
    sessionId: string,
    binding: { providerId: string; memberKey: string; groupDeviceId?: string | null } | null,
  ): Promise<void>;
  isReleased(sessionId: string, group: ProviderGroupRef): boolean;
  markReleased(sessionId: string, group: ProviderGroupRef): Promise<void>;
  readSessionRow(sessionId: string): Promise<ProviderGroupSessionRow | null>;
  readPluginSessionRow?(sessionId: string): Promise<PluginGroupSessionRow | null>;
  readRemoteSessionRow?(sessionId: string): Promise<ProviderGroupRemoteSessionRow | null>;
  resolveImplicitProvider(agentKind: AgentKind, model: string, agentDeviceId?: string): Promise<string | null>;
  persistRoute(sessionId: string, route: ProviderGroupRoute): Promise<void>;
  hasAssistantHistory(sessionId: string): Promise<boolean>;

  isFailoverEligible(sessionId: string, context: ProviderGroupEligibilityContext): Promise<boolean>;
  leaseRecovery(sessionId: string, token: number): object | null;
  isLeaseCurrent(sessionId: string, lease: object): boolean;
  rearmContinue(sessionId: string, lease: object, resumeAt: number | null): number | null;
  cancelContinue(sessionId: string, token: number): void;
  switchAgentLocation(
    sessionId: string,
    route: { agentKind: EngineKind; model: string; providerId: string | null; agentDeviceId: string | null },
    options?: { beforeSend?: boolean; isCurrent?: () => boolean; relocate?: boolean; reason?: 'quota-rebalance'; recoveryToken?: number;
      onRelocationMutationStart?: () => void },
  ): Promise<void>;
  readAutoRebalance?(sessionId: string): boolean;
  writeAutoRebalance?(sessionId: string): Promise<void>;
  readRebalanceDisabled?(sessionId: string): boolean;
  isAwaitingCodexAccount?: IsAwaitingCodexAccount;
  writeRebalanceEnabled?(sessionId: string, enabled: boolean): Promise<void>;
  guestSwitch?: Pick<ProviderGroupGuestSwitch, 'offer' | 'hasOffer' | 'claim' | 'release' | 'drop'>;
  directGuestSession?(sessionId: string): {
    ownerRoute: string;
    target?: string;
    requestSwitch(): Promise<string | undefined>;
    captureRecovery?(): DirectGuestRecovery | null;
    probeReconnect?(isCurrent?: () => boolean): Promise<'ok' | 'offline' | 'unavailable'>;
  } | null;
  isTurnRunning(sessionId: string): boolean;
  hasLiveSession?(sessionId: string): boolean;
  continueSession(
    sessionId: string,
    token: number,
    info: AutoResumeInfo,
    localMixedAccountSwitch?: boolean,
  ): Promise<'resumed' | 'superseded' | 'no-progress'>;
  readAccountSwitch?(sessionId: string, orphanOnly?: boolean): Promise<string | null>;
  commitExternalAutomaticRecovery?(sessionId: string): void;
  releaseExternalAutomaticRecovery?(sessionId: string): void;
  isLocalAccountPoolTurn?(sessionId: string): boolean;
  isLocalSubscriptionMultiAccountTurn?(sessionId: string): boolean;
  maySwitchOrphanedCodexAccount?(sessionId: string): boolean;
  fallback(sessionId: string, signals: InterruptedTurnErrorSignals, token: number, options?: UsageLimitRecoveryOptions): void;
  readResetAt(signals: InterruptedTurnErrorSignals): number | null;
  now(): number;
  sleep?(ms: number): Promise<void>;
  isPeerRestarting?(agentDeviceId: string): boolean;
  onPeerRecovered?(agentDeviceId: string, wake: () => void): () => void;
  isPeerLocallyOffline?(agentDeviceId: string): boolean;
  log: Logger;
}

export interface ProviderGroupService {
  assignBeforeStart(input: {
    sessionId: string;
    agentKind: AgentKind;
    model: string;
    startRow?: ProviderGroupSessionRow;
  }): Promise<ProviderGroupStartContext | null>;
  nextAfterStartFailure(context: ProviderGroupStartContext, error: unknown, options?: { resuming: boolean }): Promise<ProviderGroupStartContext | null>;
  resolveSwitchTarget(
    sessionId: string,
    target: {
      agentKind: AgentKind;
      model: string;
      providerId: string | null;
      agentDeviceId: string | null;
      current: ProviderGroupRoute;
    },
  ): Promise<ProviderGroupSwitchTargetResult | null>;
  mayHandleTurnError(sessionId: string, signals: InterruptedTurnErrorSignals): boolean;
  onTurnError(
    sessionId: string,
    signals: InterruptedTurnErrorSignals,
    token: number,
    hooks?: ProviderGroupTurnErrorHooks,
  ): Promise<void>;
  beforeSend(sessionId: string, options?: ProviderGroupBeforeSendOptions): Promise<void>;
  claimGuestStartSwitch(sessionId: string): boolean;
  prepareGuestStartSwitch(sessionId: string, options?: { directOnly?: true; offerOnly?: true; signal?: AbortSignal }): Promise<{ isCurrent(): boolean; dispose(): void } | null>;
  trackGuestStartRecovery(sessionId: string): { signal: AbortSignal; isCurrent(): boolean; dispose(): void };
  resetUserSendExclusions(sessionId: string): void;
  noteUserAction(
    sessionId: string,
    ownReconnectRecoverySignal?: AbortSignal,
    options?: { preserveModelUnavailable?: boolean },
  ): void;
  sessionGroup(sessionId: string): Promise<ProviderGroupSessionGroup>;
  rebalanceSuggestion(sessionId: string): Promise<ProviderGroupRebalanceSuggestion>;
  rebalanceDecision(sessionId: string, memberKey: string, remember: boolean, clientId?: string): Promise<boolean>;
  rebalancePreference(sessionId: string, enabled: boolean): Promise<boolean>;
}

export interface ProviderGroupBeforeSendOptions {
  clientId?: string;
  signal?: AbortSignal;
  scheduled?: boolean;
  progress?(state: { attempt: number; maxAttempts: number; providerRestarting?: true } | 'switching'): void;
}

export interface ProviderGroupTurnErrorHooks {
  notHandled?(token: number): boolean;
  accountsExhausted?(token: number): boolean;
  beforeFallback?(): void;
  fallback?(token: number, options?: UsageLimitRecoveryOptions): void;
  resumed?(): void;
  reconnecting?(attempt: number, maxAttempts: number, options?: { providerRestarting?: true }): void;
  switching?(): void;
  continuing?(): void;
}

export const PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS = 3_000;

export const PROVIDER_GROUP_REBALANCE_ACCEPT_TTL_MS = 2 * 60_000;

export const PROVIDER_GROUP_REBALANCE_BACKOFF_MS = 30 * 60_000;

export const PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS = 5;

export const PROVIDER_GROUP_RESTART_RECONNECT_MAX_ATTEMPTS = 6;

export const PROVIDER_GROUP_PROBE_TIMEOUT_MS = 10_000;

export const PROVIDER_GROUP_RECENT_DROP_MS = 2 * 60_000;

export const PROVIDER_GROUP_PRE_SEND_FAILED_TTL_MS = 2 * 60_000;

const MODEL_UNAVAILABLE_SESSION_LIMIT = 256;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : '';
}

type SourcePick =
  | { kind: 'none' }
  | { kind: 'unavailable'; usageLimit?: ProviderGroupUsageLimit; cooling?: ProviderGroupCoolingInfo; full?: true }
  | { kind: 'member'; member: ProviderGroupMember; label: string; labelOf(memberKey: string): string | undefined };

interface RebalanceTarget {
  memberKey: string;
  label: string;
  quota: ProviderGroupMemberQuota;
}

function hasWarmPromptCache(row: ProviderGroupSessionRow, now: number): boolean {
  const endedAt = row.lastTurnEndedAt;
  if (endedAt == null || !Number.isFinite(endedAt) || endedAt <= 0) return false;
  const idleMs = now - endedAt;
  return idleMs >= 0 && idleMs < promptCacheTtlMsForProvider({ id: row.providerId, model: row.model });
}

function rebalanceLabel(config: ProviderGroupConfig, memberKey: string, label: string, account: string | undefined): string {
  const member = config.members.find((m) => m.key === memberKey);
  const shared = member ? config.members.filter((m) => m.kind === member.kind && m.agentDeviceId === member.agentDeviceId).length > 1 : false;
  return shared && account ? `${label} · ${account}` : label;
}

interface GroupSource {
  ownerDeviceId: string | null;
  readGroup(providerId: string, options?: { allowSnapshot?: boolean }): Promise<ProviderGroupConfig | null | undefined>;
  readSnapshotGroup?(providerId: string): Promise<ProviderGroupConfig | null>;
  pick(input: {
    sessionId: string;
    providerId: string;
    config: ProviderGroupConfig;
    agentKind: AgentKind;
    model: string;
    exclude: ReadonlySet<string>;
    quotaRebalance?: string;
    allowOffline?: boolean;
  }): Promise<SourcePick>;
  cool(providerId: string, memberKey: string, cause: ProviderGroupFailureCause, resetAt: number | null, model: string): void;
  isKnownDown(providerId: string, memberKey: string, model?: string, agentKind?: AgentKind): Promise<boolean>;
  shouldMoveAway(providerId: string, config: ProviderGroupConfig, memberKey: string, model: string, agentKind: AgentKind, reservePercent?: number): Promise<{ reason: string } | false | null>;
  rebalanceTarget(
    providerId: string,
    config: ProviderGroupConfig,
    memberKey: string,
    model: string,
    agentKind: AgentKind,
    exclude: ReadonlySet<string>,
  ): Promise<RebalanceTarget | null>;
  invalidate(member: ProviderGroupMember): void;
  memberKeyOf(groupProviderId: string, row: ProviderGroupSessionRow): Promise<string | null>;
  routeOf(member: ProviderGroupMember, localProviderId: string | null): ProviderGroupRoute;
}

function createSkippedTargets() {
  const waiting: ProviderGroupMember[] = [];
  const retrying = new Set<string>();
  return {
    exclusion(base: Set<string>): Set<string> {
      for (const key of retrying) base.delete(key);
      return base;
    },
    failed(member: ProviderGroupMember, unreachable: boolean): void {
      retrying.delete(member.key);
      if (unreachable && !waiting.some((m) => m.key === member.key)) waiting.push(member);
    },
    async awaitAny(
      awaitOne: (member: ProviderGroupMember) => Promise<boolean>,
      isCurrent: () => boolean,
    ): Promise<boolean> {
      for (let member = waiting.pop(); member && isCurrent(); member = waiting.pop()) {
        if (await awaitOne(member)) {
          retrying.add(member.key);
          return true;
        }
      }
      return false;
    },
  };
}

type ReturnOutcome = 'reachable' | 'back' | 'gone' | 'stopped';

interface SwitchRun {
  superseded: boolean;
  recoverySignal?: AbortSignal;
  onSuperseded?: () => void;
  isCurrent?(): boolean;
  onRelocationMutationStart?(): void;
}

export function createProviderGroupService(deps: ProviderGroupServiceDeps): ProviderGroupService {
  const { router } = deps;
  const runningSwitches = new Map<string, Set<SwitchRun>>();
  const reconnects = new Map<string, Map<string, { used: number; at: number }>>();
  const preSendFailed = new Map<string, { keys: string[]; at: number }>();
  const acceptedRebalance = new Map<string, Map<string, { memberKey: string; at: number }>>();
  const modelUnavailableBySession = new Map<string, {
    at: number;
    ownerDeviceId: string | null;
    providerId: string;
    model: string;
    memberKeys: Set<string>;
  }>();
  function pruneAcceptedRebalance(): void {
    for (const [sessionId, messages] of acceptedRebalance) {
      for (const [clientId, decision] of messages) {
        if (deps.now() - decision.at > PROVIDER_GROUP_REBALANCE_ACCEPT_TTL_MS) messages.delete(clientId);
      }
      if (!messages.size) acceptedRebalance.delete(sessionId);
    }
  }
  const rebalanceBackoff = new Map<string, number>();
  const accountSwitches = new Map<string, { at: number; accounts: Set<string> }>();
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T | undefined> {
    if (!signal) return promise;
    if (signal.aborted) return Promise.resolve(undefined);
    return new Promise<T | undefined>((resolve, reject) => {
      const onAbort = () => resolve(undefined);
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }

  function nextReconnectAttempt(
    sessionId: string,
    memberKey: string,
    maxAttempts = PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS,
  ): number | null {
    const now = deps.now();
    const perMember = reconnects.get(sessionId) ?? new Map<string, { used: number; at: number }>();
    const previous = perMember.get(memberKey);
    const used = previous && now - previous.at <= PROVIDER_GROUP_TURN_WINDOW_MS ? previous.used : 0;
    if (used >= maxAttempts) return null;
    perMember.set(memberKey, { used: used + 1, at: now });
    reconnects.set(sessionId, perMember);
    return used + 1;
  }

  function sleepWithRecoveryWake(
    ms: number,
    agentDeviceId: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    if (!deps.onPeerRecovered) {
      return untilAborted(sleep(ms), signal).then(() => undefined);
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let offRecovered: (() => void) | undefined;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        offRecovered?.();
        offRecovered = undefined;
        resolve();
      };
      signal?.addEventListener('abort', done, { once: true });
      offRecovered = deps.onPeerRecovered?.(agentDeviceId, done);
      if (deps.sleep) {
        void deps.sleep(ms).then(done, done);
      } else {
        timer = setTimeout(done, ms);
      }
    });
  }

  async function awaitReturn(
    sessionId: string,
    route: ProviderGroupRoute,
    memberKey: string,
    isCurrent: () => boolean,
    onAttempt?: (attempt: number, maxAttempts: number) => void,
    options?: {
      knownOffline?: boolean;
      probe?: () => Promise<'ok' | 'offline' | 'unavailable'>;
      connectionLost?: boolean;
      retryUnavailable?: boolean;
      signal?: AbortSignal;
      knownDown?: () => Promise<boolean>;
      agentKind?: string;
      model?: string;
      wakeDeviceId?: string;
      maxAttempts?: number;
    },
  ): Promise<ReturnOutcome> {
    const { agentDeviceId, providerId } = route;
    const canProbeDefaultSource = Boolean(options?.agentKind && options?.model);
    if (!agentDeviceId || (!providerId && options?.agentKind !== 'acp' && !options?.probe && !canProbeDefaultSource)) return 'gone';
    const maxAttempts = options?.maxAttempts ?? PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS;
    const signal = options?.signal;
    const wakeKey = options?.wakeDeviceId ?? agentDeviceId;
    const current = () => isCurrent() && signal?.aborted !== true;
    const probeOptions = options?.agentKind || options?.model
      ? {
          ...(options?.agentKind ? { agentKind: options.agentKind } : {}),
          ...(options?.model ? { model: options.model } : {}),
        }
      : undefined;
    const probe = async () =>
      (await untilAborted(
        withTimeout(
          options?.probe
            ? options.probe()
            : probeOptions
              ? deps.directory.probe(agentDeviceId, providerId ?? '', probeOptions)
              : deps.directory.probe(agentDeviceId, providerId ?? ''),
          PROVIDER_GROUP_PROBE_TIMEOUT_MS,
        ),
        signal,
      )) ?? 'offline';
    if (!options?.knownOffline) {
      const first = await probe();
      if (!current()) return 'stopped';
      if (first === 'unavailable' && !options?.retryUnavailable) {
        deps.log.info('provider group: the computer is unavailable; not waiting', { sessionId, member: memberKey });
        return 'gone';
      }
      if (first === 'ok') {
        if (!options?.connectionLost) return 'reachable';
        const attempt = nextReconnectAttempt(sessionId, memberKey, maxAttempts);
        if (attempt === null) return 'gone';
        onAttempt?.(attempt, maxAttempts);
        deps.log.info('provider group: the connection is already back', { sessionId, member: memberKey, attempt });
        return 'back';
      }
    }
    if (options?.knownDown) {
      const down = await untilAborted(options.knownDown(), signal);
      if (!current()) return 'stopped';
      if (down) {
        deps.log.info('provider group: the computer is already known to be down; not waiting', { sessionId, member: memberKey });
        return 'gone';
      }
    }
    for (;;) {
      if (!current()) return 'stopped';
      const attempt = nextReconnectAttempt(sessionId, memberKey, maxAttempts);
      if (attempt === null) {
        deps.log.info('provider group: the computer did not come back; switching', { sessionId, member: memberKey });
        return 'gone';
      }
      onAttempt?.(attempt, maxAttempts);
      await sleepWithRecoveryWake(interruptedTurnResumeDelayMs(attempt), wakeKey, signal);
      if (!current()) return 'stopped';
      const state = await probe();
      if (!current()) return 'stopped';
      if (state === 'ok') {
        deps.log.info('provider group: the computer came back', { sessionId, member: memberKey, attempt });
        return 'back';
      }
      if (state === 'unavailable' && !options?.retryUnavailable) {
        deps.log.info('provider group: the computer became unavailable; switching', { sessionId, member: memberKey, attempt });
        return 'gone';
      }
    }
  }

  async function awaitSkippedTarget(
    sessionId: string,
    source: GroupSource,
    member: ProviderGroupMember,
    localProviderId: string | null,
    isCurrent: () => boolean,
    onAttempt: () => void,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const route = source.routeOf(member, localProviderId);
    const outcome = await awaitReturn(sessionId, route, member.key, isCurrent, onAttempt, {
      knownOffline: true,
      ...(signal ? { signal } : {}),
    });
    return outcome === 'back';
  }

  function isUnreachableTarget(decision: ProviderGroupFailureDecision): boolean {
    return decision.action === 'switch' && decision.connection === 'lost';
  }

  async function knownDown(
    source: GroupSource | null,
    providerId: string,
    memberKey: string,
    route: ProviderGroupRoute,
    model?: string,
    agentKind?: AgentKind,
  ): Promise<boolean> {
    if (source && (await withTimeout(source.isKnownDown(providerId, memberKey, model, agentKind), PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS))) {
      return true;
    }
    if (!route.agentDeviceId || !deps.directory.offlineForMs) return false;
    const offlineFor = await withTimeout(deps.directory.offlineForMs(route.agentDeviceId), PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS);
    return typeof offlineFor === 'number' && offlineFor >= PROVIDER_GROUP_RECENT_DROP_MS;
  }

  function mayReopenElsewhere(sessionId: string): boolean {
    return deps.hasLiveSession?.(sessionId) === false;
  }

  function resetRound(sessionId: string): void {
    router.resetTurn(sessionId);
    reconnects.delete(sessionId);
    accountSwitches.delete(sessionId);
  }

  function modelUnavailableRecord(sessionId: string, source: GroupSource, providerId: string, model: string) {
    const record = modelUnavailableBySession.get(sessionId);
    if (!record) return null;
    if (deps.now() - record.at > PROVIDER_GROUP_TURN_WINDOW_MS
      || record.ownerDeviceId !== source.ownerDeviceId || record.providerId !== providerId || record.model !== model) {
      modelUnavailableBySession.delete(sessionId);
      return null;
    }
    return record;
  }

  function rememberModelUnavailable(sessionId: string, source: GroupSource, providerId: string, model: string, memberKey: string): void {
    const now = deps.now();
    for (const [storedSessionId, record] of modelUnavailableBySession) {
      if (now - record.at > PROVIDER_GROUP_TURN_WINDOW_MS) modelUnavailableBySession.delete(storedSessionId);
    }
    const record = modelUnavailableRecord(sessionId, source, providerId, model) ?? {
      at: now,
      ownerDeviceId: source.ownerDeviceId,
      providerId,
      model,
      memberKeys: new Set<string>(),
    };
    record.at = now;
    record.memberKeys.add(memberKey);
    modelUnavailableBySession.delete(sessionId);
    while (modelUnavailableBySession.size >= MODEL_UNAVAILABLE_SESSION_LIMIT) {
      const oldest = modelUnavailableBySession.keys().next().value;
      if (oldest === undefined) break;
      modelUnavailableBySession.delete(oldest);
    }
    modelUnavailableBySession.set(sessionId, record);
  }

  function addModelUnavailableExclusions(
    sessionId: string,
    source: GroupSource,
    providerId: string,
    model: string,
    exclude: Set<string>,
  ): void {
    const record = modelUnavailableRecord(sessionId, source, providerId, model);
    if (!record) return;
    for (const memberKey of record.memberKeys) exclude.add(memberKey);
  }

  async function readAccountSwitch(sessionId: string, orphanOnly = false): Promise<string | null> {
    if (!deps.readAccountSwitch) return null;
    const probe = orphanOnly ? deps.readAccountSwitch(sessionId, true) : deps.readAccountSwitch(sessionId);
    const token = await withTimeout(probe.catch(() => null), PROVIDER_GROUP_ADOPT_TIMEOUT_MS);
    if (!token) return null;
    const now = deps.now();
    for (const [id, round] of accountSwitches) {
      if (now - round.at > PROVIDER_GROUP_TURN_WINDOW_MS) accountSwitches.delete(id);
    }
    return accountSwitches.get(sessionId)?.accounts.has(token) ? null : token;
  }

  function noteAccountSwitch(sessionId: string, token: string): void {
    const round = accountSwitches.get(sessionId) ?? { at: deps.now(), accounts: new Set<string>() };
    round.accounts.add(token);
    round.at = deps.now();
    accountSwitches.set(sessionId, round);
  }

  function trackRun(sessionId: string): { run: SwitchRun; done(): void } {
    const run = { superseded: false };
    const runs = runningSwitches.get(sessionId) ?? new Set();
    runs.add(run);
    runningSwitches.set(sessionId, runs);
    return {
      run,
      done() {
        runs.delete(run);
        if (runs.size === 0 && runningSwitches.get(sessionId) === runs) runningSwitches.delete(sessionId);
      },
    };
  }

  function coolUntil(cause: ProviderGroupFailureCause, resetAt: number | null): number {
    const now = deps.now();
    return cause === 'usage-limit'
      ? (resetAt !== null && resetAt > now ? resetAt : now + PROVIDER_GROUP_DEFAULT_COOLDOWN_MS)
      : now + PROVIDER_GROUP_FAILURE_COOLDOWN_MS;
  }

  function isAccountCause(cause: ProviderGroupFailureCause): cause is ProviderGroupRemoteCoolCause {
    return cause === 'usage-limit' || cause === 'auth' || cause === 'overload';
  }

  function decide(
    sessionId: string,
    signals: InterruptedTurnErrorSignals,
    phase: ProviderGroupFailurePhase,
    member?: string,
  ): ProviderGroupFailureDecision {
    const decision = decideProviderGroupFailure(signals, phase);
    deps.log.info('provider group: failure decision', {
      sessionId,
      phase,
      ...(member ? { member } : {}),
      ...describeProviderGroupFailure(signals, decision),
    });
    return decision;
  }

  const localSource: GroupSource = {
    ownerDeviceId: null,
    async readGroup(providerId) {
      let config = deps.readGroup(providerId);
      if (config?.localAccountIds?.length && deps.prepareLocalAccountPool) {
        await deps.prepareLocalAccountPool(providerId);
        config = deps.readGroup(providerId);
      }
      return config?.localAccountIds?.length ? null : config;
    },
    async pick({ sessionId, providerId, agentKind, model, exclude, quotaRebalance }) {
      const reservePercent = await readModelGroupReserveForDispatch(sessionId, providerId, model);
      const pick = await router.pick({
        providerId,
        agentKind,
        model,
        localTask: true,
        exclude,
        reserveFor: sessionId,
        ...(reservePercent ? { reservePercent } : {}),
        ...(quotaRebalance ? { quotaRebalance } : {}),
        ...(exclude.size > 0 ? { fresh: true } : {}),
      });
      if (pick.kind !== 'member') return pick;
      return {
        kind: 'member',
        member: pick.member,
        label: pick.label,
        labelOf: (key) => {
          const found = pick.resolved.find((r) => r.member.key === key);
          return found && !found.pending ? found.label : undefined;
        },
      };
    },
    cool(providerId, memberKey, cause, resetAt, model) {
      if (!isAccountCause(cause)) return;
      router.markCooling(providerId, memberKey, coolUntil(cause, resetAt),
        cause === 'usage-limit' || cause === 'overload' ? model : undefined, cause);
    },
    async isKnownDown(providerId, memberKey, model) {
      return router.coolingUntil(providerId, memberKey, model) !== null;
    },
    async shouldMoveAway(providerId, config, memberKey, model, agentKind, reservePercent = 0) {
      const resolved = await withTimeout(deps.directory.resolveMembers(providerId, config), PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS);
      const state = resolved?.find((r) => r.member.key === memberKey);
      if (!state) return null;
      const usage = state.providerContinuity?.stale ? null : providerGroupMemberUsageState(state, model, deps.now(), agentKind);
      if (reservePercent > 0 && (usage?.limited || (usage?.minWindowLeft != null && usage.minWindowLeft <= reservePercent))) {
        return { reason: 'below-reserve' };
      }
      const cooling = router.coolingUntil(providerId, memberKey, model, state) !== null || usage?.limited === true;
      if (state.state === 'ok' && !cooling) return false;
      return { reason: cooling ? 'cooling' : state.state };
    },
    async rebalanceTarget(providerId, config, memberKey, model, agentKind, exclude) {
      const resolved = await withTimeout(deps.directory.resolveMembers(providerId, config), PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS);
      const current = resolved?.find((r) => r.member.key === memberKey);
      if (!resolved || current?.state !== 'ok' || current.member.kind === 'share' || current.providerContinuity?.stale
        || router.coolingUntil(providerId, memberKey, model) !== null) return null;
      const now = deps.now();
      const state = providerGroupMemberUsageState(current, model, now, agentKind);
      if (state.limited || !state.quota) return null;
      const candidates = router.rebalanceCandidates({ providerId, agentKind, model, localTask: true, exclude }, resolved);
      const key = providerGroupRebalanceTarget(state.quota, candidates, now);
      const target = key ? candidates.find((c) => c.key === key) : undefined;
      return target ? { memberKey: target.key, label: target.label, quota: target.quota } : null;
    },
    invalidate(member) {
      deps.directory.invalidate(member.agentDeviceId ?? '', { providerIds: [member.providerId] });
    },
    memberKeyOf: (groupProviderId, row) => localGroupMemberKey(deps, groupProviderId, row),
    routeOf(member, localProviderId) {
      return member.kind === 'local'
        ? { agentDeviceId: null, providerId: member.key === 'local' ? localProviderId : member.providerId }
        : { agentDeviceId: member.agentDeviceId, providerId: member.providerId };
    },
  };

  const remoteSources = new Map<string, GroupSource>();

  const remoteProviderId = (row: ProviderGroupSessionRow) => remoteGroupProviderId(deps, row);

  function remoteSource(ownerDeviceId: string): GroupSource {
    const existing = remoteSources.get(ownerDeviceId);
    if (existing) return existing;
    const remote = deps.remote!;
    const self = () => deps.localDeviceId?.() ?? null;
    const source: GroupSource = {
      ownerDeviceId,
      readGroup: (providerId, options) => options === undefined
        ? remote.readGroup(ownerDeviceId, providerId)
        : remote.readGroup(ownerDeviceId, providerId, options),
      readSnapshotGroup: (providerId) => remote.readSnapshotGroup?.(ownerDeviceId, providerId) ?? Promise.resolve(null),
      async pick({ sessionId, providerId, config, agentKind, model, exclude, quotaRebalance, allowOffline }) {
        const reservePercent = await readModelGroupReserveForDispatch(sessionId, providerId, model, ownerDeviceId);
        const pick = await remote.pick(ownerDeviceId, {
          sessionId,
          providerId,
          agentKind: agentKind as 'claude-code' | 'codex' | 'pi',
          model,
          exclude: [...exclude],
          ...(quotaRebalance ? { quotaRebalance } : {}),
          ...(reservePercent ? { reservePercent } : {}),
          allowOffline: !reservePercent && allowOffline === true,
        });
        if (pick.kind !== 'member') return pick;
        const labelOf = (key: string) => {
          const found = config.members.find((m) => m.key === key);
          return found ? deps.directory.memberLabel(found) || undefined : undefined;
        };
        const member = config.members.find((m) => m.key === pick.member.key)
          ?? { ...pick.member, limit: 1, weight: 1, paused: false };
        return { kind: 'member', member, label: pick.label, labelOf };
      },
      cool(providerId, memberKey, cause, resetAt, model) {
        if (!isAccountCause(cause)) return;
        void remote.cool(ownerDeviceId, {
          providerId,
          memberKey,
          cause,
          resetAt,
          ...(cause === 'usage-limit' || cause === 'overload' ? { model } : {}),
        }).catch((error) => {
          deps.log.warn('provider group: reporting a computer to cool down failed', { error: errorText(error) });
        });
      },
      async isKnownDown(providerId, memberKey, model, agentKind) {
        const view = await remote.view(ownerDeviceId, providerId, model, agentKind);
        if (view.providerContinuity?.stale) return false;
        return view.members.find((m) => m.key === memberKey)?.state === 'cooling';
      },
      async shouldMoveAway(providerId, _config, memberKey, model, agentKind, reservePercent = 0) {
        const view = await withTimeout(
          reservePercent > 0
            ? remote.view(ownerDeviceId, providerId, model, agentKind, reservePercent)
            : remote.view(ownerDeviceId, providerId, model, agentKind),
          PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS,
        );
        if (view?.providerContinuity?.stale) return null;
        const member = view?.members.find((m) => m.key === memberKey);
        const state = member?.state;
        if (!state) return null;
        const quota = member?.quota;
        if (reservePercent > 0 && view?.model === model && (member?.belowReserve || (quota
          && (quota.resetAtMs === null || quota.resetAtMs > deps.now())
          && 100 - quota.usedPercent <= reservePercent))) return { reason: 'below-reserve' };
        if (view?.model !== model && state !== 'offline' && state !== 'unavailable' && state !== 'cooling') return null;
        return state === 'offline' || state === 'unavailable' || state === 'cooling' ? { reason: state } : false;
      },
      async rebalanceTarget(providerId, config, memberKey, model, agentKind, exclude) {
        const view = await withTimeout(remote.view(ownerDeviceId, providerId, model, agentKind), PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS);
        if (view?.providerContinuity?.stale) return null;
        const current = view?.members.find((m) => m.key === memberKey);
        if (!view || view.model !== model || !current?.quota || (current.state !== 'available' && current.state !== 'full')) return null;
        const candidates = view.members.flatMap((m) => m.key !== memberKey && !exclude.has(m.key) && m.state === 'available'
          && m.quota && !m.fiveHourTight && !m.unreachableHere
          ? [{ key: m.key, label: rebalanceLabel(config, m.key, m.label, m.providerName), quota: m.quota }]
          : []);
        const key = providerGroupRebalanceTarget(current.quota, candidates, deps.now());
        const target = key ? candidates.find((c) => c.key === key) : undefined;
        return target ? { memberKey: target.key, label: target.label, quota: target.quota } : null;
      },
      invalidate() {
        remote.invalidate(ownerDeviceId);
      },
      memberKeyOf: (groupProviderId, row) => remoteGroupMemberKey(deps, ownerDeviceId, groupProviderId, row),
      routeOf(member) {
        if (member.kind === 'local') return { agentDeviceId: ownerDeviceId, providerId: member.providerId };
        if (member.kind === 'device' && member.agentDeviceId === self()) {
          return { agentDeviceId: null, providerId: member.providerId };
        }
        return { agentDeviceId: member.agentDeviceId, providerId: member.providerId };
      },
    };
    remoteSources.set(ownerDeviceId, source);
    return source;
  }

  function sourceFor(groupDeviceId: string | null | undefined): GroupSource | null {
    if (!groupDeviceId) return localSource;
    return deps.remote ? remoteSource(groupDeviceId) : null;
  }

  function bindingFor(source: GroupSource, providerId: string, memberKey: string) {
    return { providerId, memberKey, ...(source.ownerDeviceId ? { groupDeviceId: source.ownerDeviceId } : {}) };
  }

  function groupOf(source: GroupSource, providerId: string): ProviderGroupRef {
    return { providerId, groupDeviceId: source.ownerDeviceId };
  }

  function pendingMember(
    memberKey: string,
    providerId: string,
    agentDeviceId: string | null,
  ): ProviderGroupMember {
    const kind: ProviderGroupMember['kind'] = memberKey === 'local' || memberKey.startsWith('local:')
      ? 'local'
      : memberKey.startsWith('share:') ? 'share' : 'device';
    return {
      key: memberKey,
      kind,
      agentDeviceId: kind === 'local' ? null : agentDeviceId,
      providerId,
      limit: 1,
      weight: 1,
      paused: false,
    };
  }

  async function locatedMemberKey(
    source: GroupSource,
    groupProviderId: string,
    row: ProviderGroupSessionRow,
  ): Promise<string | null> {
    return row.remoteHostId ? null : source.memberKeyOf(groupProviderId, row);
  }

  async function actualMemberKey(
    source: GroupSource,
    groupProviderId: string,
    config: ProviderGroupConfig,
    row: ProviderGroupSessionRow,
  ): Promise<string | null> {
    const key = await locatedMemberKey(source, groupProviderId, row);
    return key !== null && config.members.some((m) => m.key === key) ? key : null;
  }

  async function verifyBinding(
    sessionId: string,
    source: GroupSource,
    binding: ProviderGroupBinding,
    config: ProviderGroupConfig | null,
    row: ProviderGroupSessionRow,
  ): Promise<ProviderGroupMember | null> {
    if (!config) {
      await releaseDeletedGroup(sessionId, groupOf(source, binding.providerId));
      return null;
    }
    if (row.agentDeviceId && row.agentDeviceId === source.ownerDeviceId && !row.providerId) {
      const providerId = await remoteProviderId(row);
      if (!providerId) return null;
      row = { ...row, providerId };
    }
    const located = await locatedMemberKey(source, binding.providerId, row);
    const member = located !== null ? config.members.find((m) => m.key === located) ?? null : null;
    const isLocalSelfUse = source.ownerDeviceId === null && located === 'local';
    if (!member || (member.key !== binding.memberKey && member.paused && !isLocalSelfUse)) {
      await deps.writeBinding(sessionId, null);
      if (!member && located === binding.memberKey) await deps.markReleased(sessionId, groupOf(source, binding.providerId));
      return null;
    }
    if (member.key !== binding.memberKey) await deps.writeBinding(sessionId, bindingFor(source, binding.providerId, member.key));
    return member;
  }

  function switchExclusion(
    current: ProviderGroupMember,
    tried: ReadonlySet<string>,
    keepCurrent = false,
  ): Set<string> {
    const exclude = new Set(tried);
    if (!keepCurrent) exclude.add(current.key);
    return exclude;
  }

  function backoffKey(source: GroupSource, groupProviderId: string, memberKey: string): string {
    return `${source.ownerDeviceId ?? ''}\u0000${groupProviderId}\u0000${memberKey}`;
  }

  function rebalanceExclusion(source: GroupSource, groupProviderId: string, config: ProviderGroupConfig, current: ProviderGroupMember): Set<string> {
    const exclude = switchExclusion(current, new Set());
    const now = deps.now();
    for (const member of config.members) {
      const key = backoffKey(source, groupProviderId, member.key);
      const until = rebalanceBackoff.get(key);
      if (until === undefined) continue;
      if (until > now) exclude.add(member.key);
      else rebalanceBackoff.delete(key);
    }
    return exclude;
  }

  async function rebalanceContext(sessionId: string) {
    if (deps.readRebalanceDisabled?.(sessionId) || !deps.readBinding(sessionId) || deps.isTurnRunning(sessionId)) return null;
    const bound = await withTimeout(loadBound(sessionId), PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS);
    if (!bound?.config || !(await deps.isFailoverEligible(sessionId, { kind: 'rebalance' }))) return null;
    const { binding, source, config } = bound;
    const row = await deps.readSessionRow(sessionId);
    if (!row?.model || row.remoteHostId) return null;
    const located = await locatedMemberKey(source, binding.providerId, row);
    const current = located === binding.memberKey ? config.members.find((m) => m.key === located) : undefined;
    if (!current || (current.paused && !(source.ownerDeviceId === null && current.kind === 'local'))) return null;
    return { binding, source, config, row: { ...row, model: row.model }, current };
  }

  async function rebalanceBeforeSend(
    sessionId: string,
    source: GroupSource,
    groupProviderId: string,
    config: ProviderGroupConfig,
    current: ProviderGroupMember,
    row: ProviderGroupSessionRow & { model: string },
    target: string,
    options: ProviderGroupBeforeSendOptions | undefined,
  ): Promise<boolean> {
    const { run, done } = trackRun(sessionId);
    const isCurrent = () => !run.superseded && options?.signal?.aborted !== true && !deps.readRebalanceDisabled?.(sessionId);
    const backoff = () => rebalanceBackoff.set(backoffKey(source, groupProviderId, target), deps.now() + PROVIDER_GROUP_REBALANCE_BACKOFF_MS);
    try {
      options?.progress?.('switching');
      const pick = await source.pick({
        sessionId,
        providerId: groupProviderId,
        config,
        agentKind: row.agentKind,
        model: row.model,
        exclude: new Set(config.members.map((m) => m.key).filter((key) => key !== target)),
        quotaRebalance: current.key,
        allowOffline: false,
      });
      if (!isCurrent()) return false;
      if (pick.kind !== 'member' || pick.member.key !== target) {
        backoff();
        deps.log.info('provider group: the account chosen for balancing is not available now; sending on the current one', { sessionId, to: target });
        return false;
      }
      const localProviderId = current.key === 'local' && !source.ownerDeviceId ? row.providerId : groupProviderId;
      const route = source.routeOf(pick.member, localProviderId);
      await deps.writeBinding(sessionId, bindingFor(source, groupProviderId, target));
      try {
        await deps.switchAgentLocation(sessionId, {
          agentKind: row.agentKind,
          model: row.model,
          providerId: route.providerId,
          agentDeviceId: route.agentDeviceId,
        }, { beforeSend: true, isCurrent, reason: 'quota-rebalance' });
        deps.log.info('provider group: moved a task to the account whose quota should be used first', {
          sessionId,
          from: current.key,
          to: target,
        });
        return true;
      } catch (error) {
        await restoreBindingAfterFailedSwitch(sessionId, source, groupProviderId, config);
        if (isCurrent()) backoff();
        deps.log.warn('provider group: moving a task to balance quota failed; sending on the current computer', {
          sessionId,
          error: errorText(error),
        });
        return false;
      }
    } finally {
      done();
    }
  }

  async function restoreBindingAfterFailedSwitch(
    sessionId: string,
    source: GroupSource,
    groupProviderId: string,
    config: ProviderGroupConfig,
  ): Promise<void> {
    const row = await deps.readSessionRow(sessionId);
    const key = row ? await actualMemberKey(source, groupProviderId, config, row) : null;
    await deps.writeBinding(sessionId, key ? bindingFor(source, groupProviderId, key) : null);
  }

  async function loadBound(sessionId: string): Promise<{
    binding: ProviderGroupBinding;
    source: GroupSource;
    config: ProviderGroupConfig | null;
  } | null> {
    const binding = deps.readBinding(sessionId);
    if (!binding) return null;
    const source = sourceFor(binding.groupDeviceId);
    if (!source) return null;
    const config = await source.readGroup(binding.providerId).catch(() => undefined);
    if (config === undefined) return null;
    return { binding, source, config };
  }

  async function releaseDeletedGroup(sessionId: string, group: ProviderGroupRef): Promise<void> {
    await deps.writeBinding(sessionId, null);
    await deps.markReleased(sessionId, group);
    deps.log.info('provider group: group no longer exists; released the task', { sessionId });
  }

  async function adopt(sessionId: string, source: GroupSource, groupProviderId: string, memberKey: string): Promise<boolean> {
    if (deps.isReleased(sessionId, groupOf(source, groupProviderId))) return false;
    await deps.writeBinding(sessionId, bindingFor(source, groupProviderId, memberKey));
    deps.log.info('provider group: took in a task already running in the group', {
      sessionId,
      groupProviderId,
      member: memberKey,
      remote: source.ownerDeviceId !== null,
    });
    return true;
  }

  async function adoptRunningTask(sessionId: string, row: ProviderGroupSessionRow, isCurrent: () => boolean): Promise<boolean> {
    if (row.remoteHostId) return false;
    if (!row.agentDeviceId) {
      const groupProviderId = row.providerId
        ?? (row.model ? await deps.resolveImplicitProvider(row.agentKind, row.model) : null);
      const config = groupProviderId ? await localSource.readGroup(groupProviderId) : null;
      if (!groupProviderId || !config?.members.some((m) => m.kind === 'local')) return false;
      return isCurrent() && adopt(sessionId, localSource, groupProviderId, providerGroupMemberKey(null, groupProviderId));
    }
    if (!deps.remote || isProviderShareAgentDeviceId(row.agentDeviceId)) return false;
    const source = remoteSource(row.agentDeviceId);
    const groupProviderId = await remoteProviderId(row);
    if (!groupProviderId || !isCurrent()) return false;
    if (deps.isReleased(sessionId, groupOf(source, groupProviderId))) return false;
    const config = await source.readGroup(groupProviderId).catch(() => undefined);
    if (!config) return false;
    const key = await actualMemberKey(source, groupProviderId, config, { ...row, providerId: groupProviderId });
    return key !== null && isCurrent() && adopt(sessionId, source, groupProviderId, key);
  }

  async function adoptOnFailure(sessionId: string, token: number, lease: object | null, reason: InterruptedTurnErrorSignals['reason']): Promise<boolean> {
    const row = await deps.readSessionRow(sessionId);
    if (!row?.model || row.remoteHostId || isProviderShareAgentDeviceId(row.agentDeviceId)) return false;
    if (!(await deps.isFailoverEligible(sessionId, { kind: 'failure', token, lease, reason }))) return false;
    let active = true;
    try {
      return (await withTimeout(adoptRunningTask(sessionId, row,
        () => active && !!lease && deps.isLeaseCurrent(sessionId, lease)), PROVIDER_GROUP_ADOPT_TIMEOUT_MS)) === true;
    } finally {
      active = false;
    }
  }

  async function withSwitchRun(
    sessionId: string,
    signals: InterruptedTurnErrorSignals,
    token: number,
    lease: object,
    run: SwitchRun,
    hooks: ProviderGroupTurnErrorHooks | undefined,
    body: (
      isCurrent: () => boolean,
      handBack: (accountsExhausted?: boolean, groupResetAtMs?: number) => void,
      setAccountSwitchChecked: (checked: boolean) => void,
    ) => Promise<void>,
  ): Promise<void> {
    const isCurrent = () => !run.superseded && deps.isLeaseCurrent(sessionId, lease) && (run.isCurrent?.() ?? true);
    if (!isCurrent()) return;
    let accountSwitchChecked = false;
    const handBack = (accountsExhausted = false, groupResetAtMs?: number) => {
      if (!isCurrent()) return;
      const fallbackToken = deps.leaseRecovery(sessionId, token) ? token : deps.rearmContinue(sessionId, lease, null);
      if (accountsExhausted && fallbackToken !== null && hooks?.accountsExhausted?.(fallbackToken)) return;
      hooks?.beforeFallback?.();
      if (fallbackToken !== null) {
        const recovery: UsageLimitRecoveryOptions | undefined =
          accountSwitchChecked || groupResetAtMs !== undefined
            ? {
                ...(accountSwitchChecked ? { accountSwitchChecked: true as const } : {}),
                ...(groupResetAtMs !== undefined ? { groupResetAtMs } : {}),
              }
            : undefined;
        if (hooks?.fallback) hooks.fallback(fallbackToken, recovery);
        else if (recovery) deps.fallback(sessionId, signals, fallbackToken, recovery);
        else deps.fallback(sessionId, signals, fallbackToken);
      }
    };
    try {
      await body(isCurrent, handBack, checked => { accountSwitchChecked = checked; });
    } catch (error) {
      deps.log.warn('provider group: automatic switch failed', { sessionId, error: errorText(error) });
      handBack();
    }
  }

  async function failover(
    sessionId: string,
    signals: InterruptedTurnErrorSignals,
    token: number,
    hooks: ProviderGroupTurnErrorHooks | undefined,
  ): Promise<boolean | number> {
    const decision = decide(sessionId, signals, 'run');
    if (isPluginGroupProviderId(deps.readBinding(sessionId)?.providerId) && signals.reason !== 'remote_agent_restarted') return false;
    if (decision.action !== 'switch') return false;
    const lease = deps.leaseRecovery(sessionId, token);
    const directRecovery = deps.directGuestSession?.(sessionId)?.captureRecovery?.();
    const { run, done } = trackRun(sessionId);
    try {
      if (signals.reason === 'remote_agent_restarted') {
        const restartEligible = await deps.isFailoverEligible(sessionId, { kind: 'restart' });
        const row: ProviderGroupRemoteSessionRow | null = await (
          deps.readRemoteSessionRow?.(sessionId) ?? deps.readSessionRow(sessionId)
        );
        if (!row?.agentDeviceId || (!row.providerId && row.agentKind !== 'acp' && !row.model) || row.remoteHostId) return false;
        if (!restartEligible) {
          if (row.agentKind === 'acp') return false;
          const builtInRow: ProviderGroupSessionRow = { ...row, agentKind: row.agentKind };
          const bound = await withTimeout(loadBound(sessionId), PROVIDER_GROUP_ADOPT_TIMEOUT_MS);
          if (!bound?.config?.autoSwitch
            || !(await verifyBinding(sessionId, bound.source, bound.binding, bound.config, builtInRow))
            || !(await deps.isFailoverEligible(sessionId, { kind: 'restart', verifiedGroup: true }))) return false;
        }
        if (!lease) return true;
        let restartResult: boolean | number = true;
        await withSwitchRun(sessionId, signals, token, lease, run, hooks, async (isCurrent) => {
          const direct = deps.directGuestSession?.(sessionId);
          const restartCandidateCurrent = () => deps.leaseRecovery(sessionId, token) === lease
            && (!direct || deps.directGuestSession?.(sessionId) === direct);
          const restartIsCurrent = () => isCurrent() && restartCandidateCurrent();
          const wakeDeviceId = direct?.target ?? row.agentDeviceId!;
          const noticedRestart = deps.isPeerRestarting?.(wakeDeviceId) === true;
          const maxAttempts = noticedRestart
            ? PROVIDER_GROUP_RESTART_RECONNECT_MAX_ATTEMPTS
            : PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS;
          const outcome = await awaitReturn(sessionId, row, row.agentDeviceId!, restartIsCurrent, (attempt, total) => {
            hooks?.reconnecting?.(attempt, total, { providerRestarting: true });
          }, {
            connectionLost: true,
            retryUnavailable: true,
            agentKind: row.agentKind,
            ...(!row.providerId && row.agentKind !== 'acp' && row.model ? { model: row.model } : {}),
            ...(direct?.target ? { wakeDeviceId: direct.target } : {}),
            maxAttempts,
            ...(direct?.probeReconnect ? { probe: () => direct.probeReconnect!(restartIsCurrent) } : {}),
          }).catch((error: unknown) => {
            if (!restartIsCurrent()) return 'stopped' as const;
            throw error;
          });
          if (outcome === 'stopped') return;
          if (outcome === 'back') {
            await continueOnSameComputer(sessionId, '', lease, restartIsCurrent, hooks);
          } else {
            if (!restartIsCurrent() || (row.agentKind === 'acp' && isPluginGroupProviderId(deps.readBinding(sessionId)?.providerId))) return;
            let mutationStarted = false;
            run.isCurrent = () => mutationStarted || restartCandidateCurrent();
            run.onRelocationMutationStart = () => {
              if (!isCurrent()) throw new Error(PROVIDER_GROUP_SUPERSEDED_ERROR);
              mutationStarted = true;
            };
            hooks?.switching?.();
            const handled = await failoverRun(sessionId, signals, token, hooks,
              { ...decision, connection: null }, lease, run, directRecovery);
            if (handled !== true && isCurrent()) {
              restartResult = handled;
            }
          }
        });
        return restartResult;
      }
      return await failoverRun(sessionId, signals, token, hooks, decision, lease, run, directRecovery);
    } finally {
      directRecovery?.dispose?.();
      done();
    }
  }

  async function failoverRun(
    sessionId: string,
    signals: InterruptedTurnErrorSignals,
    token: number,
    hooks: ProviderGroupTurnErrorHooks | undefined,
    decision: ProviderGroupFailureDecision & { action: 'switch' },
    lease: object | null,
    run: SwitchRun,
    directRecovery: DirectGuestRecovery | null | undefined,
  ): Promise<boolean | number> {
    const { cause } = decision;
    const existingBinding = deps.readBinding(sessionId);
    const localPoolTurn = deps.isLocalAccountPoolTurn?.(sessionId) === true;
    const localSubscriptionTurn = !localPoolTurn
      && deps.isLocalSubscriptionMultiAccountTurn?.(sessionId) === true;
    const localMultiAccountTurn = localPoolTurn || localSubscriptionTurn;
    const localConfig = localMultiAccountTurn && existingBinding && !existingBinding.groupDeviceId
      ? deps.readGroup(existingBinding.providerId) : null;
    const migratedAccountBinding = localMultiAccountTurn && existingBinding && !existingBinding.groupDeviceId
      && !localConfig && deps.isMigratedLocalAccountGroup?.(existingBinding.providerId) === true;
    const localAccountOnlyBinding = localMultiAccountTurn && (migratedAccountBinding || !!localConfig?.localAccountIds?.length);
    if (localAccountOnlyBinding || (!existingBinding && !(await adoptOnFailure(sessionId, token, lease, signals.reason)))) {
      const accountFailure = cause === 'usage-limit' || cause === 'auth' || cause === 'overload';
      const paired = accountFailure && !localMultiAccountTurn && deps.readAccountSwitch && await deps.readSessionRow(sessionId);
      const orphanCandidate = cause === 'usage-limit' && paired && !paired.remoteHostId && !paired.agentDeviceId
        && paired.providerId === 'openai' && paired.agentKind === 'codex' && !!paired.sdkSessionId;
      if (accountFailure && (localMultiAccountTurn || orphanCandidate
        || (paired && !paired.remoteHostId && paired.agentDeviceId && !isProviderShareAgentDeviceId(paired.agentDeviceId)))) {
        if (localConfig && !localConfig.autoSwitch) return false;
        if (!lease || !(await deps.isFailoverEligible(sessionId, { kind: 'failure', token, lease, reason: signals.reason })))
          return false;
        const orphanSwitch = orphanCandidate ? await readAccountSwitch(sessionId, true) : null;
        if (orphanCandidate && !orphanSwitch) return false;
        let declined = false;
        await withSwitchRun(sessionId, signals, token, lease, run, hooks, async (isCurrent, handBack, checked) => {
          if (migratedAccountBinding && existingBinding) {
            await releaseDeletedGroup(sessionId, groupOf(localSource, existingBinding.providerId));
            if (!isCurrent()) return;
          }
          const accountSwitch = orphanSwitch ?? await readAccountSwitch(sessionId);
          if (!isCurrent()) return;
          if (!accountSwitch) {
            if (cause === 'overload') {
              declined = true;
              return;
            }
            checked(true);
            handBack(cause === 'usage-limit');
            return;
          }
          noteAccountSwitch(sessionId, accountSwitch);
          await continueWithAnotherAccount(sessionId, lease, isCurrent, hooks, localPoolTurn);
        });
        return !declined;
      }
      return guestFailover(sessionId, signals, token, lease, run, cause, hooks, directRecovery);
    }
    const bound = await withTimeout(loadBound(sessionId), PROVIDER_GROUP_ADOPT_TIMEOUT_MS);
    if (!bound) {
      return decision.connection ? reconnectWithoutGroup(sessionId, signals, token, lease, run, decision, hooks) : false;
    }
    const { binding, source, config } = bound;
    if (!config) {
      await releaseDeletedGroup(sessionId, groupOf(source, binding.providerId));
      return false;
    }
    if (!config.autoSwitch) return false;
    if (!(await deps.isFailoverEligible(sessionId, { kind: 'failure', token, lease, reason: signals.reason }))) return false;
    const row = await deps.readSessionRow(sessionId);
    if (!row?.model || row.remoteHostId) return false;
    const current = await verifyBinding(sessionId, source, binding, config, row);
    if (!current) return false;
    if (!lease) return true;
    if (current.kind === 'share' && !current.paused && isAccountCause(cause)) {
      if (await guestFailover(sessionId, signals, token, lease, run, cause, hooks, directRecovery, row)) return true;
      if (run.superseded || !deps.isLeaseCurrent(sessionId, lease) || !(run.isCurrent?.() ?? true)) return true;
    }
    const boundRow = { ...row, model: row.model };
    let result: boolean | number = true;
    await withSwitchRun(sessionId, signals, token, lease, run, hooks, async (isCurrent, handBack, setAccountSwitchChecked) => {
      if (decision.connection) {
        let waited = false;
        const route = source.routeOf(current, row.providerId);
        const outcome = await awaitReturn(sessionId, route, current.key, isCurrent, (attempt) => {
          waited = true;
          hooks?.reconnecting?.(attempt, PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS);
        }, {
          connectionLost: decision.connection === 'lost',
          knownDown: () => knownDown(source, binding.providerId, current.key, route, row.model ?? undefined, row.agentKind),
        });
        if (outcome === 'stopped') return;
        if (outcome === 'back') {
          await continueOnSameComputer(sessionId, deps.directory.memberLabel(current), lease, isCurrent, hooks);
          return;
        }
        if (waited) hooks?.switching?.();
      }
      const outcome = await switchUntilSettled({
        sessionId, signals, decision, binding, source, config, row: boundRow, current, lease, isCurrent, handBack, hooks,
        setAccountSwitchChecked,
        onRelocationMutationStart: run.onRelocationMutationStart,
      });
      if (!outcome || !isCurrent()) return;
      if (signals.reason === 'remote_agent_restarted') {
        const fallbackToken = deps.leaseRecovery(sessionId, token) === lease
          ? token : deps.rearmContinue(sessionId, lease, null);
        if (fallbackToken !== null) result = fallbackToken;
      } else {
        handBack(outcome.kind === 'accounts-exhausted', outcome.groupResetAtMs);
      }
    });
    return result;
  }

  async function continueOnSameComputer(
    sessionId: string,
    computer: string,
    lease: object,
    isCurrent: () => boolean,
    hooks: ProviderGroupTurnErrorHooks | undefined,
  ): Promise<void> {
    if (!isCurrent()) return;
    const continueToken = deps.rearmContinue(sessionId, lease, deps.now());
    if (continueToken === null) return;
    hooks?.continuing?.();
    const outcome = await deps.continueSession(sessionId, continueToken, {
      reason: USAGE_LIMIT_RESET_AUTO_RESUME_REASON,
      attempt: 1,
      maxAttempts: 1,
      sessionTotal: 0,
      agentReconnect: { computer },
    });
    if (outcome === 'resumed') hooks?.resumed?.();
    else deps.cancelContinue(sessionId, continueToken);
  }

  async function continueWithAnotherAccount(
    sessionId: string,
    lease: object,
    isCurrent: () => boolean,
    hooks: ProviderGroupTurnErrorHooks | undefined,
    localMixedAccountSwitch: boolean,
  ): Promise<void> {
    if (!isCurrent()) return;
    const continueToken = deps.rearmContinue(sessionId, lease, deps.now());
    if (continueToken === null) return;
    hooks?.continuing?.();
    const info: AutoResumeInfo = {
      reason: USAGE_LIMIT_RESET_AUTO_RESUME_REASON,
      attempt: 1,
      maxAttempts: 1,
      sessionTotal: 0,
    };
    const outcome = await (localMixedAccountSwitch
      ? deps.continueSession(sessionId, continueToken, info, true)
      : deps.continueSession(sessionId, continueToken, info));
    if (outcome === 'resumed') hooks?.resumed?.();
    else deps.cancelContinue(sessionId, continueToken);
  }

  async function reconnectWithoutGroup(
    sessionId: string,
    signals: InterruptedTurnErrorSignals,
    token: number,
    lease: object | null,
    run: SwitchRun,
    decision: ProviderGroupFailureDecision & { action: 'switch' },
    hooks: ProviderGroupTurnErrorHooks | undefined,
  ): Promise<boolean> {
    const binding = deps.readBinding(sessionId);
    if (!binding?.groupDeviceId || !deps.remote) return false;
    if (!(await deps.isFailoverEligible(sessionId, { kind: 'reconnect' }))) return false;
    const row = await deps.readSessionRow(sessionId);
    if (!row?.model || row.remoteHostId || !row.agentDeviceId || !row.providerId) return false;
    const route = { agentDeviceId: row.agentDeviceId, providerId: row.providerId };
    if (!lease) return true;
    await withSwitchRun(sessionId, signals, token, lease, run, hooks, async (isCurrent, handBack) => {
      const outcome = await awaitReturn(sessionId, route, binding.memberKey, isCurrent, (attempt) => {
        hooks?.reconnecting?.(attempt, PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS);
      }, {
        connectionLost: decision.connection === 'lost',
        knownDown: () => knownDown(null, binding.providerId, binding.memberKey, route),
      });
      if (outcome === 'stopped') return;
      if (outcome === 'back') {
        await continueOnSameComputer(sessionId, '', lease, isCurrent, hooks);
        return;
      }
      deps.log.info('provider group: the group computer cannot be read; handing back', { sessionId });
      handBack();
    });
    return true;
  }

  async function waitBeforeSend(
    sessionId: string,
    route: ProviderGroupRoute,
    memberKey: string,
    knownOffline: boolean,
    options: ProviderGroupBeforeSendOptions | undefined,
    isKnownDown: () => Promise<boolean>,
    extra?: { agentKind?: string; model?: string; wakeDeviceId?: string; probe?: () => Promise<'ok' | 'offline' | 'unavailable'> },
  ): Promise<ReturnOutcome> {
    const wakeKey = extra?.wakeDeviceId ?? route.agentDeviceId;
    const restarting = Boolean(wakeKey && deps.isPeerRestarting?.(wakeKey));
    const maxAttempts = restarting
      ? PROVIDER_GROUP_RESTART_RECONNECT_MAX_ATTEMPTS
      : PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS;
    const { run, done } = trackRun(sessionId);
    try {
      return await awaitReturn(sessionId, route, memberKey, () => !run.superseded, (attempt, total) => {
        options?.progress?.({ attempt, maxAttempts: total, ...(restarting ? { providerRestarting: true as const } : {}) });
      }, {
        knownOffline,
        knownDown: isKnownDown,
        maxAttempts,
        ...(extra?.agentKind ? { agentKind: extra.agentKind } : {}),
        ...(extra?.model ? { model: extra.model } : {}),
        ...(extra?.wakeDeviceId ? { wakeDeviceId: extra.wakeDeviceId } : {}),
        ...(extra?.probe ? { probe: extra.probe } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
    } finally {
      done();
    }
  }

  async function waitBeforeSendRemoteRestart(
    sessionId: string,
    options: ProviderGroupBeforeSendOptions | undefined,
    assignedRow?: ProviderGroupRemoteSessionRow,
  ): Promise<boolean> {
    if (!deps.isPeerRestarting && !deps.isPeerLocallyOffline) return false;
    if (options?.signal?.aborted) return false;
    const row = assignedRow ?? await (
      deps.readRemoteSessionRow?.(sessionId) ?? deps.readSessionRow(sessionId)
    ).catch(() => null);
    if (!row?.agentDeviceId || row.remoteHostId) return false;
    const direct = assignedRow ? null : deps.directGuestSession?.(sessionId);
    const peerKey = direct?.target ?? row.agentDeviceId;
    const restarting = deps.isPeerRestarting?.(peerKey) === true;
    const locallyOffline = deps.isPeerLocallyOffline?.(peerKey) === true;
    if (!restarting && !locallyOffline) return false;
    if (!restarting && deps.hasLiveSession?.(sessionId) === true) return false;
    if (!(await deps.isFailoverEligible(sessionId, { kind: 'reconnect' }))) return false;
    if (options?.signal?.aborted) return false;
    const route: ProviderGroupRoute = { agentDeviceId: row.agentDeviceId, providerId: row.providerId };
    await waitBeforeSend(
      sessionId,
      route,
      row.agentDeviceId,
      false,
      options,
      async () => {
        if (restarting) return false;
        const offlineMs = await deps.directory.offlineForMs?.(row.agentDeviceId!).catch(() => null);
        return typeof offlineMs === 'number' && offlineMs >= PROVIDER_GROUP_RECENT_DROP_MS;
      },
      {
        agentKind: row.agentKind,
        ...(!row.providerId && row.agentKind !== 'acp' && row.model ? { model: row.model } : {}),
        ...(direct?.target ? { wakeDeviceId: direct.target } : {}),
        ...(direct?.probeReconnect
          ? { probe: () => direct.probeReconnect!(() => options?.signal?.aborted !== true) }
          : {}),
      },
    );
    return true;
  }

  async function waitBeforeSendWithoutGroup(
    sessionId: string,
    options: ProviderGroupBeforeSendOptions | undefined,
  ): Promise<void> {
    const binding = deps.readBinding(sessionId);
    if (!binding?.groupDeviceId || !deps.remote || deps.hasLiveSession?.(sessionId) !== false) return;
    if (!(await deps.isFailoverEligible(sessionId, { kind: 'reconnect' }))) return;
    const row = await deps.readSessionRow(sessionId).catch(() => null);
    if (!row?.agentDeviceId || !row.providerId || row.remoteHostId) return;
    const route = { agentDeviceId: row.agentDeviceId, providerId: row.providerId };
    await waitBeforeSend(
      sessionId,
      route,
      binding.memberKey,
      false,
      options,
      () => knownDown(null, binding.providerId, binding.memberKey, route),
    );
  }

  async function guestFailover(
    sessionId: string,
    signals: InterruptedTurnErrorSignals,
    token: number,
    lease: object | null,
    run: SwitchRun,
    cause: ProviderGroupFailureCause,
    hooks: ProviderGroupTurnErrorHooks | undefined,
    directRecovery: DirectGuestRecovery | null | undefined,
    eligibleRow?: ProviderGroupSessionRow,
  ): Promise<boolean> {
    const guestSwitch = deps.guestSwitch;
    if (!guestSwitch) return false;
    const row = eligibleRow ?? await deps.readSessionRow(sessionId);
    const shareRoute = row?.agentDeviceId;
    if (!row?.model || row.remoteHostId || !shareRoute || !isProviderShareAgentDeviceId(shareRoute)) return false;
    if (!eligibleRow && !(await deps.isFailoverEligible(sessionId, { kind: 'failure', token, lease, reason: signals.reason }))) return false;
    if (!guestSwitch.claim(sessionId)) {
      const direct = directRecovery === undefined ? deps.directGuestSession?.(sessionId) : directRecovery;
      const directIsCurrent = () => directRecovery ? directRecovery.isCurrent()
        : deps.directGuestSession?.(sessionId) === direct;
      if (!direct || direct.ownerRoute !== shareRoute || !lease || run.superseded
        || !(run.isCurrent?.() ?? true) || !deps.isLeaseCurrent(sessionId, lease) || !directIsCurrent()) return false;
      const offered = await direct.requestSwitch().catch(() => undefined);
      if (!offered || run.superseded || !deps.isLeaseCurrent(sessionId, lease)
        || !(run.isCurrent?.() ?? true) || !directIsCurrent()) return false;
      guestSwitch.offer(sessionId, offered);
      if (!guestSwitch.claim(sessionId)) return false;
    }
    if (!lease || run.superseded || !(run.isCurrent?.() ?? true) || !deps.isLeaseCurrent(sessionId, lease)) {
      guestSwitch.release(sessionId);
      return true;
    }
    if (directRecovery === null || (directRecovery && !directRecovery.isCurrent())) {
      guestSwitch.release(sessionId);
      return false;
    }
    const model = row.model;
    await withSwitchRun(sessionId, signals, token, lease, run, hooks, async (isCurrent, handBack) => {
      let mutationStarted = false;
      const selectionCurrent = () => isCurrent()
        && (mutationStarted || !directRecovery || directRecovery.isCurrent());
      try {
        await deps.switchAgentLocation(sessionId, {
          agentKind: row.agentKind,
          model,
          providerId: row.providerId,
          agentDeviceId: shareRoute,
        }, { isCurrent: selectionCurrent, relocate: true, recoveryToken: token,
          ...(directRecovery || run.onRelocationMutationStart ? { onRelocationMutationStart: () => {
            if (!selectionCurrent()) throw new Error(PROVIDER_GROUP_SUPERSEDED_ERROR);
            run.onRelocationMutationStart?.();
            mutationStarted = true;
          } } : {}),
        });
      } catch (error) {
        guestSwitch.release(sessionId);
        deps.log.info('provider group: switching computer for a shared task stopped', { sessionId, error: errorText(error) });
        handBack();
        return;
      }
      deps.log.info('provider group: switched computer for a shared task', { sessionId, cause });
      if (!isCurrent()) return;
      const continueToken = deps.rearmContinue(sessionId, lease, deps.now());
      if (continueToken === null) return;
      hooks?.continuing?.();
      const outcome = await deps.continueSession(sessionId, continueToken, {
        reason: USAGE_LIMIT_RESET_AUTO_RESUME_REASON,
        attempt: 1,
        maxAttempts: 1,
        sessionTotal: 0,
        groupSwitch: { cause },
      });
      if (outcome === 'resumed') hooks?.resumed?.();
      else deps.cancelContinue(sessionId, continueToken);
    });
    return true;
  }

  async function switchUntilSettled(input: {
    sessionId: string;
    signals: InterruptedTurnErrorSignals;
    decision: ProviderGroupFailureDecision & { action: 'switch' };
    binding: ProviderGroupBinding;
    source: GroupSource;
    config: ProviderGroupConfig;
    row: ProviderGroupSessionRow & { model: string };
    current: ProviderGroupMember;
    lease: object;
    isCurrent: () => boolean;
    handBack: (accountsExhausted?: boolean, groupResetAtMs?: number) => void;
    setAccountSwitchChecked: (checked: boolean) => void;
    onRelocationMutationStart?: () => void;
    hooks: ProviderGroupTurnErrorHooks | undefined;
  }): Promise<{ kind: 'exhausted' | 'accounts-exhausted'; groupResetAtMs?: number } | void> {
    const { sessionId, signals, decision, binding, source, config, row, current, lease, isCurrent, handBack, hooks } = input;
    const { cause } = decision;
    const switchCardCause: ProviderGroupFailureCause = cause === 'auth'
      && isAcpSourceUnavailableError(signals.message ?? '', signals.reason) ? 'source-unavailable' : cause;
    const askAccounts = (cause === 'usage-limit' || cause === 'auth' || cause === 'overload') && deps.readAccountSwitch !== undefined;
    const accountSwitch = askAccounts ? await readAccountSwitch(sessionId) : null;
    if (askAccounts && !isCurrent()) return;
    if (askAccounts) input.setAccountSwitchChecked(true);
    if (decision.cool && !accountSwitch) {
      source.cool(binding.providerId, current.key, cause, deps.readResetAt(signals), row.model);
    }
    if (cause === 'unavailable' && isProviderGroupModelUnavailable(signals)) {
      rememberModelUnavailable(sessionId, source, binding.providerId, row.model, current.key);
    }
    source.invalidate(current);
    const triedOnce = accountSwitch ? null : router.markTried(sessionId, current.key);
    const tried = () => triedOnce ?? router.triedThisTurn(sessionId);
    const preSend = preSendFailed.get(sessionId);
    preSendFailed.delete(sessionId);
    if (preSend && deps.now() - preSend.at <= PROVIDER_GROUP_PRE_SEND_FAILED_TTL_MS) {
      for (const key of preSend.keys) router.markTried(sessionId, key);
    }
    const localProviderId = current.key === 'local' ? row.providerId : binding.providerId;
    let fromLabel = deps.directory.memberLabel(current);
    const skipped = createSkippedTargets();
    let relocationAttempted = false;
    let earliestOtherResetAtMs: number | undefined;
    const recordOtherReset = (resetAt: number | null | undefined) => {
      if (typeof resetAt !== 'number' || !Number.isFinite(resetAt) || resetAt <= deps.now()) return;
      earliestOtherResetAtMs = earliestOtherResetAtMs === undefined ? resetAt : Math.min(earliestOtherResetAtMs, resetAt);
    };
    const routeStillOriginal = async () => {
      if (!relocationAttempted) return true;
      const now = await deps.readSessionRow(sessionId).catch(() => null);
      return !!now && now.agentKind === row.agentKind && now.model === row.model
        && now.providerId === row.providerId && (now.agentDeviceId ?? null) === (row.agentDeviceId ?? null);
    };

    for (;;) {
      if (!isCurrent()) return;
      const exclude = skipped.exclusion(switchExclusion(current, tried(), accountSwitch !== null));
      addModelUnavailableExclusions(sessionId, source, binding.providerId, row.model, exclude);
      const pick = await source.pick({
        sessionId,
        providerId: binding.providerId,
        config,
        agentKind: row.agentKind,
        model: row.model,
        exclude,
        allowOffline: false,
      });
      if (!isCurrent()) return;
      if (pick.kind !== 'member') {
        if (pick.kind === 'unavailable') {
          if (cause === 'usage-limit') recordOtherReset(pick.usageLimit?.resetAtMs);
          const back = await skipped.awaitAny((member) =>
            awaitSkippedTarget(sessionId, source, member, localProviderId, isCurrent, () => hooks?.switching?.()), isCurrent);
          if (!isCurrent()) return;
          if (back) continue;
        }
        deps.log.info('provider group: no computer left to switch to', { sessionId, cause, tried: tried().size });
        resetRound(sessionId);
        const accountsExhausted = cause === 'usage-limit' && await routeStillOriginal();
        if (!isCurrent()) return;
        return {
          kind: accountsExhausted ? 'accounts-exhausted' : 'exhausted',
          ...(cause === 'usage-limit' && earliestOtherResetAtMs !== undefined ? { groupResetAtMs: earliestOtherResetAtMs } : {}),
        };
      }
      if (accountSwitch !== null && pick.member.key === current.key) {
        noteAccountSwitch(sessionId, accountSwitch);
        deps.log.info('provider group: continuing with another account on the same computer', {
          sessionId, cause, member: current.key,
        });
        input.setAccountSwitchChecked(false);
        await continueWithAnotherAccount(sessionId, lease, isCurrent, hooks, deps.isLocalAccountPoolTurn?.(sessionId) === true);
        return;
      }
      fromLabel = pick.labelOf(current.key) ?? fromLabel;
      const route = source.routeOf(pick.member, localProviderId);
      await deps.writeBinding(sessionId, bindingFor(source, binding.providerId, pick.member.key));
      try {
        input.setAccountSwitchChecked(false);
        relocationAttempted = true;
        await deps.switchAgentLocation(sessionId, {
          agentKind: row.agentKind,
          model: row.model,
          providerId: route.providerId,
          agentDeviceId: route.agentDeviceId,
        }, { isCurrent, ...(input.onRelocationMutationStart
          ? { onRelocationMutationStart: input.onRelocationMutationStart } : {}) });
      } catch (error) {
        const failedTargetKey = deps.readBinding(sessionId)?.memberKey ?? pick.member.key;
        await restoreBindingAfterFailedSwitch(sessionId, source, binding.providerId, config);
        const targetSignals = providerGroupFailureSignals(error);
        const target = decide(sessionId, targetSignals, 'target', pick.member.key);
        if (target.action !== 'switch' || !isCurrent()) {
          deps.log.info('provider group: switching computer stopped', { sessionId, error: errorText(error) });
          handBack();
          return;
        }
        deps.log.warn('provider group: switching computer failed; trying the next one', {
          sessionId,
          member: pick.member.key,
          error: errorText(error),
        });
        if (target.cause === 'unavailable' && isProviderGroupModelUnavailable(targetSignals)) {
          rememberModelUnavailable(sessionId, source, binding.providerId, row.model, failedTargetKey);
        }
        router.markTried(sessionId, pick.member.key);
        const targetResetAt = deps.readResetAt(targetSignals);
        if (target.cause === 'usage-limit') recordOtherReset(targetResetAt);
        if (target.cool) source.cool(binding.providerId, pick.member.key, target.cause, targetResetAt, row.model);
        skipped.failed(pick.member, isUnreachableTarget(target));
        continue;
      }
      deps.log.info('provider group: switched computer', { sessionId, cause, to: pick.member.key });
      if (!isCurrent()) return;
      const continueToken = deps.rearmContinue(sessionId, lease, deps.now());
      if (continueToken === null) return;
      hooks?.continuing?.();
      const outcome = await deps.continueSession(sessionId, continueToken, {
        reason: USAGE_LIMIT_RESET_AUTO_RESUME_REASON,
        attempt: 1,
        maxAttempts: 1,
        sessionTotal: 0,
        agentSwitch: { from: fromLabel, to: pick.label, cause: switchCardCause },
      });
      if (outcome === 'resumed') hooks?.resumed?.();
      else deps.cancelContinue(sessionId, continueToken);
      return;
    }
  }

  async function assignFromRemoteGroup(
    sessionId: string,
    row: ProviderGroupSessionRow,
    agentKind: AgentKind,
    model: string,
    unpersistedStart?: ProviderGroupSessionRow,
  ): Promise<ProviderGroupStartContext | null> {
    const ownerDeviceId = row.agentDeviceId;
    if (!deps.remote || !ownerDeviceId || isProviderShareAgentDeviceId(ownerDeviceId)) return null;
    const adoptionDeadline = deps.now() + PROVIDER_GROUP_ADOPT_TIMEOUT_MS;
    const source = remoteSource(ownerDeviceId);
    const groupProviderId = await remoteProviderId({ ...row, agentKind, model });
    if (!groupProviderId) return null;
    row = { ...row, providerId: groupProviderId };
    const hasRun = Boolean(row.sdkSessionId || (await deps.hasAssistantHistory(sessionId)));
    if (hasRun && deps.isReleased(sessionId, groupOf(source, groupProviderId))) return null;
    const remaining = Math.max(0, adoptionDeadline - deps.now());
    const groupRead = remaining > 0
      ? withTimeout(source.readGroup(groupProviderId, hasRun ? undefined : { allowSnapshot: true }), remaining)
      : Promise.resolve(undefined);
    const config = hasRun
      ? await groupRead
      : await groupRead
        .then(async (live) => {
          if (live !== undefined || !source.readSnapshotGroup) return live;
          return (await source.readSnapshotGroup(groupProviderId).catch(() => null)) ?? undefined;
        });
    if (config === undefined) {
      if (!hasRun || !mayReopenElsewhere(sessionId)) return null;
      const placeholder = pendingMember(providerGroupMemberKey(null, groupProviderId), groupProviderId, null);
      return {
        sessionId,
        groupProviderId,
        groupDeviceId: ownerDeviceId,
        agentKind,
        model,
        member: placeholder,
        route: source.routeOf(placeholder, null),
        overrideRoute: true,
        localProviderId: null,
        pendingGroupAdoption: true,
      };
    }
    if (config === null) return null;
    if (hasRun) {
      const currentKey = await actualMemberKey(source, groupProviderId, config, row);
      const current = currentKey ? config.members.find((member) => member.key === currentKey) : undefined;
      if (!current) return null;
      if (!(await adopt(sessionId, source, groupProviderId, current.key))) return null;
      if (!mayReopenElsewhere(sessionId)) return null;
      const route = source.routeOf(current, null);
      return {
        sessionId,
        groupProviderId,
        groupDeviceId: ownerDeviceId,
        agentKind,
        model,
        member: current,
        route,
        overrideRoute: true,
        localProviderId: null,
        config,
      };
    }
    const choose = (allowOffline: boolean) => source.pick({ sessionId, providerId: groupProviderId, config, agentKind, model,
      exclude: new Set(), allowOffline });
    let pick = await choose(true)
      .catch(async (error): Promise<SourcePick> => {
        if (isProviderGroupLocalCapacityError(error)) {
          deps.log.warn('provider group: local routing capacity is exhausted', { sessionId });
          throw error;
        }
        deps.log.warn('provider group: asking the group computer failed', { sessionId, error: errorText(error) });
        if (await readModelGroupReserveForDispatch(sessionId, groupProviderId, model, ownerDeviceId)) {
          return { kind: 'unavailable' };
        }
        return { kind: 'none' };
      });
    if (pick.kind === 'unavailable' && pick.cooling?.model === model && agentKind === 'claude-code'
      && config.members.some(member => member.kind === 'share' && !member.paused)) {
      await sleep(2_000);
      const current = (await deps.readSessionRow(sessionId)) ?? unpersistedStart;
      if (!current || current.remoteHostId || current.agentDeviceId !== ownerDeviceId || current.model !== row.model
        || current.agentKind !== row.agentKind || current.sdkSessionId || await deps.hasAssistantHistory(sessionId)
        || await remoteProviderId({ ...current, agentKind, model }) !== groupProviderId) throw providerGroupUnavailableError(pick);
      const retry = await choose(false).catch(() => null);
      if (retry && retry.kind !== 'none') pick = retry;
    }
    if (pick.kind === 'none') return null;
    if (pick.kind === 'unavailable') {
      deps.log.warn('provider group: no computer available for a new task', { sessionId, groupProviderId, remote: true });
      throw providerGroupUnavailableError(pick);
    }
    const route = source.routeOf(pick.member, null);
    await deps.writeBinding(sessionId, bindingFor(source, groupProviderId, pick.member.key));
    await deps.persistRoute(sessionId, route);
    deps.log.info('provider group: assigned a computer', { sessionId, groupProviderId, member: pick.member.key, remote: true });
    return {
      sessionId,
      groupProviderId,
      groupDeviceId: ownerDeviceId,
      agentKind,
      model,
      member: pick.member,
      route,
      overrideRoute: true,
      localProviderId: null,
      config,
      offlineRouting: true,
    };
  }

  return {
    async assignBeforeStart({ sessionId, agentKind, model, startRow }) {
      const persistedRow = await deps.readSessionRow(sessionId);
      const row = persistedRow ?? startRow;
      if (!row || row.remoteHostId) return null;
      const existingBinding = deps.readBinding(sessionId);
      if (existingBinding) {
        const source = sourceFor(existingBinding.groupDeviceId);
        if (!source) return null;
        let config = await withTimeout(source.readGroup(existingBinding.providerId), PROVIDER_GROUP_ADOPT_TIMEOUT_MS)
          .catch(() => undefined);
        const hasRun = Boolean(row.sdkSessionId || (await deps.hasAssistantHistory(sessionId)));
        let configFromSnapshot = false;
        if (config === undefined && !hasRun && mayReopenElsewhere(sessionId)) {
          const snapshot = source.readSnapshotGroup
            ? await source.readSnapshotGroup(existingBinding.providerId).catch(() => null)
            : null;
          if (snapshot) { config = snapshot; configFromSnapshot = true; }
        }
        if (configFromSnapshot && config) {
          const located = await locatedMemberKey(source, existingBinding.providerId, row);
          if (located !== null && located === existingBinding.memberKey
            && !config.members.some(member => member.key === located)) {
            config = undefined;
          }
        }
        if (config === undefined) {
          if (!mayReopenElsewhere(sessionId)) return null;
          const located = await locatedMemberKey(source, existingBinding.providerId, row);
          if (located !== existingBinding.memberKey) return null;
          const member = pendingMember(
            existingBinding.memberKey,
            row.providerId ?? existingBinding.providerId,
            row.agentDeviceId,
          );
          return {
            sessionId,
            groupProviderId: existingBinding.providerId,
            groupDeviceId: source.ownerDeviceId,
            agentKind,
            model,
            member,
            route: source.routeOf(member, source.ownerDeviceId ? null : row.providerId),
            overrideRoute: source.ownerDeviceId !== null,
            localProviderId: source.ownerDeviceId ? null : row.providerId,
            pendingGroupAdoption: true,
          };
        }
        const binding = existingBinding;
        const current = await verifyBinding(sessionId, source, binding, config, row).catch((error) => {
          deps.log.warn('provider group: binding reconciliation failed', { sessionId, error: errorText(error) });
          return null;
        });
        if (!current) return null;
        if (!config) return null;
        if (hasRun && !mayReopenElsewhere(sessionId)) return null;
        const localProviderId = current.key === 'local' && !source.ownerDeviceId ? row.providerId : binding.providerId;
        return {
          sessionId,
          groupProviderId: binding.providerId,
          groupDeviceId: source.ownerDeviceId,
          agentKind,
          model,
          member: current,
          route: source.routeOf(current, localProviderId),
          overrideRoute: source.ownerDeviceId !== null || current.key.startsWith('local:'),
          localProviderId,
          config,
          ...(hasRun ? {} : { offlineRouting: true }),
        };
      }
      if (row.agentDeviceId) return assignFromRemoteGroup(sessionId, row, agentKind, model, persistedRow ? undefined : startRow);
      const groupProviderId = row.providerId ?? (await deps.resolveImplicitProvider(agentKind, model));
      const config = groupProviderId ? await localSource.readGroup(groupProviderId) : null;
      if (!groupProviderId || !config) return null;
      if (deps.isReleased(sessionId, { providerId: groupProviderId })) return null;
      const hasRun = Boolean(row.sdkSessionId || (await deps.hasAssistantHistory(sessionId)));
      if (hasRun) {
        const local = config.members.find((member) => member.kind === 'local');
        if (!local) return null;
        if (!(await adopt(sessionId, localSource, groupProviderId, local.key))) return null;
        if (!mayReopenElsewhere(sessionId)) return null;
        return {
          sessionId,
          groupProviderId,
          groupDeviceId: null,
          agentKind,
          model,
          member: local,
          route: localSource.routeOf(local, row.providerId),
          overrideRoute: false,
          localProviderId: row.providerId,
          config,
        };
      }
      const pick = await localSource.pick({ sessionId, providerId: groupProviderId, config, agentKind, model, exclude: new Set() });
      if (pick.kind === 'none') return null;
      if (pick.kind === 'unavailable') {
        deps.log.warn('provider group: no computer available for a new task', { sessionId, groupProviderId });
        throw providerGroupUnavailableError(pick);
      }
      const route = localSource.routeOf(pick.member, row.providerId);
      await deps.writeBinding(sessionId, { providerId: groupProviderId, memberKey: pick.member.key });
      if (route.agentDeviceId !== null || pick.member.key.startsWith('local:')) await deps.persistRoute(sessionId, route);
      deps.log.info('provider group: assigned a computer', { sessionId, groupProviderId, member: pick.member.key });
      return {
        sessionId,
        groupProviderId,
        groupDeviceId: null,
        agentKind,
        model,
        member: pick.member,
        route,
        overrideRoute: pick.member.key.startsWith('local:'),
        localProviderId: row.providerId,
        config,
      };
    },

    async nextAfterStartFailure(context, error, options) {
      if (context.member.kind === 'share') deps.guestSwitch?.release(context.sessionId);
      if (deps.isAwaitingCodexAccount?.(context.sessionId, { agentKind: context.agentKind, ...context.route })) return null;
      const signals = providerGroupFailureSignals(error);
      const decision = decide(context.sessionId, signals, 'start', context.member.key);
      const source = sourceFor(context.groupDeviceId);
      if (decision.action !== 'switch' || !source) return null;
      const { cause } = decision;
      const latest = await withTimeout(source.readGroup(context.groupProviderId), PROVIDER_GROUP_ADOPT_TIMEOUT_MS);
      const config = latest === undefined ? context.config : latest;
      if (config === null) {
        const binding = deps.readBinding(context.sessionId);
        const boundToThisGroup = binding?.providerId === context.groupProviderId
          && (binding.groupDeviceId ?? null) === (context.groupDeviceId ?? null);
        if (!context.pendingGroupAdoption || boundToThisGroup) {
          await releaseDeletedGroup(context.sessionId, groupOf(source, context.groupProviderId));
        }
        return null;
      }
      if (!config?.autoSwitch) return null;
      if (context.member.kind === 'share' && isAccountCause(cause) && deps.guestSwitch?.hasOffer(context.sessionId)
        && config.members.some(member => member.key === context.member.key && !member.paused)) {
        if (options?.resuming) return null;
        if (deps.guestSwitch.claim(context.sessionId)) return { ...context, config };
      }
      const askAccounts = (cause === 'usage-limit' || cause === 'auth' || cause === 'overload') && deps.readAccountSwitch !== undefined;
      const accountSwitch = askAccounts ? await readAccountSwitch(context.sessionId) : null;
      if (decision.cool && !accountSwitch) {
        source.cool(context.groupProviderId, context.member.key, cause, deps.readResetAt(signals), context.model);
      }
      if (cause === 'unavailable' && isProviderGroupModelUnavailable(signals)) {
        rememberModelUnavailable(context.sessionId, source, context.groupProviderId, context.model, context.member.key);
      }
      source.invalidate(context.member);
      const triedOnce = accountSwitch ? null : router.markTried(context.sessionId, context.member.key);
      const tried = triedOnce ?? router.triedThisTurn(context.sessionId);
      const exclude = switchExclusion(context.member, tried, accountSwitch !== null);
      addModelUnavailableExclusions(context.sessionId, source, context.groupProviderId, context.model, exclude);
      const pick = await source.pick({
        sessionId: context.sessionId,
        providerId: context.groupProviderId,
        config,
        agentKind: context.agentKind,
        model: context.model,
        exclude,
        allowOffline: context.offlineRouting === true,
      });
      if (pick.kind !== 'member') {
        resetRound(context.sessionId);
        return null;
      }
      const sameComputerAccountSwitch = accountSwitch !== null && pick.member.key === context.member.key;
      if (sameComputerAccountSwitch) {
        noteAccountSwitch(context.sessionId, accountSwitch);
      }
      const route = source.routeOf(pick.member, context.localProviderId);
      await deps.writeBinding(context.sessionId, bindingFor(source, context.groupProviderId, pick.member.key));
      await deps.persistRoute(context.sessionId, route);
      deps.log.info(
        sameComputerAccountSwitch
          ? 'provider group: agent did not start; retrying with another account on the same computer'
          : 'provider group: agent did not start; trying the next computer',
        {
          sessionId: context.sessionId,
          cause,
          to: pick.member.key,
        },
      );
      return { ...context, member: pick.member, route, overrideRoute: true, ...(config ? { config } : {}) };
    },

    async resolveSwitchTarget(sessionId, target) {
      const { providerId, agentDeviceId } = target;
      if (!providerId) return null;
      const currentBinding = deps.readBinding(sessionId);
      if (target.current.agentDeviceId === agentDeviceId && target.current.providerId === null &&
          currentBinding?.providerId === providerId && currentBinding.memberKey === 'local' &&
          (currentBinding.groupDeviceId ?? null) === agentDeviceId) return null;
      const source = agentDeviceId === null
        ? (deps.readGroup(providerId) ? localSource : null)
        : (deps.remote && !isProviderShareAgentDeviceId(agentDeviceId) ? remoteSource(agentDeviceId) : null);
      if (!source) return null;
      const config = await withTimeout(source.readGroup(providerId), PROVIDER_GROUP_ADOPT_TIMEOUT_MS);
      if (!config) return null;
      const pick = await source.pick({
        sessionId,
        providerId,
        config,
        agentKind: target.agentKind,
        model: target.model,
        exclude: new Set(),
        allowOffline: false,
      }).catch((error): SourcePick => {
        if (isProviderGroupLocalCapacityError(error)) {
          deps.log.warn('provider group: local routing capacity is exhausted', { sessionId });
          throw error;
        }
        deps.log.warn('provider group: asking the group computer failed', { sessionId, error: errorText(error) });
        return { kind: 'none' };
      });
      if (pick.kind === 'none') return null;
      if (pick.kind === 'unavailable') {
        deps.log.warn('provider group: no computer available for a task moved into the group', { sessionId, providerId });
        throw providerGroupUnavailableError(pick);
      }
      const route = source.routeOf(pick.member, source.ownerDeviceId ? null : providerId);
      deps.log.info('provider group: chose a computer for a task moved into the group', {
        sessionId,
        groupProviderId: providerId,
        member: pick.member.key,
        remote: source.ownerDeviceId !== null,
      });
      return {
        ...route,
        commitBinding: () => deps.writeBinding(sessionId, bindingFor(source, providerId, pick.member.key)),
      };
    },

    mayHandleTurnError(sessionId, signals) {
      if (signals.reason === 'remote_agent_restarted') return true;
      if (isPluginGroupProviderId(deps.readBinding(sessionId)?.providerId)) return false;
      const decision = decideProviderGroupFailure(signals, 'run');
      if (decision.action !== 'switch') return false;
      const binding = deps.readBinding(sessionId);
      const localAccountFailure = (decision.cause === 'usage-limit' || decision.cause === 'auth' || decision.cause === 'overload')
        && (deps.isLocalAccountPoolTurn?.(sessionId) === true
          || deps.isLocalSubscriptionMultiAccountTurn?.(sessionId) === true);
      if (!binding) return localAccountFailure
        || (decision.cause === 'usage-limit' && !!deps.readAccountSwitch && deps.maySwitchOrphanedCodexAccount?.(sessionId) === true)
        || deps.guestSwitch?.hasOffer(sessionId) === true
        || !!deps.directGuestSession?.(sessionId);
      if (binding.groupDeviceId) return deps.remote !== undefined;
      const config = deps.readGroup(binding.providerId);
      if (localAccountFailure && (config?.localAccountIds?.length
        || (!config && deps.isMigratedLocalAccountGroup?.(binding.providerId)))) return true;
      const current = config?.members.find((m) => m.key === binding.memberKey);
      return Boolean(
        config?.autoSwitch && !config.localAccountIds?.length && current
          && (config.members.some((m) => m.key !== current.key) || localAccountFailure
            || (current.kind === 'share' && !current.paused && isAccountCause(decision.cause)
              && (deps.guestSwitch?.hasOffer(sessionId) || deps.directGuestSession?.(sessionId)))
            || (decision.cause === 'usage-limit' && deps.readAccountSwitch !== undefined)),
      );
    },

    async onTurnError(sessionId, signals, token, hooks) {
      let budgetReturned = false;
      const returnBudget = () => {
        if (budgetReturned) return;
        budgetReturned = true;
        deps.releaseExternalAutomaticRecovery?.(sessionId);
      };
      const accountsExhausted = hooks?.accountsExhausted;
      const turnHooks = accountsExhausted
        ? { ...hooks, accountsExhausted: (fallbackToken: number) => { returnBudget(); return accountsExhausted(fallbackToken); } }
        : hooks;
      let handled: boolean | number = false;
      try {
        handled = await failover(sessionId, signals, token, turnHooks);
      } catch (error) {
        deps.log.warn('provider group: automatic switch failed', { sessionId, error: errorText(error) });
      }
      if (handled === true) {
        if (!budgetReturned) deps.commitExternalAutomaticRecovery?.(sessionId);
        return;
      }
      returnBudget();
      const fallbackToken = typeof handled === 'number' ? handled : token;
      if (hooks?.notHandled?.(fallbackToken)) return;
      hooks?.beforeFallback?.();
      if (hooks?.fallback) hooks.fallback(fallbackToken);
      else deps.fallback(sessionId, signals, fallbackToken);
    },

    async beforeSend(sessionId, options) {
      for (let afterRestartWait = false; ; afterRestartWait = true) {
        const pluginBinding = deps.readBinding(sessionId);
        if (!pluginBinding || !isPluginGroupProviderId(pluginBinding.providerId)) {
          if (afterRestartWait) return;
          break;
        }
        if (deps.isTurnRunning(sessionId)) return;
        const row = await deps.readPluginSessionRow?.(sessionId);
        if (!row || row.remoteHostId) return;
        const config = deps.readGroup(pluginBinding.providerId);
        if (!config) {
          await releaseDeletedGroup(sessionId, { providerId: pluginBinding.providerId });
          return;
        }
        const key = pluginGroupSessionMemberKey(pluginBinding.providerId, row);
        const member = config.members.find(m => m.key === key);
        const removedFromGroup = !member && key === pluginBinding.memberKey;
        if (!member && !removedFromGroup) {
          await deps.writeBinding(sessionId, null);
          return;
        }
        if (member && key !== pluginBinding.memberKey) {
          if (member.paused && member.kind !== 'local') {
            await deps.writeBinding(sessionId, null);
            return;
          }
          await deps.writeBinding(sessionId, {
            providerId: pluginBinding.providerId, memberKey: member.key,
          });
        }
        const pausedBlocked = !!member && member.paused && member.kind !== 'local';
        if (!pausedBlocked && !removedFromGroup) {
          if (afterRestartWait || !(await waitBeforeSendRemoteRestart(sessionId, options, row)) || options?.signal?.aborted) return;
          continue;
        }
        const blockedReason: 'paused' | 'removed' = pausedBlocked ? 'paused' : 'removed';
        const blockedKey = member?.key ?? pluginBinding.memberKey;
        const canSwitch = Boolean(row.model) && config.autoSwitch
          && await deps.isFailoverEligible(sessionId, { kind: 'before-send', clientId: options?.clientId, scheduled: options?.scheduled });
        if (!canSwitch) throw new ProviderGroupMemberBlockedError(blockedReason);
        const exclude = new Set<string>([...router.markTried(sessionId, blockedKey), blockedKey]);
        const { run, done } = trackRun(sessionId);
        const isCurrent = () => !run.superseded && options?.signal?.aborted !== true;
        try {
          for (;;) {
            if (!isCurrent()) throw new ProviderGroupMemberBlockedError(blockedReason);
            const pick = await router.pick({
              providerId: pluginBinding.providerId,
              agentKind: 'acp',
              model: row.model!,
              localTask: true,
              exclude,
              fresh: true,
            });
            if (!isCurrent() || pick.kind !== 'member') throw new ProviderGroupMemberBlockedError(blockedReason);
            const targetMember = pick.member;
            await deps.writeBinding(sessionId, { providerId: pluginBinding.providerId, memberKey: targetMember.key });
            try {
              await deps.switchAgentLocation(sessionId, {
                agentKind: 'acp',
                model: row.model!,
                providerId: targetMember.providerId,
                agentDeviceId: targetMember.agentDeviceId,
              }, { beforeSend: true, isCurrent });
              deps.log.info('provider group: moved a plugin task before sending', {
                sessionId,
                from: blockedKey,
                to: targetMember.key,
                reason: blockedReason,
              });
              return;
            } catch (error) {
              const latestRow = await deps.readPluginSessionRow?.(sessionId);
              const latestKey = latestRow ? pluginGroupSessionMemberKey(pluginBinding.providerId, latestRow) : null;
              if (latestKey === blockedKey) {
                await deps.writeBinding(sessionId, { providerId: pluginBinding.providerId, memberKey: blockedKey });
              } else {
                const latestMember = latestKey ? config.members.find(m => m.key === latestKey) : undefined;
                await deps.writeBinding(sessionId, latestMember
                  ? { providerId: pluginBinding.providerId, memberKey: latestMember.key }
                  : null);
              }
              const targetSignals = providerGroupFailureSignals(error);
              const target = decide(sessionId, targetSignals, 'target', targetMember.key);
              if (target.action !== 'switch' || !isCurrent()) {
                deps.log.warn('provider group: moving a plugin task before sending failed', { sessionId, error: errorText(error) });
                throw new ProviderGroupMemberBlockedError(blockedReason);
              }
              deps.log.warn('provider group: moving a plugin task before sending failed; trying the next one', {
                sessionId,
                member: targetMember.key,
                error: errorText(error),
              });
              exclude.add(targetMember.key);
              router.markTried(sessionId, targetMember.key);
            }
          }
        } catch (error) {
          if (error instanceof ProviderGroupMemberBlockedError) throw error;
          throw new ProviderGroupMemberBlockedError(blockedReason, error);
        } finally {
          done();
        }
      }
      preSendFailed.delete(sessionId);
      let accepted: { memberKey: string; at: number } | undefined;
      pruneAcceptedRebalance();
      if (!options?.scheduled && options?.clientId) {
        const messages = acceptedRebalance.get(sessionId);
        accepted = messages?.get(options.clientId);
        messages?.delete(options.clientId);
        if (!messages?.size) acceptedRebalance.delete(sessionId);
      }
      if (deps.isTurnRunning(sessionId)) return;
      if (!deps.readBinding(sessionId)) {
        await waitBeforeSendRemoteRestart(sessionId, options);
        return;
      }
      const bound = await withTimeout(loadBound(sessionId), PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS);
      if (!bound) {
        await waitBeforeSendWithoutGroup(sessionId, options);
        return;
      }
      const { binding, source, config } = bound;
      if (!config) {
        await releaseDeletedGroup(sessionId, groupOf(source, binding.providerId));
        return;
      }
      const eligible = (config.autoSwitch || accepted !== undefined)
        && await deps.isFailoverEligible(sessionId, { kind: 'before-send', clientId: options?.clientId, scheduled: options?.scheduled });
      const rawRow = await deps.readSessionRow(sessionId);
      if (!rawRow?.model || rawRow.remoteHostId) return;
      const canSwitch = eligible && !deps.isAwaitingCodexAccount?.(sessionId, rawRow);
      let row: ProviderGroupSessionRow & { model: string } = { ...rawRow, model: rawRow.model };
      if (row.agentDeviceId && row.agentDeviceId === source.ownerDeviceId && !row.providerId) {
        const providerId = await remoteProviderId(row);
        if (!providerId) return;
        row = { ...row, providerId };
      }
      const located = await locatedMemberKey(source, binding.providerId, row);
      const isLocalSelfUse = (memberKey: string) => source.ownerDeviceId === null && memberKey === 'local';
      const removedFromGroup = located === binding.memberKey
        && !config.members.some((m) => m.key === located)
        && !isLocalSelfUse(located);
      const current = removedFromGroup ? null : await verifyBinding(sessionId, source, binding, config, row);
      const pausedBlocked = !!current && current.paused && !isLocalSelfUse(current.key);
      if (pausedBlocked || removedFromGroup) {
        const blockedReason: 'paused' | 'removed' = pausedBlocked ? 'paused' : 'removed';
        const blockedKey = current?.key ?? binding.memberKey;
        if (!config.autoSwitch || !canSwitch) {
          throw new ProviderGroupMemberBlockedError(blockedReason);
        }
        const tried = router.markTried(sessionId, blockedKey);
        const localProviderId = blockedKey === 'local' && !source.ownerDeviceId ? row.providerId : binding.providerId;
        const skipped = createSkippedTargets();
        const failedTargets: string[] = [];
        const { run, done } = trackRun(sessionId);
        const isCurrent = () => !run.superseded && options?.signal?.aborted !== true;
        try {
          for (;;) {
            if (!isCurrent()) throw new ProviderGroupMemberBlockedError(blockedReason);
            const exclude = skipped.exclusion(new Set([...tried, blockedKey]));
            addModelUnavailableExclusions(sessionId, source, binding.providerId, row.model, exclude);
            const pick = await source.pick({
              sessionId,
              providerId: binding.providerId,
              config,
              agentKind: row.agentKind,
              model: row.model,
              exclude,
              allowOffline: false,
            });
            if (!isCurrent()) throw new ProviderGroupMemberBlockedError(blockedReason);
            if (pick.kind !== 'member') {
              if (pick.kind === 'unavailable') {
                const back = await skipped.awaitAny((member) => awaitSkippedTarget(
                  sessionId, source, member, localProviderId, isCurrent, () => options?.progress?.('switching'), options?.signal,
                ), isCurrent);
                if (!isCurrent()) throw new ProviderGroupMemberBlockedError(blockedReason);
                if (back) continue;
              }
              if (failedTargets.length === 0) router.resetTurn(sessionId);
              else preSendFailed.set(sessionId, { keys: failedTargets, at: deps.now() });
              throw new ProviderGroupMemberBlockedError(blockedReason);
            }
            const route = source.routeOf(pick.member, localProviderId);
            await deps.writeBinding(sessionId, bindingFor(source, binding.providerId, pick.member.key));
            try {
              await deps.switchAgentLocation(sessionId, {
                agentKind: row.agentKind,
                model: row.model,
                providerId: route.providerId,
                agentDeviceId: route.agentDeviceId,
              }, { beforeSend: true, isCurrent });
              deps.log.info('provider group: moved a task before sending', {
                sessionId,
                from: blockedKey,
                to: pick.member.key,
                reason: blockedReason,
              });
              return;
            } catch (error) {
              if (removedFromGroup) {
                const latestRow = await deps.readSessionRow(sessionId);
                const latestKey = latestRow ? await locatedMemberKey(source, binding.providerId, latestRow) : null;
                if (latestKey === binding.memberKey) await deps.writeBinding(sessionId, binding);
                else await restoreBindingAfterFailedSwitch(sessionId, source, binding.providerId, config);
              } else {
                await restoreBindingAfterFailedSwitch(sessionId, source, binding.providerId, config);
              }
              const targetSignals = providerGroupFailureSignals(error);
              const target = decide(sessionId, targetSignals, 'target', pick.member.key);
              if (target.action !== 'switch' || !isCurrent()) {
                deps.log.warn('provider group: moving a task before sending failed', { sessionId, error: errorText(error) });
                if (failedTargets.length > 0 && isCurrent()) preSendFailed.set(sessionId, { keys: failedTargets, at: deps.now() });
                throw new ProviderGroupMemberBlockedError(blockedReason);
              }
              deps.log.warn('provider group: moving a task before sending failed; trying the next one', {
                sessionId,
                member: pick.member.key,
                error: errorText(error),
              });
              if (target.cause === 'unavailable' && isProviderGroupModelUnavailable(targetSignals)) {
                rememberModelUnavailable(sessionId, source, binding.providerId, row.model, pick.member.key);
              }
              if (!failedTargets.includes(pick.member.key)) failedTargets.push(pick.member.key);
              router.markTried(sessionId, pick.member.key);
              if (target.cool) source.cool(binding.providerId, pick.member.key, target.cause, deps.readResetAt(targetSignals), row.model);
              skipped.failed(pick.member, isUnreachableTarget(target));
            }
          }
        } catch (error) {
          if (error instanceof ProviderGroupMemberBlockedError) throw error;
          throw new ProviderGroupMemberBlockedError(blockedReason, error);
        } finally {
          done();
        }
      }
      if (!current) return;
      const reserve = await readModelGroupReservePolicyForDispatch(
        sessionId, binding.providerId, row.model, source.ownerDeviceId ?? undefined,
      );
      if (!canSwitch && !reserve) return;
      const routeForQuota = reserve ? source.routeOf(current, row.providerId) : undefined;
      const boundCheck = reserve && routeForQuota?.agentDeviceId && routeForQuota.providerId
        && !isProviderShareAgentDeviceId(routeForQuota.agentDeviceId)
        ? deps.remote?.boundReserve?.(routeForQuota.agentDeviceId, routeForQuota.providerId, sessionId, row.model, reserve.percent)
        : reserve ? deps.readBoundQuotaBelowReserve?.(sessionId, row, reserve.percent) : undefined;
      const boundBelowReserve = boundCheck
        ? await withTimeout(boundCheck, PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS)
        : undefined;
      const cached = boundBelowReserve
        ? { reason: 'below-reserve' }
        : await source.shouldMoveAway(binding.providerId, config, current.key, row.model, row.agentKind,
          boundBelowReserve === false ? undefined : reserve?.percent);
      if (cached === null) return;
      const belowReserve = cached !== false && cached.reason === 'below-reserve';
      const blockBelowReserve = (): never => throwIpcError(
        'MODEL_SELECTION_UNAVAILABLE', formatUnavailableModelGroup('', ['belowReserve']),
      );
      if (belowReserve && (!canSwitch || !config.autoSwitch || reserve?.autoSwitch === false)) blockBelowReserve();
      if (!canSwitch) return;
      if (cached === false && accepted && config.strategy === 'expiring' && !hasWarmPromptCache(row, deps.now())
        && await deps.isFailoverEligible(sessionId, { kind: 'rebalance' })
        && !deps.readRebalanceDisabled?.(sessionId)
        && config.members.some((m) => m.key === accepted.memberKey)
        && !switchExclusion(current, new Set()).has(accepted.memberKey)) {
        const moved = await rebalanceBeforeSend(
          sessionId, source, binding.providerId, config, current, { ...row, model: row.model }, accepted.memberKey, options,
        );
        if (moved || options?.signal?.aborted) return;
      }
      if (!config.autoSwitch) return;
      let reason = cached ? cached.reason : null;
      const currentRoute = source.routeOf(current, row.providerId);
      const { agentDeviceId, providerId } = currentRoute;
      const checkFresh = Boolean(agentDeviceId && providerId)
        && (reason === 'offline' || reason === 'unavailable'
          || (reason === null && deps.hasLiveSession?.(sessionId) === false));
      if (checkFresh) {
        const fresh = (await untilAborted(
          withTimeout(deps.directory.probe(agentDeviceId!, providerId!), PROVIDER_GROUP_PROBE_TIMEOUT_MS),
          options?.signal,
        )) ?? 'offline';
        if (options?.signal?.aborted) return;
        reason = fresh === 'ok' ? null : fresh;
      }
      if (reason === null) return;
      if (reason === 'offline') {
        const outcome = await waitBeforeSend(
          sessionId, currentRoute, current.key, checkFresh, options,
          () => knownDown(source, binding.providerId, current.key, currentRoute, row.model ?? undefined, row.agentKind),
        );
        if (outcome !== 'gone') return;
        options?.progress?.('switching');
      }
      const tried = router.markTried(sessionId, current.key);
      const localProviderId = current.key === 'local' && !source.ownerDeviceId ? row.providerId : binding.providerId;
      const skipped = createSkippedTargets();
      const failedTargets: string[] = [];
      const { run, done } = trackRun(sessionId);
      const isCurrent = () => !run.superseded && options?.signal?.aborted !== true;
      try {
        for (;;) {
          if (!isCurrent()) return;
          const exclude = skipped.exclusion(switchExclusion(current, tried));
          addModelUnavailableExclusions(sessionId, source, binding.providerId, row.model, exclude);
          const pick = await source.pick({
            sessionId,
            providerId: binding.providerId,
            config,
            agentKind: row.agentKind,
            model: row.model,
            exclude,
            allowOffline: false,
          });
          if (!isCurrent()) return;
          if (pick.kind !== 'member') {
            if (pick.kind === 'unavailable') {
              const back = await skipped.awaitAny((member) => awaitSkippedTarget(
                sessionId, source, member, localProviderId, isCurrent, () => options?.progress?.('switching'), options?.signal,
              ), isCurrent);
              if (!isCurrent()) return;
              if (back) continue;
            }
            if (failedTargets.length === 0) router.resetTurn(sessionId);
            else preSendFailed.set(sessionId, { keys: failedTargets, at: deps.now() });
            if (belowReserve) blockBelowReserve();
            return;
          }
          const route = source.routeOf(pick.member, localProviderId);
          await deps.writeBinding(sessionId, bindingFor(source, binding.providerId, pick.member.key));
          try {
            await deps.switchAgentLocation(sessionId, {
              agentKind: row.agentKind,
              model: row.model,
              providerId: route.providerId,
              agentDeviceId: route.agentDeviceId,
            }, { beforeSend: true, isCurrent });
            deps.log.info('provider group: moved a task before sending', {
              sessionId,
              from: current.key,
              to: pick.member.key,
              reason,
            });
            return;
          } catch (error) {
            await restoreBindingAfterFailedSwitch(sessionId, source, binding.providerId, config);
            const targetSignals = providerGroupFailureSignals(error);
            const target = decide(sessionId, targetSignals, 'target', pick.member.key);
            if (target.action !== 'switch' || !isCurrent()) {
              deps.log.warn('provider group: moving a task before sending failed', { sessionId, error: errorText(error) });
              if (failedTargets.length > 0 && isCurrent()) preSendFailed.set(sessionId, { keys: failedTargets, at: deps.now() });
              if (belowReserve && isCurrent()) blockBelowReserve();
              return;
            }
            deps.log.warn('provider group: moving a task before sending failed; trying the next one', {
              sessionId,
              member: pick.member.key,
              error: errorText(error),
            });
            if (target.cause === 'unavailable' && isProviderGroupModelUnavailable(targetSignals)) {
              rememberModelUnavailable(sessionId, source, binding.providerId, row.model, pick.member.key);
            }
            if (!failedTargets.includes(pick.member.key)) failedTargets.push(pick.member.key);
            router.markTried(sessionId, pick.member.key);
            if (target.cool) source.cool(binding.providerId, pick.member.key, target.cause, deps.readResetAt(targetSignals), row.model);
            skipped.failed(pick.member, isUnreachableTarget(target));
          }
        }
      } catch (error) {
        if (!belowReserve) throw error;
        if (isCurrent()) blockBelowReserve();
      } finally {
        done();
      }
    },

    async rebalanceSuggestion(sessionId) {
      if (isPluginGroupProviderId(deps.readBinding(sessionId)?.providerId)) return null;
      const context = await rebalanceContext(sessionId);
      if (!context) return null;
      const { binding, source, config, row, current } = context;
      if (config.strategy !== 'expiring' || hasWarmPromptCache(row, deps.now())) return null;
      const target = await source.rebalanceTarget(
        binding.providerId, config, current.key, row.model, row.agentKind,
        rebalanceExclusion(source, binding.providerId, config, current),
      );
      if (!target || deps.readRebalanceDisabled?.(sessionId)) return null;
      const member = config.members.find((candidate) => candidate.key === target.memberKey);
      const route = member ? source.routeOf(member, row.providerId) : null;
      const ownDevices = route && !isProviderShareAgentDeviceId(row.agentDeviceId)
        && !isProviderShareAgentDeviceId(route.agentDeviceId);
      return { kind: ownDevices || deps.readAutoRebalance?.(sessionId) ? 'auto' : 'ask', ...target };
    },

    async rebalanceDecision(sessionId, memberKey, remember, clientId) {
      if (isPluginGroupProviderId(deps.readBinding(sessionId)?.providerId)) return false;
      if (deps.readRebalanceDisabled?.(sessionId) || !clientId || !/^[A-Za-z0-9_-]{1,128}$/.test(clientId)) return false;
      const loaded = deps.readBinding(sessionId) ? await withTimeout(loadBound(sessionId), PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS) : undefined;
      if (deps.readRebalanceDisabled?.(sessionId) || !loaded?.config?.members.some((m) => m.key === memberKey)) return false;
      pruneAcceptedRebalance();
      const messages = acceptedRebalance.get(sessionId) ?? new Map();
      messages.set(clientId, { memberKey, at: deps.now() });
      acceptedRebalance.set(sessionId, messages);
      if (remember) {
        try {
          await deps.writeAutoRebalance?.(sessionId);
        } catch (error) {
          deps.log.warn('provider group: remembering automatic balancing failed', { sessionId, error: errorText(error) });
        }
      }
      return true;
    },

    async rebalancePreference(sessionId, enabled) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId) || !deps.readBinding(sessionId) || !deps.writeRebalanceEnabled) return false;
      const bound = await withTimeout(loadBound(sessionId), PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS);
      if (!bound?.config) return false;
      const row = await deps.readSessionRow(sessionId);
      if (!row || !(await actualMemberKey(bound.source, bound.binding.providerId, bound.config, row))) return false;
      await deps.writeRebalanceEnabled(sessionId, enabled);
      acceptedRebalance.delete(sessionId);
      return true;
    },

    claimGuestStartSwitch(sessionId) {
      const claimed = deps.guestSwitch?.claim(sessionId) === true;
      if (claimed) deps.log.info('provider group: reopening a shared task through the sharer’s group after it did not start', { sessionId });
      return claimed;
    },

    trackGuestStartRecovery(sessionId) {
      const { run, done } = trackRun(sessionId);
      const abort = new AbortController();
      run.recoverySignal = abort.signal;
      run.onSuperseded = () => abort.abort(new Error(PROVIDER_GROUP_SUPERSEDED_ERROR));
      return { signal: abort.signal, isCurrent: () => !run.superseded, dispose: done };
    },

    async prepareGuestStartSwitch(sessionId, options) {
      const recovery = deps.directGuestSession?.(sessionId)?.captureRecovery?.();
      const { run, done } = trackRun(sessionId);
      let claimed = false;
      const isCurrent = () => !run.superseded && !options?.signal?.aborted
        && (recovery === undefined || (recovery !== null && recovery.isCurrent()));
      const dispose = () => { recovery?.dispose?.(); done(); };
      try {
        if (!isCurrent() || (options?.directOnly && !recovery)) return null;
        if (!options?.offerOnly && (options?.directOnly || !deps.guestSwitch?.hasOffer(sessionId)) && recovery) {
          const row = await deps.readSessionRow(sessionId);
          if (!isCurrent() || row?.agentDeviceId !== recovery.ownerRoute) return null;
          const token = await recovery.requestSwitch().catch(() => undefined);
          if (!token || !isCurrent()) return null;
          deps.guestSwitch?.offer(sessionId, token);
        }
        const binding = deps.readBinding(sessionId);
        if (binding && !isPluginGroupProviderId(binding.providerId) && deps.guestSwitch?.hasOffer(sessionId)) {
          const bound = await withTimeout(loadBound(sessionId), PROVIDER_GROUP_ADOPT_TIMEOUT_MS);
          const current = deps.readBinding(sessionId);
          if (!bound?.config?.autoSwitch || current?.memberKey !== binding.memberKey
            || current.providerId !== binding.providerId || current.groupDeviceId !== binding.groupDeviceId
            || !bound.config.members.some(m => m.key === binding.memberKey && m.kind === 'share' && !m.paused)) return null;
        }
        if (!isCurrent() || !deps.guestSwitch?.claim(sessionId)) return null;
        claimed = true;
        return { isCurrent, dispose };
      } finally {
        if (!claimed) dispose();
      }
    },

    resetUserSendExclusions(sessionId) {
      router.resetTurn(sessionId);
      modelUnavailableBySession.delete(sessionId);
    },

    noteUserAction(sessionId, ownReconnectRecoverySignal, options) {
      for (const run of runningSwitches.get(sessionId) ?? []) {
        if (ownReconnectRecoverySignal && run.recoverySignal === ownReconnectRecoverySignal) continue;
        run.superseded = true;
        run.onSuperseded?.();
      }
      resetRound(sessionId);
      if (!options?.preserveModelUnavailable) modelUnavailableBySession.delete(sessionId);
      deps.guestSwitch?.drop(sessionId);
    },

    sessionGroup: (sessionId) => readProviderGroupSessionGroup({
      readBinding: deps.readBinding, readSessionRow: (id) => isPluginGroupProviderId(deps.readBinding(id)?.providerId) && deps.readPluginSessionRow
        ? deps.readPluginSessionRow(id) : deps.readSessionRow(id), sourceFor,
    }, sessionId),
  };
}
