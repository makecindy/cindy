import type { AgentKind, Effort, EngineKind } from '@cindy/maker-core';
import type { Session as RendererSession } from '../../renderer/lib/ccAgent.types';
import { makerToDbAgentKind } from '../../shared/agentKindConversion.js';
import type { RecoveryCandidateReason } from '../../shared/modelGroupRecoveryStop.js';
import { modelGroupCandidateKey } from '../../shared/modelGroups.js';
import { clearAllSessionProviders } from '../maker-host/session-provider-store.js';
import { clearAllSessionRuntimeAxes } from '../maker-host/session-effort-store.js';
import { isLocalCodexSource, type CodexSourceDeparture } from '../subscription-accounts/accountServiceError.js';
import {
  connectedProvidersForAgent,
  isModelSelectableForNewRoute,
  resolveCodexCompatibilityWireProtocol,
  type CatalogModel,
  type ProviderView,
} from '@cindy/model-providers';

export type SessionRuntimeMutationSource = 'agent' | 'fallback';

export type SessionRuntimeRouteChangeActor =
  | 'user'
  | 'agent'
  | 'fallback'
  | 'model-group'
  | 'provider-group'
  | 'config-sync'
  | 'scheduler'
  | 'unknown';

export interface SessionRuntimeRouteEndpoint {
  agentKind: EngineKind;
  model: string | null;
  providerId: string | null;
  agentDeviceId: string | null;
}

export interface SessionRuntimeRouteChange {
  at: string;
  by: SessionRuntimeRouteChangeActor;
  reason: string | null;
  from: SessionRuntimeRouteEndpoint;
  to: SessionRuntimeRouteEndpoint;
}

export interface SessionRuntimeRouteChangeAttribution {
  by?: SessionRuntimeRouteChangeActor;
  reason?: string | null;
}

const SAFE_ROUTE_CHANGE_REASON = /^[A-Za-z0-9_.:-]{1,64}$/;

export function sanitizeRouteChangeReason(reason: string | null | undefined): string | null {
  if (typeof reason !== 'string') return null;
  const trimmed = reason.trim();
  return SAFE_ROUTE_CHANGE_REASON.test(trimmed) ? trimmed : null;
}

export function runtimeRouteEndpointsEqual(
  a: SessionRuntimeRouteEndpoint,
  b: SessionRuntimeRouteEndpoint,
): boolean {
  return (
    a.agentKind === b.agentKind &&
    (a.model ?? null) === (b.model ?? null) &&
    (a.providerId ?? null) === (b.providerId ?? null) &&
    (a.agentDeviceId ?? null) === (b.agentDeviceId ?? null)
  );
}

export interface SessionRuntimeProfile {
  agentDeviceId?: string | null;
  agentKind: AgentKind;
  model: string;
  providerId: string | null;
  effort: Effort | null;
  fastMode: boolean | 'ultrafast';
}

export type SessionRuntimeControlProfile =
  | SessionRuntimeProfile
  | (Omit<SessionRuntimeProfile, 'agentKind'> & { agentKind: 'acp' });

export type FallbackRouteProfile = SessionRuntimeControlProfile & {
  accountId?: string;
};
type FallbackRouteIdentity = Pick<FallbackRouteProfile, 'agentKind' | 'providerId' | 'model' | 'agentDeviceId' | 'accountId'>;

export interface PendingSessionRuntimeMutation {
  generation: number;
  source: SessionRuntimeMutationSource;
  profile: SessionRuntimeControlProfile;
  thinking?: boolean;
  routeChangeAttribution?: SessionRuntimeRouteChangeAttribution;
}

export interface SessionRuntimeControlSnapshot {
  generation: number;
  effectiveOverride: SessionRuntimeProfile | null;
  pending: PendingSessionRuntimeMutation | null;
  fallbackHop: number;
  visitedRoutes: string[];
  coolingRoutes: string[];
  lastRouteChange: SessionRuntimeRouteChange | null;
}

