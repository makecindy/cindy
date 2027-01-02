import { createLogger } from '../logger.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline';
import { BotRouteWaitingForIdleError, ScheduledModelSelectionBusyError } from './modelSelectionBusyError.js';
import { getSessionRuntimeControlSnapshot } from './sessionRuntimeControl';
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
  route: RuntimeRoute;
  commit(): void;
  bind?(sessionId: string): void;
  reportSwitch?(sessionId: string, from: RuntimeRoute): Promise<void>;
}

interface BotRouteState {
  chain: BotModelRoute[];
  current: RuntimeRoute;
  hasRuntimeOverride: boolean;
  isReadOnlyCopy?: () => boolean;
  hasTaskChoice?: boolean;
  acceptsTaskEffort?: boolean;
  inheritedEffort?: string;
  scheduledModelBaseline?: string | null;
  followsCindyDefault?: boolean;
  next?: RuntimeRoute;
  modelGroupsSignature?: string;
  localOnly?: boolean;
  readOnlyProjectLane?: boolean;
}

interface RouteApplyOptions {
  preserveScheduledBaseline?: boolean;
  preserveModelGroupBinding?: boolean;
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
    : [chain.map((route) => (route.modelGroup ? {
        modelGroup: route.modelGroup,
        ...(isExpandedModelGroupId(route.modelGroup) ? { effort: route.effort } : {}),
      } : route)),
      state.followsCindyDefault === true, state.modelGroupsSignature, ...(state.inheritedEffort ? [state.inheritedEffort] : [])]);
}

const pendingEffortPrefix = 'task-effort:';
const appliedEffortPrefix = 'task-effort-applied:';

function pendingEffortKeyFor(key: string, effort: string): string {
  return pendingEffortPrefix + JSON.stringify(effort) + ':' + key;
}

function matchesLegacySourceKey(state: BotRouteState, previous: string, pendingEffort?: string): boolean {
  if (state.inheritedEffort || state.modelGroupsSignature === undefined
    || !isExpandedModelGroupId(state.chain[0]?.modelGroup ?? '')) return false;
  const key = JSON.stringify([
    state.chain.map(route => route.modelGroup ? { modelGroup: route.modelGroup } : route),
    state.followsCindyDefault === true, state.modelGroupsSignature,
  ]);
  return previous === (pendingEffort ? pendingEffortKeyFor(key, pendingEffort) : key);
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
  if (!isDraftChange && parseScheduledModelBaseline(state.scheduledModelBaseline) && (previous === undefined || previous === key)) return null;
  if (!isDraftChange && state.hasRuntimeOverride && (previous === undefined || previous === key)) return null;
  if (!isDraftChange && previous === configuredKey(state, [])) return null;
  if (!isDraftChange && previous === key) return null;
  const primary = chain[0];
  if (!primary) return null;
  return {
    agentKind: primary.harness === 'claude' ? 'claude-code' : primary.harness,
    model: primary.model,
    ...(primary.agentDeviceId ? { agentDeviceId: primary.agentDeviceId } : {}),
    providerId: primary.providerId,
    effort: primary.effort || null,
    fastMode: primary.fastMode,
  };
}

function savedRuntimeRoute(state: BotRouteState): RuntimeRoute | null {
  const baseline = parseScheduledModelBaseline(state.scheduledModelBaseline);
  if (!baseline || baseline.pendingBotProfileVersion) return null;
  const { agentKind, model, providerId, effort, fastMode } = baseline;
  return { agentKind, model, providerId, effort, fastMode,
    ...(state.current.agentDeviceId ? { agentDeviceId: state.current.agentDeviceId } : {}),
  };
}

function sameRoute(a: RuntimeRoute, b: RuntimeRoute): boolean {
  return a.agentKind === b.agentKind && a.model === b.model && a.providerId === b.providerId
    && (a.effort || null) === (b.effort || null) && a.fastMode === b.fastMode && (a.agentDeviceId ?? null) === (b.agentDeviceId ?? null);
}

