import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline';
import { BotRouteWaitingForIdleError, ScheduledModelSelectionBusyError } from './modelSelectionBusyError.js';
import { getSessionRuntimeControlSnapshot } from './sessionRuntimeControl';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { EngineKind } from '@cindy/maker-core';
import { normalizeBotModelChain, type BotModelRoute } from '../../shared/botModelChain.js';

interface RuntimeRoute {
  agentDeviceId?: string | null;
  agentKind: EngineKind;
  model: string;
  providerId: string | null;
  effort: string | null;
  fastMode: boolean | 'ultrafast';
}

interface BotRouteState {
  chain: BotModelRoute[];
  current: RuntimeRoute;
  hasRuntimeOverride: boolean;
  isReadOnlyCopy?: () => boolean;
  /** An explicit task selection still has to pass the ordinary send-time validator. */
  hasTaskChoice?: boolean;
  scheduledModelBaseline?: string | null;
  followsCindyDefault?: boolean;
  next?: RuntimeRoute;
  /** The model groups this chain uses, as configured; editing them re-picks like a profile change. */
  modelGroupsSignature?: string;
}

interface RouteApplyOptions {
  preserveScheduledBaseline: boolean;
}

function configuredKey(state: BotRouteState, chain = state.chain): string {
  // Restore defaults is a configuration change even when its routes are equal.
  // Without model groups the key stays exactly as before, so upgrading does not re-apply.
  // A group entry is decided by its group; its saved model is only the fallback. Filling that in
  // (the settings preview saves it right after the group) is the same choice, not one to pick again.
  return JSON.stringify(state.modelGroupsSignature === undefined
    ? [chain, state.followsCindyDefault === true]
    : [chain.map((route) => (route.modelGroup ? { modelGroup: route.modelGroup } : route)),
      state.followsCindyDefault === true, state.modelGroupsSignature]);
}

function configuredRoute(
  state: BotRouteState,
  previous: string | undefined,
  chain = state.chain,
): RuntimeRoute | null {
  const key = configuredKey(state, chain);
  const isDraftChange = JSON.stringify(chain) !== JSON.stringify(state.chain);
  // An automation owns its temporary route until ordinary input restores it.
  // This also applies to companions following Cindy defaults and after restart.
  if (!isDraftChange && parseScheduledModelBaseline(state.scheduledModelBaseline) && (previous === undefined || previous === key)) return null;
  // Following defaults must not undo a working fallback on every send. Only a
  // changed chain or an explicit save should supersede the accepted route.
  if (!isDraftChange && state.hasRuntimeOverride && (previous === undefined || previous === key)) return null;
  // A task choice accepted while discovery had no companion model must survive
  // discovery recovering. Explicit profile saves use the invalidation marker ''.
  if (!isDraftChange && previous === configuredKey(state, [])) return null;
  // The task owns its model: a configuration already applied here is not applied again,
  // so a model picked in the task stands until the teammate's configuration changes.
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
  // ACP stores an absent reasoning level as '', while a pending choice omits it.
  // Both mean no task-level effort; concrete reasoning levels still differ.
  return a.agentKind === b.agentKind && a.model === b.model && a.providerId === b.providerId
    && (a.effort || null) === (b.effort || null) && a.fastMode === b.fastMode && (a.agentDeviceId ?? null) === (b.agentDeviceId ?? null);
}

