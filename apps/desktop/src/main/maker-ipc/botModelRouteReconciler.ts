import type { DmThreadPreview } from '../localDb/botDmThreadModelCore.js';
import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline';
import { BotRouteWaitingForIdleError, ScheduledModelSelectionBusyError } from './modelSelectionBusyError.js';
import { getSessionRuntimeControlSnapshot, type SessionRuntimeProfile } from './sessionRuntimeControl';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { EngineKind } from '@cindy/maker-core';
import { normalizeBotModelChain, type BotModelRoute } from '../../shared/botModelChain.js';
import { isExpandedModelGroupId } from '../../shared/modelGroups.js';
import type { IsAwaitingCodexAccount } from '../subscription-accounts/accountServiceError.js';
import { isReadOnlyGroupEngineUnsupported, READ_ONLY_ENGINE_UNSUPPORTED_MESSAGE } from '../../shared/botGroupChat.js';

interface RuntimeRoute {
  agentDeviceId?: string | null;
  agentKind: EngineKind;
  model: string;
  providerId: string | null;
  effort: string | null;
  fastMode: boolean | 'ultrafast';
}

interface BotModelGroupPick {
  accountId?: string;
  route: RuntimeRoute;
  commit(): void;
  bind?(sessionId: string): boolean | void;
  reportSwitch?(sessionId: string, from: RuntimeRoute): Promise<void>;
}

interface BotRouteState {
  chain: BotModelRoute[];
  dmThread?: {
    isIdle(): boolean;
    groupBound: boolean;
    accountId?: string;
    detachGroup?(): void;
  };
  current: RuntimeRoute;
  hasRuntimeOverride: boolean;
  isReadOnlyCopy?: () => boolean;
  hasTaskChoice?: boolean;
  acceptsTaskEffort?: boolean;
  scheduledModelBaseline?: string | null;
  followsCindyDefault?: boolean;
  next?: RuntimeRoute;
  modelGroupsSignature?: string;
  localOnly?: boolean;
  readOnlyProjectLane?: boolean;
}

interface RouteApplyOptions {
  accountId?: string;
  preserveScheduledBaseline?: boolean;
}

interface TopicEffortChange {
  effort: string;
  saveForNextSend(profile: SessionRuntimeProfile): Promise<void>;
}

export function botRouteAcceptsTaskEffort(
  chain: readonly BotModelRoute[],
  pendingModelChoice: string | null | undefined,
): boolean {
  return !pendingModelChoice && chain.length > 0;
}

function configuredKey(state: BotRouteState, chain = state.chain): string {
  return JSON.stringify(state.modelGroupsSignature === undefined
    ? [chain, state.followsCindyDefault === true]
    : [chain.map((route) => (route.modelGroup ? { modelGroup: route.modelGroup } : route)),
      state.followsCindyDefault === true, state.modelGroupsSignature]);
}

const pendingEffortPrefix = 'task-effort:';
const appliedEffortPrefix = 'task-effort-applied:';

function pendingEffortKey(state: BotRouteState, effort: string): string {
  return pendingEffortPrefix + JSON.stringify(effort) + ':' + configuredKey(state);
}

function appliedEffortKeyFor(key: string, effort: string): string {
  return appliedEffortPrefix + JSON.stringify({ effort, key });
}

function appliedEffortKey(state: BotRouteState, effort: string): string {
  return appliedEffortKeyFor(configuredKey(state), effort);
}

function parseAppliedEffortKey(value: string | undefined): { effort: string; key: string } | null {
  if (!value?.startsWith(appliedEffortPrefix)) return null;
  try {
    const parsed = JSON.parse(value.slice(appliedEffortPrefix.length)) as { effort?: unknown; key?: unknown };
    return typeof parsed?.effort === 'string' && typeof parsed?.key === 'string'
      ? { effort: parsed.effort, key: parsed.key } : null;
  } catch {
    return null;
  }
}