export const FAILED_ROUTE_COOLDOWN_MS = 10 * 60_000;

function runtimeOverrideForDevice(profile: SessionRuntimeProfile | null, agentDeviceId?: string | null) {
  return profile && (profile.agentDeviceId ?? null) === (agentDeviceId ?? null) ? profile : null;
}

function runtimeOverrideForStart(sessionId: string, agentKind: EngineKind, agentDeviceId?: string | null) {
  const profile = runtimeOverrideForDevice(getSessionRuntimeControlSnapshot(sessionId).effectiveOverride, agentDeviceId);
  return profile?.agentKind === agentKind ? profile : null;
}

export function getSessionRuntimeStartOverride(sessionId: string, agentKind: EngineKind, agentDeviceId?: string | null) {
  const profile = runtimeOverrideForStart(sessionId, agentKind, agentDeviceId);
  if (!profile) return {};
  return { model: profile.model, providerId: profile.providerId,
    effort: profile.effort ?? undefined, fastMode: profile.fastMode };
}

export function projectSessionRuntimeControl(
  sessionId: string,
  baseline: SessionRuntimeProfile,
  agentDeviceId = baseline.agentDeviceId,
): Partial<RendererSession> {
  const control = getSessionRuntimeControlSnapshot(sessionId);
  const effective = runtimeOverrideForDevice(control.effectiveOverride, agentDeviceId) ?? baseline;
  return {
    agentKind: makerToDbAgentKind(effective.agentKind),
    model: effective.model,
    providerId: effective.providerId,
    effort: effective.effort ?? '',
    fastMode: effective.fastMode,
    runtimeGeneration: control.generation,
    runtimeBaseline: baseline,
    runtimeEffective: effective,
    runtimePending: control.pending && control.pending.profile.agentKind !== 'acp'
      ? { ...control.pending, profile: control.pending.profile }
      : null,
    runtimeBaselineRecoveryPending: false,
    ...(control.lastRouteChange ? { runtimeLastRouteChange: control.lastRouteChange } : {}),
  };
}

export type SessionRuntimeProfilePatch = Partial<
  Pick<SessionRuntimeProfile, 'model' | 'providerId' | 'effort' | 'fastMode'>
>;

export type SessionRuntimeAxisPatch = Pick<
  Partial<SessionRuntimeProfile>,
  'effort' | 'fastMode'
>;

export function mergeSessionRuntimeProfilePatch<T extends SessionRuntimeControlProfile>(
  base: T,
  patch: SessionRuntimeProfilePatch,
): T {
  return {
    ...base,
    ...(patch.model !== undefined ? { model: patch.model } : {}),
    ...(patch.providerId !== undefined ? { providerId: patch.providerId } : {}),
    ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
    ...(patch.fastMode !== undefined ? { fastMode: patch.fastMode } : {}),
  };
}

interface SessionRuntimeControlState {
  generation: number;
  effectiveOverride: SessionRuntimeProfile | null;
  pending: PendingSessionRuntimeMutation | null;
  pendingRouteExplicit: boolean;
  fallbackHop: number;
  visitedRoutes: Set<string>;
  inheritedRouteExclusions?: Set<string>;
  fallbackFailures?: Map<string, RecoveryCandidateReason>;
  failedRoutes: Map<string, number>;
  lastRouteChange: SessionRuntimeRouteChange | null;
}

const states = new Map<string, SessionRuntimeControlState>();
let ownerEpoch = 0;

function routeKey(profile: FallbackRouteIdentity): string {
  return modelGroupCandidateKey({ ...profile, providerId: profile.providerId ?? '' });
}

function stateFor(sessionId: string): SessionRuntimeControlState {
  let state = states.get(sessionId);
  if (!state) {
    state = {
      generation: 0,
      effectiveOverride: null,
      pending: null,
      pendingRouteExplicit: true,
      fallbackHop: 0,
      visitedRoutes: new Set(),
      failedRoutes: new Map(),
      lastRouteChange: null,
    };
    states.set(sessionId, state);
  }
  return state;
}

