import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline';
import { BotRouteWaitingForIdleError, ScheduledModelSelectionBusyError } from './modelSelectionBusyError.js';
import { getSessionRuntimeControlSnapshot } from './sessionRuntimeControl';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { EngineKind } from '@cindy/maker-core';
import { normalizeBotModelChain, type BotModelRoute } from '../../shared/botModelChain.js';
import { isExpandedModelGroupId } from '../../shared/modelGroups.js';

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
  reportSwitch?(sessionId: string, from: RuntimeRoute): Promise<void>;
}

interface BotRouteState {
  chain: BotModelRoute[];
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
}

interface RouteApplyOptions {
  preserveScheduledBaseline: boolean;
}

function configuredKey(state: BotRouteState, chain = state.chain): string {
  return JSON.stringify(state.modelGroupsSignature === undefined
    ? [chain, state.followsCindyDefault === true]
    : [chain.map((route) => (route.modelGroup ? { modelGroup: route.modelGroup } : route)),
      state.followsCindyDefault === true, state.modelGroupsSignature]);
}

const pendingEffortPrefix = 'task-effort:';

function pendingEffortKey(state: BotRouteState, effort: string): string {
  return pendingEffortPrefix + JSON.stringify(effort) + ':' + configuredKey(state);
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
  stage(sessionId: string, route: RuntimeRoute, current: RuntimeRoute): Promise<RuntimeRoute | void>;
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
    const resolved = await deps.stage(sessionId, route, current) ?? route;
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
  withSessionLock?<T>(sessionId: string, run: () => Promise<T>): Promise<T>;
  read(sessionId: string, purpose: 'apply' | 'preview', options?: { ignorePluginImOverride: true }): Promise<BotRouteState | null>;
  apply(sessionId: string, route: RuntimeRoute, current: RuntimeRoute, options?: RouteApplyOptions): Promise<RuntimeRoute | void>;
  readAppliedGroup?(sessionId: string): Promise<{ providerId: string; groupDeviceId: string | null } | null>;
  onSelectionAccepted?(sessionId: string, expectedBaseline?: string | null): Promise<void | boolean>;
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
    const groupId = chain[0]?.modelGroup;
    if (!route || !groupId || !deps.pickModelGroup) return route;
    const savedEffort = isExpandedModelGroupId(groupId) && route.effort === state.current.effort ? route.effort : null;
    const pick = await deps.pickModelGroup(groupId, route, {
      dryRun: !picked,
      ...(state.localOnly ? { localOnly: true } : {}),
      ...(taskEffort ? { context: { effort: taskEffort, taskEffort: true } }
        : savedEffort ? { context: { effort: savedEffort } } : {}),
    });
    if (!pick) return route;
    picked?.(pick);
    return pick.route;
  };
  const resolveConfiguredRoute = async (
    sessionId: string,
    state: BotRouteState,
    previous: string | undefined,
    chain = state.chain,
    picked?: (pick: BotModelGroupPick) => void,
  ) => {
    let taskEffort: string | undefined;
    if (previous?.startsWith(pendingEffortPrefix)) {
      const effort = state.current.effort;
      if (state.acceptsTaskEffort && effort && previous === pendingEffortKey(state, effort)
        && JSON.stringify(chain) === JSON.stringify(state.chain)) taskEffort = effort;
      previous = undefined;
    }
    const route = await withModelGroupPick(configuredRoute(state, previous, chain), chain, state, picked, taskEffort);
    if (!route || state.next || (previous !== undefined && previous !== configuredKey(state))
      || JSON.stringify(chain) !== JSON.stringify(state.chain) || sameRoute(route, state.current)) return route;
    const current = state.current;
    if (route.agentKind !== current.agentKind || route.model !== current.model
      || route.effort !== current.effort || route.fastMode !== current.fastMode) return route;
    const group = await deps.readAppliedGroup?.(sessionId);
    return group && group.providerId === route.providerId && group.groupDeviceId === (route.agentDeviceId ?? null)
      ? current : route;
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
  const reconcile = async (sessionId: string, sessionLockHeld = false): Promise<void> => {
    const epoch = syncOwner();
    const existing = inFlight.get(sessionId);
    if (existing && !sessionLockHeld) return existing;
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
        let previous = parseScheduledModelBaseline(state.scheduledModelBaseline)?.pendingBotProfileVersion
          ? '' : configured.get(sessionId);
        let appliedRouteUnavailable = false;
        if (previous === undefined && deps.applied) {
          try {
            previous = await deps.applied.get(sessionId);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error;
            appliedRouteUnavailable = true;
          }
        }
        if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
        if ((revisions.get(sessionId) ?? 0) !== revision) continue;
        if (!state.chain.length) {
          if (state.hasTaskChoice || previous === key) return;
          throwIpcError('PRECONDITION_FAILED', '请先选择已开启的伙伴模型');
        }
        if (appliedRouteUnavailable) return;
        let modelGroupPick: BotModelGroupPick | undefined;
        const route = await resolveConfiguredRoute(sessionId, state, previous, undefined, (pick) => { modelGroupPick = pick; });
        if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
        if ((revisions.get(sessionId) ?? 0) !== revision) continue;
        if (state.isReadOnlyCopy?.()) return;
        if (!route) {
          configured.set(sessionId, key);
          await deps.applied?.set(sessionId, key).catch(() => {});
          return;
        }
        const current = state.current;
        const needsApply = !sameRoute(route, current) || !!(state.next && !sameRoute(route, state.next));
        try {
          if (needsApply) await deps.apply(sessionId, route, current);
          if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
          if ((revisions.get(sessionId) ?? 0) !== revision) continue;
          if (previous === '') {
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
        modelGroupPick?.commit();
        configured.set(sessionId, key);
        await deps.applied?.set(sessionId, key).catch(() => {});
        if (previous && !previous.startsWith(pendingEffortPrefix) && previous !== key && !sameRoute(route, current)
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
        const route = await resolveConfiguredRoute(sessionId, state, '', undefined, pick => { modelGroupPick = pick; });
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
    async rememberTaskEffort(sessionId: string, effort: string): Promise<void> {
      const epoch = syncOwner();
      const revision = revisions.get(sessionId);
      const cached = configured.get(sessionId);
      if (cached !== undefined && !cached.startsWith(pendingEffortPrefix)) return;
      const state = await deps.read(sessionId, 'apply');
      if (!state?.acceptsTaskEffort || !effort || state.current.effort !== effort || state.hasRuntimeOverride
        || state.scheduledModelBaseline || deps.ownerEpoch() !== epoch) return;
      const previous = cached ?? await deps.applied?.get(sessionId);
      if (previous !== undefined && !previous.startsWith(pendingEffortPrefix)) return;
      if (deps.ownerEpoch() !== epoch || revisions.get(sessionId) !== revision || state.isReadOnlyCopy?.()) return;
      const key = pendingEffortKey(state, effort);
      configured.set(sessionId, key);
      await deps.applied?.set(sessionId, key);
    },
    async acceptTaskChoice(sessionId: string): Promise<void> {
      const epoch = syncOwner();
      const state = await deps.read(sessionId, 'apply');
      if (!state || deps.ownerEpoch() !== epoch) return;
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
      let commitPick: (() => void) | undefined;
      const route = await withModelGroupPick(configuredRoute(state, ''), state.chain, state, (pick) => { commitPick = pick.commit; });
      assertCurrent();
      if (!route || !deps.onSelectionAccepted || state.isReadOnlyCopy?.()) return false;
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
      commitPick?.();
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
      let previous = parseScheduledModelBaseline(state.scheduledModelBaseline)?.pendingBotProfileVersion
        ? '' : configured.get(sessionId);
      if (previous === undefined && deps.applied) {
        try {
          previous = await deps.applied.get(sessionId);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error;
          previous = configuredKey(state);
        }
      }
      const route = await resolveConfiguredRoute(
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