function configuredRoute(
  state: BotRouteState,
  previous: string | undefined,
  chain = state.chain,
): RuntimeRoute | null {
  const key = configuredKey(state, chain);
  const isDraftChange = JSON.stringify(chain) !== JSON.stringify(state.chain);
  if (state.dmThread) {
    if (state.dmThread.groupBound && previous === key) return null;
    if (!chain[0]?.modelGroup && state.hasRuntimeOverride && previous === key) return null;
  } else {
    if (!isDraftChange && (previous === undefined || previous === key)
      && (parseScheduledModelBaseline(state.scheduledModelBaseline) || state.hasRuntimeOverride)) return null;
    if (!isDraftChange && previous === configuredKey(state, [])) return null;
    if (!isDraftChange && previous === key) return null;
  }
  const primary = chain[0];
  if (!primary) return null;
  const route: RuntimeRoute = {
    agentKind: primary.harness === 'claude' ? 'claude-code' : primary.harness,
    model: primary.model,
    ...(primary.agentDeviceId ? { agentDeviceId: primary.agentDeviceId } : {}),
    providerId: primary.providerId,
    effort: primary.effort || null,
    fastMode: primary.fastMode,
  };
  if (state.dmThread && !primary.modelGroup && previous === key && !state.scheduledModelBaseline
    && !state.next && sameRouteTarget(route, state.current)) {
    route.fastMode = state.current.fastMode;
  }
  return route;
}

function savedRuntimeRoute(state: BotRouteState): RuntimeRoute | null {
  const baseline = parseScheduledModelBaseline(state.scheduledModelBaseline);
  if (!baseline || baseline.pendingBotProfileVersion) return null;
  const { agentKind, model, providerId, effort, fastMode } = baseline;
  return { agentKind, model, providerId, effort, fastMode,
    ...(state.current.agentDeviceId ? { agentDeviceId: state.current.agentDeviceId } : {}),
  };
}

function sameRouteTarget(a: RuntimeRoute, b: RuntimeRoute): boolean {
  return a.agentKind === b.agentKind && a.model === b.model && a.providerId === b.providerId
    && (a.agentDeviceId ?? null) === (b.agentDeviceId ?? null);
}

function sameRoute(a: RuntimeRoute, b: RuntimeRoute): boolean {
  return sameRouteTarget(a, b) && (a.effort || null) === (b.effort || null) && a.fastMode === b.fastMode;
}

export function createBotModelRouteApplier(deps: {
  stage(sessionId: string, route: RuntimeRoute, current: RuntimeRoute, accountId?: string): Promise<RuntimeRoute | void>;
  isIdle(sessionId: string): boolean;
  applyPendingSwitch(sessionId: string): Promise<void>;
  hasPendingSwitch(sessionId: string): boolean;
  onApplied(sessionId: string): Promise<void>;
}) {
  return async (sessionId: string, route: RuntimeRoute, current: RuntimeRoute, options?: RouteApplyOptions): Promise<RuntimeRoute> => {
    if (current.agentKind === 'acp' && route.agentKind === 'acp'
      && current.providerId === route.providerId
      && (current.agentDeviceId ?? null) === (route.agentDeviceId ?? null)
      && !deps.isIdle(sessionId)) {
      throw new BotRouteWaitingForIdleError(() => deps.isIdle(sessionId));
    }
    const resolved = await deps.stage(sessionId, route, current, options?.accountId) ?? route;
    const attemptedAtIdle = deps.isIdle(sessionId);
    if (attemptedAtIdle) await deps.applyPendingSwitch(sessionId);
    if (deps.hasPendingSwitch(sessionId) || getSessionRuntimeControlSnapshot(sessionId).pending) {
      if (!attemptedAtIdle || !deps.isIdle(sessionId)) {
        throw new BotRouteWaitingForIdleError(() => deps.isIdle(sessionId));
      }
      throw new ScheduledModelSelectionBusyError('Saved companion route is still pending');
    }
    if (!options?.preserveScheduledBaseline) await deps.onApplied(sessionId);
    return resolved;
  };
}