export function recordSessionRuntimeRouteChange(
  sessionId: string,
  change: {
    at?: string;
    by: SessionRuntimeRouteChangeActor;
    reason?: string | null;
    from: SessionRuntimeRouteEndpoint;
    to: SessionRuntimeRouteEndpoint;
  },
  options?: { force?: boolean },
): SessionRuntimeRouteChange | null {
  const from: SessionRuntimeRouteEndpoint = {
    agentKind: change.from.agentKind,
    model: change.from.model ?? null,
    providerId: change.from.providerId ?? null,
    agentDeviceId: change.from.agentDeviceId ?? null,
  };
  const to: SessionRuntimeRouteEndpoint = {
    agentKind: change.to.agentKind,
    model: change.to.model ?? null,
    providerId: change.to.providerId ?? null,
    agentDeviceId: change.to.agentDeviceId ?? null,
  };
  if (!options?.force && runtimeRouteEndpointsEqual(from, to)) return null;
  const recorded: SessionRuntimeRouteChange = {
    at: change.at ?? new Date().toISOString(),
    by: change.by,
    reason: sanitizeRouteChangeReason(change.reason),
    from,
    to,
  };
  stateFor(sessionId).lastRouteChange = recorded;
  settleCodexSourceDepartures(sessionId, recorded);
  return recorded;
}

interface CodexSourceDepartureState { leftByUser: boolean; count: number; leftAt: number }
const codexSourceDepartures = new Map<string, Map<string, CodexSourceDepartureState>>();
let codexSourceDepartureClock = 0;

function codexSourceDepartureState(sessionId: string, providerId: string): CodexSourceDepartureState {
  const departures = codexSourceDepartures.get(sessionId) ?? new Map<string, CodexSourceDepartureState>();
  const current = departures.get(providerId) ?? { leftByUser: false, count: 0, leftAt: 0 };
  codexSourceDepartures.set(sessionId, departures.set(providerId, current));
  return current;
}

export function readCodexSourceDepartureClock(): number {
  return codexSourceDepartureClock;
}

export function trackCodexSourceDeparture(sessionId: string, providerId: string, sendStartedAt: number): CodexSourceDeparture {
  const current = codexSourceDepartureState(sessionId, providerId);
  const leftDuringSend = current.leftAt > sendStartedAt;
  if (!leftDuringSend) current.leftByUser = false;
  const since = current.count - (leftDuringSend ? 1 : 0);
  return { get leftByUser() { return current.leftByUser; }, get everLeft() { return current.count > since; } };
}

function settleCodexSourceDepartures(sessionId: string, { by, reason, from, to }: SessionRuntimeRouteChange): void {
  const userSwitched = by === 'user' && reason === 'explicit' && (from.agentKind !== to.agentKind
    || from.providerId !== to.providerId || from.agentDeviceId !== to.agentDeviceId);
  const fromProviderId = from.providerId ?? 'openai';
  if (userSwitched && isLocalCodexSource(from, fromProviderId)) codexSourceDepartureState(sessionId, fromProviderId);
  for (const [providerId, departure] of codexSourceDepartures.get(sessionId) ?? []) {
    if (isLocalCodexSource(to, providerId)) departure.leftByUser = false;
    else if (userSwitched) {
      departure.leftByUser = true;
      departure.count += 1;
      departure.leftAt = ++codexSourceDepartureClock;
    }
    else if (isLocalCodexSource(from, providerId)) departure.leftByUser = false;
  }
}

export function getSessionRuntimeGeneration(sessionId: string): number {
  return states.get(sessionId)?.generation ?? 0;
}