export function createBotModelRouteApplier(deps: {
  stage(sessionId: string, route: RuntimeRoute, current: RuntimeRoute, options?: RouteApplyOptions): Promise<RuntimeRoute | void>;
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
    const resolved = await (options ? deps.stage(sessionId, route, current, options) : deps.stage(sessionId, route, current)) ?? route;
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

type ConflictRememberDecision = 'persisted' | 'memory-only' | 'skip';

export function createBotModelRouteReconciler(deps: {
  ownerEpoch(): string;
  withSessionLock?<T>(sessionId: string, run: () => Promise<T>): Promise<T>;
  read(sessionId: string, purpose: 'apply' | 'preview', options?: { ignorePluginImOverride: true }): Promise<BotRouteState | null>;
  apply(sessionId: string, route: RuntimeRoute, current: RuntimeRoute, options?: RouteApplyOptions): Promise<RuntimeRoute | void>;
  readAppliedGroup?(sessionId: string): Promise<{ providerId: string; groupDeviceId: string | null } | null>;
  onSelectionAccepted?(sessionId: string, expectedBaseline?: string | null): Promise<void | boolean>;
  beforeRememberConflict?(sessionId: string): Promise<ConflictRememberDecision> | ConflictRememberDecision;
  isAwaitingCodexAccount?: IsAwaitingCodexAccount;
  applied?: { get(sessionId: string): Promise<string | undefined>; set(sessionId: string, key: string): Promise<void> };
  pickModelGroup?(groupId: string, saved: RuntimeRoute, options: { dryRun: boolean; localOnly?: boolean; context?: { effort: string; taskEffort?: true } }):
    Promise<BotModelGroupPick | null>;
}) {
  let owner: string | undefined;
  const configured = new Map<string, { key: string; memoryOnly?: boolean }>();
  const log = createLogger('bot-model-route');
  let nextWriteWarningAt = 0;
  const warnWriteFailure = (error: unknown) => {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'OWNER_CHANGED' || code === 'ABORT_ERR' || code === 'ECANCELED' ||
        (error instanceof Error && error.name === 'AbortError')) return;
    const now = Date.now();
    if (now < nextWriteWarningAt) return;
    nextWriteWarningAt = now + 60_000;
    log.warn('bot route marker write failed', {
      code: ['ENOSPC', 'EACCES', 'EPERM', 'EIO', 'EROFS', 'EAGAIN', 'EDQUOT'].includes(code ?? '') ? code : 'UNKNOWN',
    });
  };
  const saveAppliedRoute = async (sessionId: string, key: string) => {
    try {
      await deps.applied?.set(sessionId, key);
    } catch (error) {
      warnWriteFailure(error);
    }
  };
  const rememberConfiguredRoute = async (sessionId: string, key: string, persistKey = key) => {
    const cached = configured.get(sessionId);
    if (cached?.memoryOnly && (parseAppliedEffortKey(cached.key)?.key ?? cached.key) === key) return;
    configured.set(sessionId, { key: persistKey });
    await saveAppliedRoute(sessionId, persistKey);
  };
  const revisions = new Map<string, number>();
  const inFlight = new Map<string, Promise<void>>();
  const inFlightCanRememberConflict = new WeakSet<Promise<void>>();
  const withModelGroupPick = async (
    route: RuntimeRoute | null,
    chain: readonly BotModelRoute[],
    state: BotRouteState,
    picked?: (pick: BotModelGroupPick) => void,
    { taskEffort, keepSessionEffort }: { taskEffort?: string; keepSessionEffort?: boolean } = {},
  ): Promise<RuntimeRoute | null> => {
    const keepTaskEffort = (candidate: RuntimeRoute | null): RuntimeRoute | null => candidate && taskEffort
      && candidate.agentKind === state.current.agentKind && candidate.model === state.current.model
      && candidate.providerId === state.current.providerId
      && (candidate.agentDeviceId ?? null) === (state.current.agentDeviceId ?? null)
      ? { ...candidate, effort: taskEffort } : candidate;
    const groupId = chain[0]?.modelGroup;
    if (!route || !groupId || !deps.pickModelGroup) return keepTaskEffort(route);
    const sourceEffort = keepSessionEffort && route.agentKind === state.current.agentKind && route.model === state.current.model
      ? state.current.effort : route.effort;
    const sessionEffort = state.inheritedEffort ?? (isExpandedModelGroupId(groupId) ? sourceEffort : null);
    const pick = await deps.pickModelGroup(groupId, route, {
      dryRun: !picked,
      ...(state.localOnly ? { localOnly: true } : {}),
      ...(taskEffort ? { context: { effort: taskEffort, taskEffort: true } }
        : sessionEffort ? { context: { effort: sessionEffort } } : {}),
    });
    if (!pick) throwIpcError('PRECONDITION_FAILED', '伙伴的智能路由暂时没有可用来源，请检查路由中的模型和连接');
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
    let keepSessionEffort = previous === undefined && chainMatches;
    if (previous?.startsWith(pendingEffortPrefix)) {
      const effort = state.current.effort;
      if (state.acceptsTaskEffort && effort && chainMatches && (previous === pendingEffortKeyFor(configuredKey(state), effort)
        || matchesLegacySourceKey(state, previous, effort))) taskEffort = effort;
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
    const candidate = configuredRoute(state, previous, chain);
    if (candidate && previous && chainMatches && matchesLegacySourceKey(state, previous)) keepSessionEffort = true;
    const route = await withModelGroupPick(candidate, chain, state, picked, { taskEffort, keepSessionEffort });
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
    sessionId: string,
    sessionLockHeld = false,
    rememberConflict = true,
  ): Promise<void> => {
    let epoch = syncOwner();
    while (!sessionLockHeld) {
      const existing = inFlight.get(sessionId);
      if (!existing) break;
      if (!rememberConflict || inFlightCanRememberConflict.has(existing)) return existing;
      await existing.catch(() => undefined);
      epoch = syncOwner();
    }
    const run = async () => {
      for (;;) {
        const revision = revisions.get(sessionId) ?? 0;
        const state = await deps.read(sessionId, 'apply');
        if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
        if ((revisions.get(sessionId) ?? 0) !== revision) continue;
        if (!state) {
          return;
        }
        const key = configuredKey(state);
        const pendingBaseline = parseScheduledModelBaseline(state.scheduledModelBaseline)?.pendingBotProfileVersion;
        let previous = pendingBaseline ? '' : configured.get(sessionId)?.key;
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
        if (appliedRouteUnavailable || deps.isAwaitingCodexAccount?.(sessionId, state.current)) return;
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
          return rememberConfiguredRoute(sessionId, key, persistKey);
        }
        const current = state.current;
        const modelGroupRoute = Boolean(modelGroupPick || state.chain[0]?.modelGroup);
        const needsApply = !sameRoute(route, current) || !!(state.next && !sameRoute(route, state.next));
        try {
          if (needsApply) {
            await (modelGroupRoute
              ? deps.apply(sessionId, route, current, { preserveModelGroupBinding: true })
              : deps.apply(sessionId, route, current));
          }
          if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
          if ((revisions.get(sessionId) ?? 0) !== revision) continue;
          if (previousKey === '') {
            const accepted = await deps.onSelectionAccepted?.(sessionId, state.scheduledModelBaseline);
            if (accepted === false) continue;
          }
        } catch (error) {
          if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
          if ((revisions.get(sessionId) ?? 0) !== revision) continue;
          if (rememberConflict && !modelGroupPick && !state.hasTaskChoice && !state.chain[0]?.modelGroup &&
              !pendingBaseline &&
              isIpcError(error) && error.code === 'MODEL_SELECTION_UNAVAILABLE' &&
              'reason' in error && error.reason === 'BOUND_CODEX_SUBSCRIPTION') {
            let decision: ConflictRememberDecision = 'persisted';
            if (deps.beforeRememberConflict) {
              try {
                decision = await deps.beforeRememberConflict(sessionId);
              } catch (barrierError) {
                warnWriteFailure(barrierError);
                decision = 'memory-only';
              }
            }
            if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
            if ((revisions.get(sessionId) ?? 0) !== revision) continue;
            if (decision !== 'skip') {
              configured.set(sessionId, { key: persistKey, memoryOnly: decision === 'memory-only' });
              if (decision === 'persisted') await saveAppliedRoute(sessionId, persistKey);
            }
          }
          throw error;
        }
        if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
        if ((revisions.get(sessionId) ?? 0) !== revision) continue;
        modelGroupPick?.bind?.(sessionId);
        modelGroupPick?.commit();
        configured.set(sessionId, { key: persistKey });
        await saveAppliedRoute(sessionId, persistKey);
        if (previousKey && !previousKey.startsWith(pendingEffortPrefix) && previousKey !== key && !sameRoute(route, current)
          && deps.ownerEpoch() === epoch && (revisions.get(sessionId) ?? 0) === revision) {
          await modelGroupPick?.reportSwitch?.(sessionId, current);
        }
        return;
      }
    };
    if (sessionLockHeld) return run();
    const raw = deps.withSessionLock ? deps.withSessionLock(sessionId, run) : run();
    const operation: Promise<void> = raw.finally(() => {
      if (inFlight.get(sessionId) === operation) inFlight.delete(sessionId);
    });
    inFlight.set(sessionId, operation);
    if (rememberConflict) inFlightCanRememberConflict.add(operation);
    return operation;
  };
  const invalidate = (sessionId: string): void => {
    syncOwner();
    revisions.set(sessionId, (revisions.get(sessionId) ?? 0) + 1);
    configured.set(sessionId, { key: '' });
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
            await (modelGroupPick || state.chain[0]?.modelGroup
              ? deps.apply(sessionId, route, state.current, { preserveModelGroupBinding: true })
              : deps.apply(sessionId, route, state.current));
            assertCurrent();
          }
          const updated = await clearOverride();
          assertCurrent();
          modelGroupPick?.bind?.(sessionId);
          modelGroupPick?.commit();
          const key = configuredKey(state);
          configured.set(sessionId, { key });
          await saveAppliedRoute(sessionId, key);
          return updated;
        } catch (error) {
          if (deps.ownerEpoch() === epoch) invalidate(sessionId);
          throw error;
        }
      };
      return deps.withSessionLock ? deps.withSessionLock(sessionId, run) : run();
    },
    async rememberTaskEffort(sessionId: string, effort: string): Promise<void> {
      const epoch = syncOwner();
      const revision = revisions.get(sessionId);
      const cached = configured.get(sessionId);
      const state = await deps.read(sessionId, 'apply');
      if (!state?.acceptsTaskEffort || !effort || state.current.effort !== effort || state.hasRuntimeOverride
        || state.scheduledModelBaseline || deps.ownerEpoch() !== epoch) return;
      const previous = cached?.key ?? await deps.applied?.get(sessionId);
      if (deps.ownerEpoch() !== epoch || revisions.get(sessionId) !== revision || configured.get(sessionId) !== cached
        || state.isReadOnlyCopy?.()) return;
      const key = previous !== undefined && !previous.startsWith(pendingEffortPrefix)
        ? appliedEffortKeyFor(parseAppliedEffortKey(previous)?.key ?? previous, effort)
        : pendingEffortKeyFor(configuredKey(state), effort);
      configured.set(sessionId, { key, memoryOnly: cached?.memoryOnly });
      if (!cached?.memoryOnly) await deps.applied?.set(sessionId, key);
    },
    async acceptTaskChoice(sessionId: string): Promise<void> {
      const epoch = syncOwner();
      const state = await deps.read(sessionId, 'apply');
      if (!state || deps.ownerEpoch() !== epoch) return;
      if (!state.chain.length && state.hasTaskChoice && state.next && !sameRoute(state.next, state.current)) return;
      await rememberConfiguredRoute(sessionId, configuredKey(state));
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
      let modelGroupPick: BotModelGroupPick | undefined;
      const route = await withModelGroupPick(configuredRoute(state, ''), state.chain, state, (pick) => { modelGroupPick = pick; });
      assertCurrent();
      if (!route || !deps.onSelectionAccepted || state.isReadOnlyCopy?.()) return false;
      if (state.readOnlyProjectLane && isReadOnlyGroupEngineUnsupported(route)) return false;
      const key = configuredKey(state);
      const resolved = await deps.apply(sessionId, route, state.current, {
        preserveScheduledBaseline: true,
        ...(modelGroupPick || state.chain[0]?.modelGroup ? { preserveModelGroupBinding: true } : {}),
      }) ?? route;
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
      modelGroupPick?.bind?.(sessionId);
      modelGroupPick?.commit();
      configured.set(sessionId, { key });
      return true;
    },
    profileChanged(sessionId: string): Promise<void> {
      invalidate(sessionId);
      return reconcile(sessionId, false, false);
    },
    async preview(
      sessionId: string,
      draftChain?: BotModelRoute[],
      purpose: 'next-turn' | 'mcp-catalog' = 'next-turn',
    ): Promise<RuntimeRoute | null> {
      const epoch = syncOwner();
      await inFlight.get(sessionId);
      const state = await deps.read(sessionId, 'preview');
      if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
      if (!state) return null;
      if (!state.chain.length) {
        if (state.hasRuntimeOverride) return state.next ?? state.current;
        return purpose === 'mcp-catalog' && state.current.agentKind === 'acp' && !state.current.agentDeviceId
          ? state.current : null;
      }
      const pendingBaseline = parseScheduledModelBaseline(state.scheduledModelBaseline)?.pendingBotProfileVersion;
      let previous = pendingBaseline ? '' : configured.get(sessionId)?.key;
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
        draftChain ? normalizeBotModelChain(draftChain) : undefined,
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