export function createBotModelRouteReconciler(deps: {
  ownerEpoch(): string;
  recordUserChoice?(sessionId: string): Promise<void>;
  withSessionLock?<T>(sessionId: string, run: () => Promise<T>): Promise<T>;
  read(sessionId: string, purpose: 'apply' | 'preview', options?: {
    ignorePluginImOverride?: true;
    threadPreview?: DmThreadPreview;
    followingThreadOnly?: true;
  }): Promise<BotRouteState | null>;
  apply(sessionId: string, route: RuntimeRoute, current: RuntimeRoute, options?: RouteApplyOptions): Promise<RuntimeRoute | void>;
  readAppliedGroup?(sessionId: string): Promise<{ providerId: string; groupDeviceId: string | null } | null>;
  onSelectionAccepted?(sessionId: string, expectedBaseline?: string | null): Promise<void | boolean>;
  isAwaitingCodexAccount?: IsAwaitingCodexAccount;
  applied?: { get(sessionId: string): Promise<string | undefined>; set(sessionId: string, key: string): Promise<void> };
  pickModelGroup?(groupId: string, saved: RuntimeRoute, options: { dryRun: boolean; localOnly?: boolean; context?: { effort: string; taskEffort?: true } }):
    Promise<BotModelGroupPick | null>;
}) {
  let owner: string | undefined;
  const configured = new Map<string, string>();
  const revisions = new Map<string, number>();
  const inFlight = new Map<string, Promise<void>>();
  const withModelGroupPick = async (
    route: RuntimeRoute | null,
    chain: readonly BotModelRoute[],
    state: BotRouteState,
    picked?: (pick: BotModelGroupPick) => void,
    taskEffort?: string,
  ): Promise<RuntimeRoute | null> => {
    const keepTaskEffort = (candidate: RuntimeRoute | null): RuntimeRoute | null => candidate && taskEffort
      && sameRouteTarget(candidate, state.current)
      ? { ...candidate, effort: taskEffort } : candidate;
    const groupId = chain[0]?.modelGroup;
    if (!route || !groupId || !deps.pickModelGroup) return keepTaskEffort(route);
    const sessionEffort = isExpandedModelGroupId(groupId) ? state.current.effort : null;
    const pick = await deps.pickModelGroup(groupId, route, {
      dryRun: !picked,
      ...(state.localOnly ? { localOnly: true } : {}),
      ...(taskEffort ? { context: { effort: taskEffort, taskEffort: true } }
        : sessionEffort ? { context: { effort: sessionEffort } } : {}),
    });
    if (!pick && state.dmThread) {
      if (!picked) return null;
      throwIpcError('MODEL_SELECTION_UNAVAILABLE', '主会话的模型组当前不可用');
    }
    if (!pick) return keepTaskEffort(route);
    picked?.(pick);
    return pick.route;
  };
  const resolveConfiguredRoute = async (
    sessionId: string,
    state: BotRouteState,
    previous: string | undefined,
    chain = state.chain,
    picked?: (pick: BotModelGroupPick) => void,
  ): Promise<{ route: RuntimeRoute | null; keptEffort?: string }> => {
    let taskEffort: string | undefined;
    let keptEffort: string | undefined;
    const chainMatches = JSON.stringify(chain) === JSON.stringify(state.chain);
    if (previous?.startsWith(pendingEffortPrefix)) {
      const effort = state.current.effort;
      if (state.acceptsTaskEffort && effort && previous === pendingEffortKey(state, effort)
        && chainMatches) {
        taskEffort = effort;
        if (state.dmThread && !state.hasRuntimeOverride && !state.scheduledModelBaseline
          && chain[0]?.harness === 'claude' && !chain[0].modelGroup && chain[0].model !== state.current.model) {
          const route = configuredRoute(state, undefined, chain);
          if (route) return { route: { ...route, effort }, keptEffort: effort };
        }
      }
      previous = undefined;
    } else if (previous?.startsWith(appliedEffortPrefix)) {
      const saved = parseAppliedEffortKey(previous);
      if (saved && state.acceptsTaskEffort && !state.hasRuntimeOverride && !state.scheduledModelBaseline
        && state.current.effort && saved.effort === state.current.effort && chainMatches) {
        taskEffort = saved.effort;
        keptEffort = saved.effort;
      }
      previous = saved?.key;
    }
    const route = await withModelGroupPick(configuredRoute(state, previous, chain), chain, state, picked, taskEffort);
    if (!route || state.next || (previous !== undefined && previous !== configuredKey(state))
      || !chainMatches || sameRoute(route, state.current)) return { route, keptEffort };
    const current = state.current;
    if (route.agentKind !== current.agentKind || route.model !== current.model
      || route.effort !== current.effort || route.fastMode !== current.fastMode) return { route, keptEffort };
    const group = await deps.readAppliedGroup?.(sessionId);
    return {
      route: group && group.providerId === route.providerId && group.groupDeviceId === (route.agentDeviceId ?? null)
        ? current : route,
      keptEffort,
    };
  };
  const syncOwner = () => {
    const epoch = deps.ownerEpoch();
    if (owner !== epoch) {
      owner = epoch;
      configured.clear();
      revisions.clear();
      inFlight.clear();
    }
    return epoch;
  };
  const reconcile = async (
    sessionId: string, sessionLockHeld = false, options?: { followingThreadOnly: true; change?: TopicEffortChange },
  ): Promise<void> => {
    const epoch = syncOwner();
    const existing = inFlight.get(sessionId);
    if (existing && !sessionLockHeld) return existing;
    const run = async () => {
      for (;;) {
        const revision = revisions.get(sessionId) ?? 0;
        const state = options ? await deps.read(sessionId, 'apply', { followingThreadOnly: true }) : await deps.read(sessionId, 'apply');
        if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
        if ((revisions.get(sessionId) ?? 0) !== revision) continue;
        if (!state) return;
        if (options?.followingThreadOnly && (!state.dmThread?.isIdle() || state.scheduledModelBaseline
          || state.hasTaskChoice || getSessionRuntimeControlSnapshot(sessionId).pending)) return;
        const key = configuredKey(state);
        const pendingBaseline = parseScheduledModelBaseline(state.scheduledModelBaseline)?.pendingBotProfileVersion;
        let previous = pendingBaseline ? '' : configured.get(sessionId);
        let appliedRouteUnavailable = false;
        if (!pendingBaseline && (previous === undefined || previous === '') && deps.applied) {
          try {
            const applied = await deps.applied.get(sessionId);
            if (previous === undefined) previous = applied;
            else if (previous === '' && applied?.startsWith(appliedEffortPrefix)) {
              const kept = parseAppliedEffortKey(applied);
              if (kept) previous = appliedEffortKeyFor('', kept.effort);
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error;
            if (previous === undefined) appliedRouteUnavailable = true;
          }
        }
        if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
        if ((revisions.get(sessionId) ?? 0) !== revision) continue;
        const previousKey = previous?.startsWith(appliedEffortPrefix) ? parseAppliedEffortKey(previous)?.key : previous;
        if (!state.chain.length) {
          if (state.hasTaskChoice || previousKey === key) return;
          throwIpcError('PRECONDITION_FAILED', '请先选择已开启的伙伴模型');
        }
        if (appliedRouteUnavailable && !state.dmThread) return;
        if (deps.isAwaitingCodexAccount?.(sessionId, state.current)) return;
        let modelGroupPick: BotModelGroupPick | undefined;
        const resolved = await resolveConfiguredRoute(sessionId, state, previous, undefined, (pick) => { modelGroupPick = pick; });
        const route = resolved.route;
        const persistKey = resolved.keptEffort ? appliedEffortKey(state, resolved.keptEffort) : key;
        if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
        if ((revisions.get(sessionId) ?? 0) !== revision) continue;
        if (state.isReadOnlyCopy?.()) return;
        if (state.readOnlyProjectLane && isReadOnlyGroupEngineUnsupported(route ?? state.next ?? state.current)) {
          throwIpcError('UNSUPPORTED_CAPABILITY', `READ_ONLY_ENGINE_UNSUPPORTED: ${READ_ONLY_ENGINE_UNSUPPORTED_MESSAGE}`);
        }
        if (!route) {
          if (state.dmThread && previous === persistKey) return;
          configured.set(sessionId, persistKey);
          await deps.applied?.set(sessionId, persistKey).catch(() => {});
          return;
        }
        const current = state.current;
        const accountId = state.dmThread && !route.agentDeviceId && modelGroupPick?.accountId
          && (route.providerId !== current.providerId || modelGroupPick.accountId !== state.dmThread.accountId)
          ? modelGroupPick.accountId : undefined;
        const needsApply = !!accountId || !sameRoute(route, current) || !!(state.next && !sameRoute(route, state.next));
        try {
          if (state.dmThread && (needsApply || modelGroupPick || state.dmThread.detachGroup) && !state.dmThread.isIdle()) {
            throw new BotRouteWaitingForIdleError(state.dmThread.isIdle);
          }
          const change = options?.change;
          if (change?.effort && state.dmThread && state.acceptsTaskEffort && !state.hasRuntimeOverride
            && !state.chain[0]?.modelGroup && !state.dmThread.detachGroup && !state.next
            && route.agentKind === 'claude-code' && current.agentKind === route.agentKind
            && !route.agentDeviceId && !current.agentDeviceId && route.model !== current.model) {
            await change.saveForNextSend({
              ...route, agentKind: route.agentKind, effort: change.effort as SessionRuntimeProfile['effort'],
            });
            if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
            if ((revisions.get(sessionId) ?? 0) !== revision) throw new ScheduledModelSelectionBusyError('Companion selection changed');
            const pending = pendingEffortKey(state, change.effort);
            await deps.applied?.set(sessionId, pending);
            if (deps.ownerEpoch() === epoch && (revisions.get(sessionId) ?? 0) === revision) configured.set(sessionId, pending);
            return;
          }
          if (accountId) await deps.apply(sessionId, route, current, { accountId });
          else if (needsApply) await deps.apply(sessionId, route, current);
          if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
          if ((revisions.get(sessionId) ?? 0) !== revision) continue;
          if (previousKey === '') {
            const accepted = await deps.onSelectionAccepted?.(sessionId, state.scheduledModelBaseline);
            if (accepted === false) continue;
          }
        } catch (error) {
          if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
          if ((revisions.get(sessionId) ?? 0) !== revision) continue;
          throw error;
        }
        if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
        if ((revisions.get(sessionId) ?? 0) !== revision) continue;
        state.dmThread?.detachGroup?.();
        if (modelGroupPick?.bind?.(sessionId) === false && state.dmThread) {
          throwIpcError('PRECONDITION_FAILED', 'The selected route could not be saved');
        }
        modelGroupPick?.commit();
        configured.set(sessionId, persistKey);
        if (state.dmThread && previous === persistKey) return;
        await deps.applied?.set(sessionId, persistKey).catch(() => {});
        if (previousKey && !previousKey.startsWith(pendingEffortPrefix) && previousKey !== key && !sameRoute(route, current)
          && deps.ownerEpoch() === epoch && (revisions.get(sessionId) ?? 0) === revision) {
          await modelGroupPick?.reportSwitch?.(sessionId, current);
        }
        return;
      }
    };
    if (sessionLockHeld) return run();
    const operation = deps.withSessionLock ? deps.withSessionLock(sessionId, run) : run();
    inFlight.set(sessionId, operation);
    try {
      await operation;
    } finally {
      if (inFlight.get(sessionId) === operation) inFlight.delete(sessionId);
    }
  };
  const invalidate = (sessionId: string): void => {
    syncOwner();
    revisions.set(sessionId, (revisions.get(sessionId) ?? 0) + 1);
    configured.set(sessionId, '');
  };
  return Object.assign(reconcile, {
    invalidate,
    async restorePluginImDefault<T>(sessionId: string, assertLaneCurrent: () => void, clearOverride: () => Promise<T>): Promise<T> {
      const epoch = syncOwner();
      const run = async () => {
        const revision = revisions.get(sessionId) ?? 0;
        const assertCurrent = () => {
          assertLaneCurrent();
          if (deps.ownerEpoch() !== epoch || (revisions.get(sessionId) ?? 0) !== revision) {
            throw new ScheduledModelSelectionBusyError('Companion selection changed while restoring the IM lane model');
          }
        };
        assertCurrent();
        const state = await deps.read(sessionId, 'apply', { ignorePluginImOverride: true });
        assertCurrent();
        if (!state || state.isReadOnlyCopy?.()) throwIpcError('PRECONDITION_FAILED', 'IM_LANE_MODEL_UNAVAILABLE');
        let modelGroupPick: BotModelGroupPick | undefined;
        const { route } = await resolveConfiguredRoute(sessionId, state, '', undefined, pick => { modelGroupPick = pick; });
        assertCurrent();
        if (state.isReadOnlyCopy?.()) throwIpcError('PRECONDITION_FAILED', 'IM_LANE_MODEL_UNAVAILABLE');
        if (!route || route.agentDeviceId) throwIpcError('PRECONDITION_FAILED', 'IM_LANE_REQUIRES_LOCAL_MODEL');
        try {
          if (!sameRoute(route, state.current) || (state.next && !sameRoute(route, state.next))) {
            await deps.apply(sessionId, route, state.current);
            assertCurrent();
          }
          const updated = await clearOverride();
          assertCurrent();
          modelGroupPick?.bind?.(sessionId);
          modelGroupPick?.commit();
          const key = configuredKey(state);
          configured.set(sessionId, key);
          await deps.applied?.set(sessionId, key).catch(() => {});
          return updated;
        } catch (error) {
          if (deps.ownerEpoch() === epoch) invalidate(sessionId);
          throw error;
        }
      };
      return deps.withSessionLock ? deps.withSessionLock(sessionId, run) : run();
    },
    reconcileThreadBeforeAxis: (sessionId: string, change?: TopicEffortChange) => reconcile(sessionId, true, { followingThreadOnly: true, change }),
    async rememberThreadFastMode(sessionId: string, fastMode: RuntimeRoute['fastMode']): Promise<void> {
      const epoch = syncOwner();
      const revision = revisions.get(sessionId);
      const state = await deps.read(sessionId, 'apply', { followingThreadOnly: true });
      if (!state?.dmThread || state.chain[0]?.modelGroup || state.current.fastMode !== fastMode
        || state.hasRuntimeOverride || state.scheduledModelBaseline || deps.ownerEpoch() !== epoch) return;
      const route = configuredRoute(state, undefined);
      if (!route || !sameRouteTarget(route, state.current)) return;
      const previous = configured.get(sessionId) ?? await deps.applied?.get(sessionId);
      if (deps.ownerEpoch() !== epoch || revisions.get(sessionId) !== revision || state.isReadOnlyCopy?.()) return;
      const key = configuredKey(state);
      if ((parseAppliedEffortKey(previous)?.key ?? previous) === key) return;
      const effort = state.current.effort;
      const next = effort && previous === pendingEffortKey(state, effort) ? appliedEffortKey(state, effort) : key;
      configured.set(sessionId, next);
      await deps.applied?.set(sessionId, next);
    },
    async rememberTaskEffort(sessionId: string, effort: string): Promise<void> {
      const epoch = syncOwner();
      const revision = revisions.get(sessionId);
      const cached = configured.get(sessionId);
      const state = await deps.read(sessionId, 'apply');
      if (!state?.acceptsTaskEffort || !effort || state.current.effort !== effort || state.hasRuntimeOverride
        || state.scheduledModelBaseline || deps.ownerEpoch() !== epoch) return;
      const previous = cached ?? await deps.applied?.get(sessionId);
      if (deps.ownerEpoch() !== epoch || revisions.get(sessionId) !== revision || state.isReadOnlyCopy?.()) return;
      const key = previous !== undefined && !previous.startsWith(pendingEffortPrefix)
        ? appliedEffortKeyFor(parseAppliedEffortKey(previous)?.key ?? previous, effort)
        : pendingEffortKey(state, effort);
      configured.set(sessionId, key);
      await deps.applied?.set(sessionId, key);
    },
    async acceptTaskChoice(sessionId: string, source?: 'user'): Promise<void> {
      const epoch = syncOwner();
      if (source === 'user' && deps.recordUserChoice) {
        await deps.recordUserChoice(sessionId);
        if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
      }
      const state = await deps.read(sessionId, 'apply');
      if (!state || state.dmThread || deps.ownerEpoch() !== epoch) return;
      if (!state.chain.length && state.hasTaskChoice && state.next && !sameRoute(state.next, state.current)) return;
      const key = configuredKey(state);
      configured.set(sessionId, key);
      await deps.applied?.set(sessionId, key).catch(() => {});
    },
    async recoverUnavailableBaseline(sessionId: string, expectedBaseline: string): Promise<boolean> {
      const epoch = syncOwner();
      const revision = revisions.get(sessionId) ?? 0;
      const assertCurrent = () => {
        if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
        if ((revisions.get(sessionId) ?? 0) !== revision) {
          throw new ScheduledModelSelectionBusyError('Companion profile changed during baseline recovery');
        }
      };
      const state = await deps.read(sessionId, 'apply');
      assertCurrent();
      if (!state) return false;
      const baseline = parseScheduledModelBaseline(state.scheduledModelBaseline);
      if (state.scheduledModelBaseline !== expectedBaseline || !baseline || baseline.pendingBotProfileVersion) {
        throw new ScheduledModelSelectionBusyError('Scheduled model selection changed before recovery');
      }
      let recoveredPick: BotModelGroupPick | undefined;
      const route = await withModelGroupPick(configuredRoute(state, ''), state.chain, state, (pick) => { recoveredPick = pick; });
      assertCurrent();
      if (!route || !deps.onSelectionAccepted || state.isReadOnlyCopy?.()) return false;
      if (state.readOnlyProjectLane && isReadOnlyGroupEngineUnsupported(route)) return false;
      const key = configuredKey(state);
      const resolved = await deps.apply(sessionId, route, state.current, { preserveScheduledBaseline: true }) ?? route;
      assertCurrent();
      const latest = await deps.read(sessionId, 'apply');
      assertCurrent();
      if (!latest || latest.scheduledModelBaseline !== expectedBaseline || configuredKey(latest) !== key) {
        throw new ScheduledModelSelectionBusyError('Companion selection changed during baseline recovery');
      }
      const directRouteReady = (resolved.providerId === null || latest.current.providerId === resolved.providerId)
        && (latest.current.agentDeviceId ?? null) === (resolved.agentDeviceId ?? null);
      const group = !directRouteReady ? await deps.readAppliedGroup?.(sessionId) : null;
      assertCurrent();
      const groupRouteReady = group != null && group.providerId === route.providerId
        && group.groupDeviceId === (route.agentDeviceId ?? null);
      if (latest.current.agentKind !== resolved.agentKind || latest.current.model !== resolved.model ||
        (!directRouteReady && !groupRouteReady)) {
        throw new ScheduledModelSelectionBusyError('Saved companion route did not become ready');
      }
      if (await deps.onSelectionAccepted(sessionId, expectedBaseline) === false) {
        throw new ScheduledModelSelectionBusyError('Scheduled model selection changed before recovery cleanup');
      }
      assertCurrent();
      recoveredPick?.bind?.(sessionId);
      recoveredPick?.commit();
      configured.set(sessionId, key);
      return true;
    },
    profileChanged(sessionId: string): Promise<void> {
      invalidate(sessionId);
      return reconcile(sessionId);
    },
    async preview(
      sessionId: string,
      draftChain?: BotModelRoute[],
      purpose: 'next-turn' | 'mcp-catalog' = 'next-turn',
      threadPreview?: DmThreadPreview,
    ): Promise<RuntimeRoute | null> {
      const epoch = syncOwner();
      const pending = inFlight.get(sessionId);
      await pending;
      const state = threadPreview && !pending
        ? await deps.read(sessionId, 'preview', { threadPreview })
        : await deps.read(sessionId, 'preview');
      if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
      if (!state) return null;
      if (!state.chain.length) {
        if (state.hasRuntimeOverride) return state.next ?? state.current;
        return purpose === 'mcp-catalog' && state.current.agentKind === 'acp' && !state.current.agentDeviceId
          ? state.current : null;
      }
      const pendingBaseline = parseScheduledModelBaseline(state.scheduledModelBaseline)?.pendingBotProfileVersion;
      let previous = pendingBaseline ? '' : configured.get(sessionId);
      if (!pendingBaseline && (previous === undefined || previous === '') && deps.applied) {
        try {
          const applied = await deps.applied.get(sessionId);
          if (previous === undefined) previous = applied;
          else if (previous === '' && applied?.startsWith(appliedEffortPrefix)) {
            const kept = parseAppliedEffortKey(applied);
            if (kept) previous = appliedEffortKeyFor('', kept.effort);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error;
          if (previous === undefined) previous = configuredKey(state);
        }
      }
      const { route } = await resolveConfiguredRoute(
        sessionId, state,
        previous,
        draftChain && !state.dmThread ? normalizeBotModelChain(draftChain) : undefined,
      );
      if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
      return (
        route ??
        state.next ??
        savedRuntimeRoute(state) ??
        state.current
      );
    },
  });
}