export function sessionRuntimeGenerationMatches(
  sessionId: string,
  expectedGeneration: number | undefined,
): boolean {
  return expectedGeneration === undefined || getSessionRuntimeGeneration(sessionId) === expectedGeneration;
}

export function captureSessionRuntimeOverrideCleanup(sessionId: string): (() => void) | undefined {
  const state = states.get(sessionId);
  if (!state?.effectiveOverride || state.pending) return;
  const { generation, effectiveOverride } = state;
  return () => {
    if (states.get(sessionId) !== state || state.generation !== generation
      || state.pending || state.effectiveOverride !== effectiveOverride) return;
    state.effectiveOverride = null;
  };
}

export function recordUserSessionRuntimeMutation(
  sessionId: string,
  options?: { preserveEffective?: boolean },
): number {
  const state = stateFor(sessionId);
  state.generation += 1;
  if (!options?.preserveEffective) state.effectiveOverride = null;
  state.pending = null;
  state.pendingRouteExplicit = true;
  state.fallbackHop = 0;
  resetVisitedRoutes(state);
  return state.generation;
}

export function remapSessionRuntimeProvider(params: {
  sessionId: string;
  fromProviderId: string;
  toProviderId: string;
  expectedOwnerEpoch: string;
  expectedGeneration: number;
  recordRouteChange?: {
    agentKind: EngineKind;
    model: string | null;
    agentDeviceId: string | null;
  };
}): number | null {
  if (!sessionRuntimeControlOwnerEpochMatches(params.expectedOwnerEpoch)) return null;
  const existing = states.get(params.sessionId);
  const generation = existing?.generation ?? 0;
  if (generation !== params.expectedGeneration) return null;
  const state = existing ?? stateFor(params.sessionId);
  const effective = state.effectiveOverride;
  state.generation += 1;
  if (effective?.providerId === params.fromProviderId)
    state.effectiveOverride = { ...effective, providerId: params.toProviderId };
  if (state.pending) {
    state.pending = { ...state.pending, generation: state.generation,
      profile: effective?.providerId === params.fromProviderId && routeKey(state.pending.profile) === routeKey(effective)
        ? { ...state.pending.profile, providerId: params.toProviderId } : state.pending.profile };
  }
  if (params.recordRouteChange && params.fromProviderId !== params.toProviderId) {
    recordSessionRuntimeRouteChange(params.sessionId, {
      by: 'provider-group',
      reason: 'provider-remap',
      from: {
        agentKind: params.recordRouteChange.agentKind,
        model: params.recordRouteChange.model,
        providerId: params.fromProviderId,
        agentDeviceId: params.recordRouteChange.agentDeviceId,
      },
      to: {
        agentKind: params.recordRouteChange.agentKind,
        model: params.recordRouteChange.model,
        providerId: params.toProviderId,
        agentDeviceId: params.recordRouteChange.agentDeviceId,
      },
    });
  }
  return state.generation;
}

export function recordRecoveredSessionRuntimeMutation(
  sessionId: string,
  profile: SessionRuntimeProfile,
): number {
  const state = stateFor(sessionId);
  state.generation += 1;
  state.effectiveOverride = profile;
  state.pending = null;
  state.pendingRouteExplicit = true;
  state.fallbackHop = 0;
  resetVisitedRoutes(state);
  return state.generation;
}

export function recordRecoveredSessionRuntimeAxisMutation(
  sessionId: string,
  profile: SessionRuntimeProfile,
): number {
  const state = stateFor(sessionId);
  state.generation += 1;
  state.effectiveOverride = profile;
  if (state.pending) {
    state.pending = { ...state.pending, generation: state.generation };
  }
  return state.generation;
}