/** Apply through both runtime switch paths before retiring recovery state. */
export function createBotModelRouteApplier(deps: {
  stage(sessionId: string, route: RuntimeRoute, current: RuntimeRoute): Promise<RuntimeRoute | void>;
  isIdle(sessionId: string): boolean;
  applyPendingSwitch(sessionId: string): Promise<void>;
  hasPendingSwitch(sessionId: string): boolean;
  onApplied(sessionId: string): Promise<void>;
}) {
  return async (sessionId: string, route: RuntimeRoute, current: RuntimeRoute, options?: RouteApplyOptions): Promise<RuntimeRoute> => {
    // A same-plugin model change on the same location goes directly to ACP. Keep the saved choice pending until that prompt is finished.
    if (current.agentKind === 'acp' && route.agentKind === 'acp'
      && current.providerId === route.providerId
      && (current.agentDeviceId ?? null) === (route.agentDeviceId ?? null)
      && !deps.isIdle(sessionId)) {
      throw new BotRouteWaitingForIdleError(() => deps.isIdle(sessionId));
    }
    const resolved = await deps.stage(sessionId, route, current) ?? route;
    const attemptedAtIdle = deps.isIdle(sessionId);
    if (attemptedAtIdle) await deps.applyPendingSwitch(sessionId);
    // Same-Harness choices wait in runtime control, not the Harness registry.
    // Staging alone must not retire the durable recovery marker.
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

/** Apply the permanent profile through ordinary Session model/switch controls.
 * Fallback and Agent choices remain effective until the configured chain changes.
 * Background tasks keep their frozen route; the reader selects canonical tasks only.
 */
export function createBotModelRouteReconciler(deps: {
  ownerEpoch(): string;
  withSessionLock?<T>(sessionId: string, run: () => Promise<T>): Promise<T>;
  read(sessionId: string, purpose: 'apply' | 'preview'): Promise<BotRouteState | null>;
  apply(sessionId: string, route: RuntimeRoute, current: RuntimeRoute, options?: RouteApplyOptions): Promise<RuntimeRoute | void>;
  /** Returns a group only when its committed member matches the actual session route. */
  readAppliedGroup?(sessionId: string): Promise<{ providerId: string; groupDeviceId: string | null } | null>;
  /** An accepted permanent choice supersedes temporary preferences, even without a switch. */
  onSelectionAccepted?(sessionId: string, expectedBaseline?: string | null): Promise<void | boolean>;
  /** Durable record of the configuration last applied to each task, kept across restarts. */
  applied?: { get(sessionId: string): Promise<string | undefined>; set(sessionId: string, key: string): Promise<void> };
  /**
   * The primary entry is a model group: its own rule picks the source (model-groups.md §6.2).
   * null keeps the saved route. `commit` records the pick once the route is actually applied;
   * previews pass dryRun and never commit.
   */
  pickModelGroup?(groupId: string, saved: RuntimeRoute, options: { dryRun: boolean }):
    Promise<{ route: RuntimeRoute; commit(): void } | null>;
}) {
  let owner: string | undefined;
  const configured = new Map<string, string>();
  const revisions = new Map<string, number>();
  const inFlight = new Map<string, Promise<void>>();
  const withModelGroupPick = async (
    route: RuntimeRoute | null,
    chain: readonly BotModelRoute[],
    picked?: (commit: () => void) => void,
  ): Promise<RuntimeRoute | null> => {
    const groupId = chain[0]?.modelGroup;
    if (!route || !groupId || !deps.pickModelGroup) return route;
    const pick = await deps.pickModelGroup(groupId, route, { dryRun: !picked });
    if (!pick) return route;
    picked?.(pick.commit);
    return pick.route;
  };
  const resolveConfiguredRoute = async (
    sessionId: string,
    state: BotRouteState,
    previous: string | undefined,
    chain = state.chain,
    picked?: (commit: () => void) => void,
  ) => {
    const route = await withModelGroupPick(configuredRoute(state, previous, chain), chain, picked);
    // A committed member is the saved group choice in execution, not a model
    // change. Preserve it after failover/reopen; explicit saves and drafts win.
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
          // Paused profiles are absent from the apply reader. Retain the last
          // known chain (or explicit-save marker) so resume can detect changes.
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
          // An explicit task choice is validated/applied by the normal send path.
          // Do not record an empty configuration before that choice actually lands:
          // a rejected or cancelled pick must not authorize the old session route.
          if (state.hasTaskChoice || previous === key) return;
          // Retain the last visible configuration so recovery can detect changes.
          throwIpcError('PRECONDITION_FAILED', '请先选择已开启的伙伴模型');
        }
        if (appliedRouteUnavailable) return;
        let commitPick: (() => void) | undefined;
        const route = await resolveConfiguredRoute(sessionId, state, previous, undefined, (commit) => { commitPick = commit; });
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
          // Only a durable save or profileChanged's explicit marker supersedes the scope.
          // Ordinary IM preparation can switch routes before automation restore.
          if (previous === '') {
            const accepted = await deps.onSelectionAccepted?.(sessionId, state.scheduledModelBaseline);
            if (accepted === false) continue; // A newer durable save won the compare-and-set.
          }
        } catch (error) {
          // A failed obsolete selection must not discard a newer explicit save.
          if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
          if ((revisions.get(sessionId) ?? 0) !== revision) continue;
          throw error;
        }
        if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
        if ((revisions.get(sessionId) ?? 0) !== revision) continue;
        // The group's pick was applied: record it (advances「轮流」, writes「最近的选择」).
        commitPick?.();
        configured.set(sessionId, key);
        await deps.applied?.set(sessionId, key).catch(() => {});
        return;
      }
    };
    // Read inside the ordinary send lock. An already-locked sender must not
    // await an outside reconcile that is itself queued behind this sender.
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
    /** A model chosen in the task itself (composer or an explicit request) stands until the configuration changes. */
    async acceptTaskChoice(sessionId: string): Promise<void> {
      const epoch = syncOwner();
      const state = await deps.read(sessionId, 'apply');
      if (!state || deps.ownerEpoch() !== epoch) return;
      // The runtime control API also calls this after staging. An unapplied
      // choice cannot leave permission to send on the old row if it is cancelled.
      if (!state.chain.length && state.hasTaskChoice && state.next && !sameRoute(state.next, state.current)) return;
      const key = configuredKey(state);
      configured.set(sessionId, key);
      await deps.applied?.set(sessionId, key).catch(() => {});
    },
    /** Called under the send lock only after the frozen route is unavailable.
     * Resolve the real saved profile (including routine/location choices), never
     * the session row that may still contain the automation's temporary route. */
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
      const route = await withModelGroupPick(configuredRoute(state, ''), state.chain, (commit) => { commitPick = commit; });
      assertCurrent();
      if (!route || !deps.onSelectionAccepted || state.isReadOnlyCopy?.()) return false;
      const key = configuredKey(state);
      // Even an equal route must pass validation and the runtime switch boundary.
      // Unconditional onApplied cleanup would race a newer durable recovery record.
      const resolved = await deps.apply(sessionId, route, state.current, { preserveScheduledBaseline: true }) ?? route;
      assertCurrent();
      const latest = await deps.read(sessionId, 'apply');
      assertCurrent();
      if (!latest || latest.scheduledModelBaseline !== expectedBaseline || configuredKey(latest) !== key) {
        throw new ScheduledModelSelectionBusyError('Companion selection changed during baseline recovery');
      }
      const directRouteReady = (resolved.providerId === null || latest.current.providerId === resolved.providerId)
        && (latest.current.agentDeviceId ?? null) === (resolved.agentDeviceId ?? null);
      // applyNow may select a group member after staging returned the group entry.
      // Accept only a binding verified against the actual member, for this saved group.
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
    /** Explicit saves invalidate fallback even before the first send. A newer
     * save during an in-flight switch is reread before this promise settles. */
    profileChanged(sessionId: string): Promise<void> {
      invalidate(sessionId);
      return reconcile(sessionId);
    },
    /** Read-only preview: sharing the send decision must not consume a profile change. */
    async preview(sessionId: string, draftChain?: BotModelRoute[]): Promise<RuntimeRoute | null> {
      const epoch = syncOwner();
      await inFlight.get(sessionId);
      const state = await deps.read(sessionId, 'preview');
      if (deps.ownerEpoch() !== epoch) throw new Error('Bot model route owner changed');
      if (!state?.chain.length) return null;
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