export function recordUserSessionRuntimeAxisMutation(
  sessionId: string,
  patch: SessionRuntimeAxisPatch,
  pendingPatch: SessionRuntimeAxisPatch = patch,
): number {
  const state = stateFor(sessionId);
  state.generation += 1;
  const pending = state.pending;
  state.pending = pending
    ? {
        ...pending,
        generation: state.generation,
        profile: { ...pending.profile, ...pendingPatch },
      }
    : null;
  state.fallbackHop = 0;
  resetVisitedRoutes(state);
  if (state.effectiveOverride) {
    state.effectiveOverride = { ...state.effectiveOverride, ...patch };
  }
  return state.generation;
}

export function acceptSessionRuntimeAxisMutation(params: {
  sessionId: string;
  source: SessionRuntimeMutationSource;
  profile: SessionRuntimeProfile;
  pendingPatch: SessionRuntimeAxisPatch;
}): number {
  const state = stateFor(params.sessionId);
  state.generation += 1;
  state.effectiveOverride = params.profile;
  if (state.pending) {
    state.pending = {
      ...state.pending,
      generation: state.generation,
      profile: { ...state.pending.profile, ...params.pendingPatch },
    };
  }
  if (params.source === 'agent') {
    state.fallbackHop = 0;
    resetVisitedRoutes(state);
  }
  return state.generation;
}

export function deferSessionRuntimeAxisMutation(params: {
  sessionId: string;
  source: SessionRuntimeMutationSource;
  effectiveProfile: SessionRuntimeProfile;
  pendingPatch: SessionRuntimeAxisPatch;
  thinking?: boolean;
}): number {
  const state = stateFor(params.sessionId);
  const hadPendingMutation = state.pending !== null;
  state.generation += 1;
  state.pending = state.pending
    ? {
        ...state.pending,
        generation: state.generation,
        profile: { ...state.pending.profile, ...params.pendingPatch },
        ...(params.thinking !== undefined ? { thinking: params.thinking } : {}),
      }
    : {
        generation: state.generation,
        source: params.source,
        profile: { ...params.effectiveProfile, ...params.pendingPatch },
        ...(params.thinking !== undefined ? { thinking: params.thinking } : {}),
      };
  if (!hadPendingMutation) state.pendingRouteExplicit = false;
  if (params.source === 'agent') {
    state.fallbackHop = 0;
    resetVisitedRoutes(state);
  }
  return state.generation;
}

export function resolveCompatibleSessionRuntimeAxisPatch(params: {
  model: CatalogModel;
  profile: SessionRuntimeProfile;
  patch: SessionRuntimeAxisPatch;
}): SessionRuntimeAxisPatch {
  const axes = resolveSessionRuntimeAxes({
    model: params.model,
    effort:
      params.patch.effort !== undefined
        ? params.patch.effort
        : params.profile.effort,
    fastMode: params.patch.fastMode ?? params.profile.fastMode,
    effortExplicit: false,
    fastExplicit: false,
  });
  if (!axes.ok) return {};
  return {
    ...(params.patch.effort !== undefined ? { effort: axes.effort } : {}),
    ...(params.patch.fastMode !== undefined ? { fastMode: axes.fastMode } : {}),
  };
}

export function acceptSessionRuntimeMutation(params: {
  sessionId: string;
  previousProfile?: FallbackRouteProfile;
  thinking?: boolean;
  routeChangeAttribution?: SessionRuntimeRouteChangeAttribution;
} & (
  | { source: SessionRuntimeMutationSource; profile: SessionRuntimeControlProfile; deferred: boolean }
  | { source: 'fallback'; profile: FallbackRouteProfile; deferred: false }
)): number {
  const state = stateFor(params.sessionId);
  const previousPending = state.pending;
  state.generation += 1;
  const samePendingTarget =
    previousPending != null &&
    previousPending.profile.model === params.profile.model &&
    (previousPending.profile.providerId ?? null) === (params.profile.providerId ?? null);
  const acceptedThinking =
    params.thinking ??
    (params.deferred && samePendingTarget ? previousPending?.thinking : undefined);
  const candidate: FallbackRouteProfile = params.profile;
  const { accountId: _accountId, ...rawProfile } = candidate;
  const profile: SessionRuntimeControlProfile = rawProfile;
  const accepted: PendingSessionRuntimeMutation = {
    generation: state.generation,
    source: params.source,
    profile,
    ...(acceptedThinking !== undefined ? { thinking: acceptedThinking } : {}),
    ...(params.deferred && params.routeChangeAttribution
      ? { routeChangeAttribution: params.routeChangeAttribution }
      : {}),
  };
  state.pending = params.deferred ? accepted : null;
  state.pendingRouteExplicit = true;
  if (!params.deferred) {
    state.effectiveOverride = accepted.profile.agentKind === 'acp' ? null : accepted.profile;
  }
  if (params.source === 'fallback') {
    state.fallbackHop += 1;
    if (params.previousProfile) {
      state.visitedRoutes.add(routeKey(params.previousProfile));
      state.failedRoutes.set(routeKey(params.previousProfile), Date.now());
    }
    state.visitedRoutes.add(routeKey(params.profile));
  } else {
    state.fallbackHop = 0;
    resetVisitedRoutes(state);
  }
  return state.generation;
}

function resetVisitedRoutes(state: SessionRuntimeControlState): void {
  state.visitedRoutes.clear();
  state.inheritedRouteExclusions = undefined;
  state.fallbackFailures = undefined;
}

export function sessionRuntimeInheritedRouteExclusions(sessionId: string): Set<string> {
  return stateFor(sessionId).inheritedRouteExclusions ??= new Set();
}

export function sessionRuntimeFallbackFailures(sessionId: string): Map<string, RecoveryCandidateReason> {
  return stateFor(sessionId).fallbackFailures ??= new Map();
}

export function startSessionRuntimeFallbackTurn(sessionId: string): void {
  const state = states.get(sessionId);
  if (state) resetVisitedRoutes(state);
}

export function recordFailedSessionRuntimeFallbackCandidate(
  sessionId: string,
  expectedGeneration: number,
  profile: FallbackRouteIdentity,
): boolean {
  const state = stateFor(sessionId);
  if (state.generation !== expectedGeneration) return false;
  state.visitedRoutes.add(routeKey(profile));
  state.failedRoutes.set(routeKey(profile), Date.now());
  return true;
}

export function settlePendingSessionRuntimeMutation(
  sessionId: string,
  generation: number,
): boolean {
  const state = stateFor(sessionId);
  const pending = state.pending;
  if (!pending || pending.generation !== generation || state.generation !== generation)
    return false;
  state.pending = null;
  state.pendingRouteExplicit = true;
  state.effectiveOverride = pending.profile.agentKind === 'acp' ? null : pending.profile;
  return true;
}

export function cancelPendingSessionRuntimeMutation(
  sessionId: string,
  generation: number,
): boolean {
  const state = states.get(sessionId);
  const pending = state?.pending;
  if (!state || !pending || pending.generation !== generation || state.generation !== generation) {
    return false;
  }
  state.pending = null;
  state.pendingRouteExplicit = true;
  return true;
}

export function isPendingSessionRuntimeRouteExplicit(
  sessionId: string,
  generation: number,
): boolean {
  const state = states.get(sessionId);
  if (!state?.pending || state.pending.generation !== generation) return true;
  return state.pendingRouteExplicit;
}

export function getPendingSessionRuntimeMutation(
  sessionId: string,
): PendingSessionRuntimeMutation | null {
  return states.get(sessionId)?.pending ?? null;
}

export function applySessionRuntimeOverrideForStart(
  o: { id?: string; agentKind: EngineKind; agentDeviceId?: string | null; model?: string; providerId?: string | null; effort?: Effort; fastMode?: boolean | 'ultrafast' },
  groupDecidesSource: boolean,
): SessionRuntimeProfile | null {
  const runtimeOverride =
    typeof o.id === 'string' ? runtimeOverrideForStart(o.id, o.agentKind, o.agentDeviceId) : null;
  if (runtimeOverride) {
    o.model = runtimeOverride.model;
    if (!groupDecidesSource) o.providerId = runtimeOverride.providerId;
    o.effort = runtimeOverride.effort ?? undefined;
    o.fastMode = runtimeOverride.fastMode;
  }
  return runtimeOverride;
}

export function peekSessionRouteChange(sessionId: string): SessionRuntimeRouteChange | null {
  return states.get(sessionId)?.lastRouteChange ?? null;
}

export function getSessionRuntimeControlSnapshot(sessionId: string): SessionRuntimeControlSnapshot {
  const state = states.get(sessionId);
  if (!state) {
    return {
      generation: 0,
      effectiveOverride: null,
      pending: null,
      fallbackHop: 0,
      visitedRoutes: [],
      coolingRoutes: [],
      lastRouteChange: null,
    };
  }
  const now = Date.now();
  for (const [key, at] of state.failedRoutes) {
    if (now - at >= FAILED_ROUTE_COOLDOWN_MS) state.failedRoutes.delete(key);
  }
  return {
    generation: state.generation,
    effectiveOverride: state.effectiveOverride,
    pending: state.pending,
    fallbackHop: state.fallbackHop,
    visitedRoutes: [...state.visitedRoutes],
    coolingRoutes: [...state.failedRoutes.keys()],
    lastRouteChange: state.lastRouteChange,
  };
}

export function clearSessionRuntimeControlState(sessionId: string): void {
  states.delete(sessionId);
}

export function clearSessionRuntimeRouteChange(sessionId: string): void {
  const state = states.get(sessionId);
  if (state) state.lastRouteChange = null;
}

export function clearAllSessionRuntimeControlStates(): void {
  ownerEpoch += 1;
  states.clear();
  codexSourceDepartures.clear();
}

export function clearOwnerScopedSessionRuntimeSelection(): void {
  clearAllSessionProviders();
  clearAllSessionRuntimeAxes();
  clearAllSessionRuntimeControlStates();
}

export function captureSessionRuntimeControlOwnerEpoch(): string {
  return String(ownerEpoch);
}

export function sessionRuntimeControlOwnerEpochMatches(expected: string): boolean {
  return captureSessionRuntimeControlOwnerEpoch() === expected;
}

const EFFORT_ORDER: readonly Effort[] = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
];

export function resolveCompatibleSessionRuntimeEffort(
  model: CatalogModel,
  requested: Effort | null,
): Effort | null {
  if (model.efforts.length === 0) return null;
  if (requested && model.efforts.includes(requested)) return requested;
  if (model.defaultEffort && model.efforts.includes(model.defaultEffort))
    return model.defaultEffort;
  if (!requested) return model.efforts[0] ?? null;
  const requestedRank = EFFORT_ORDER.indexOf(requested);
  return (
    [...model.efforts].sort(
      (a, b) =>
        Math.abs(EFFORT_ORDER.indexOf(a) - requestedRank) -
        Math.abs(EFFORT_ORDER.indexOf(b) - requestedRank),
    )[0] ?? null
  );
}

export function resolveSessionRuntimeRefreshEffort(params: {
  model: CatalogModel | null;
  storedEffort: Effort | null;
  persistedEffort: Effort | null;
}): Effort | null {
  return params.storedEffort ?? (params.model
    ? resolveCompatibleSessionRuntimeEffort(params.model, params.persistedEffort)
    : params.persistedEffort);
}

export function resolveSessionRuntimeAxes(params: {
  model: CatalogModel;
  effort: Effort | null;
  fastMode: boolean | 'ultrafast';
  effortExplicit: boolean;
  fastExplicit: boolean;
  allowFixedEffortPlaceholder?: boolean;
}):
  | { ok: true; effort: Effort | null; fastMode: boolean | 'ultrafast' }
  | { ok: false; reason: 'effort-unavailable' | 'fast-unavailable' } {
  if (
    params.effortExplicit &&
    params.effort !== null &&
    !params.model.efforts.includes(params.effort) &&
    !(
      params.allowFixedEffortPlaceholder === true &&
      params.model.efforts.length === 0
    )
  ) {
    return { ok: false, reason: 'effort-unavailable' };
  }
  if (params.fastExplicit && params.fastMode && (params.model.supportsFastMode !== true || (params.fastMode === 'ultrafast' && params.model.supportsUltrafastMode !== true))) {
    return { ok: false, reason: 'fast-unavailable' };
  }
  return {
    ok: true,
    effort: resolveCompatibleSessionRuntimeEffort(params.model, params.effort),
    fastMode: params.model.supportsFastMode === true && (params.fastMode !== 'ultrafast' || params.model.supportsUltrafastMode === true) ? params.fastMode : false,
  };
}

export function pickSessionRuntimeFallback(params: {
  providers: readonly ProviderView[];
  current: SessionRuntimeProfile;
  visitedRoutes: readonly string[];
  maxHops: number;
  currentHop: number;
}): SessionRuntimeProfile | null {
  if (params.currentHop >= params.maxHops) return null;
  const visited = new Set(params.visitedRoutes);
  visited.add(routeKey(params.current));
  const rail = connectedProvidersForAgent([...params.providers], params.current.agentKind);
  const candidates: Array<{ providerId: string; model: CatalogModel }> = [];
  const currentProvider = params.providers.find((provider) => provider.id === params.current.providerId);
  const currentModel = currentProvider?.models[params.current.agentKind]?.find(
    (model) => model.id === params.current.model,
  );
  const effectiveWireProtocol = (provider: ProviderView, model: CatalogModel): string =>
    model.route?.wireProtocol ??
    resolveCodexCompatibilityWireProtocol(provider, params.current.agentKind, model) ??
    provider.routing.codex?.wireProtocol ?? 'openai-responses';
  const currentCompatibility = currentProvider && currentModel
    ? effectiveWireProtocol(currentProvider, currentModel)
    : null;
  const compatibleProvider = (provider: ProviderView, model: CatalogModel): boolean =>
    params.current.agentKind !== 'codex' || (
      currentProvider !== undefined && currentModel !== undefined &&
      effectiveWireProtocol(provider, model) === currentCompatibility
    );

  for (const provider of rail) {
    for (const model of provider.models[params.current.agentKind] ?? []) {
      if (
        !isModelSelectableForNewRoute(model, {
          userProvider: provider.source === 'user',
        })
      ) {
        continue;
      }
      if (compatibleProvider(provider, model) && model.id === params.current.model && provider.id !== params.current.providerId) {
        candidates.push({ providerId: provider.id, model });
      }
    }
  }
  for (const provider of rail) {
    for (const model of provider.models[params.current.agentKind] ?? []) {
      if (
        !isModelSelectableForNewRoute(model, {
          userProvider: provider.source === 'user',
        })
      ) {
        continue;
      }
      if (!compatibleProvider(provider, model) || !model.newSessionDefault?.includes(params.current.agentKind)) continue;
      candidates.push({ providerId: provider.id, model });
    }
  }

  for (const candidate of candidates) {
    const key = routeKey({
      agentKind: params.current.agentKind,
      providerId: candidate.providerId,
      model: candidate.model.id,
    });
    if (visited.has(key)) continue;
    const axes = resolveSessionRuntimeAxes({
      model: candidate.model,
      effort: params.current.effort,
      fastMode: params.current.fastMode,
      effortExplicit: false,
      fastExplicit: false,
    });
    if (!axes.ok) continue;
    return {
      agentKind: params.current.agentKind,
      model: candidate.model.id,
      providerId: candidate.providerId,
      effort: axes.effort,
      fastMode: axes.fastMode,
    };
  }
  return null;
}
