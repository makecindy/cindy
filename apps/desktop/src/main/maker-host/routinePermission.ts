import type { EngineKind, PermissionMode, Session } from '@cindy/maker-core';

function permissionMode(mode: unknown): PermissionMode | null {
  if (
    mode === 'ask' ||
    mode === 'default' ||
    mode === 'acceptEdits' ||
    mode === 'plan' ||
    mode === 'auto' ||
    mode === 'bypassPermissions'
  )
    return mode;
  return null;
}

type RoutineLiveSession = Partial<
  Pick<Session, 'stablePermissionModeState' | 'stablePlanModeState' | 'getPlanMode' | 'isTurnRunning'>
>;

export function effectiveRoutineLivePlanMode(
  live: RoutineLiveSession | undefined,
): boolean | null {
  if (!live) return null;
  const plan = live.stablePlanModeState;
  if (!plan) return null;
  if (plan.enabled) return true;
  if (
    typeof live.getPlanMode === 'function' &&
    live.isTurnRunning?.({ excludeSendReservation: true }) !== true
  ) {
    if (live.getPlanMode() === true) return true;
  }
  return false;
}

export function routinePermissionSnapshot(
  live: RoutineLiveSession | undefined,
  stored: { permissionMode: unknown; planModeEnabled: unknown } | null,
): { permissionMode: PermissionMode; planMode: boolean } | null {
  if (!stored || typeof stored.planModeEnabled !== 'boolean') return null;
  const mode = permissionMode(stored.permissionMode);
  if (!mode) return null;
  if (live) {
    const stable = live.stablePermissionModeState;
    if (!stable || stable.mode !== mode) return null;
    const planEnabled = effectiveRoutineLivePlanMode(live);
    if (planEnabled === null || planEnabled !== stored.planModeEnabled) return null;
  }
  return { permissionMode: mode, planMode: stored.planModeEnabled };
}

export function beforeQueuedSwitchPermissions(
  live: Session | undefined,
  stored: Parameters<typeof routinePermissionSnapshot>[1],
  target: EngineKind,
): ReturnType<typeof routinePermissionSnapshot> {
  if (live?.agentKind !== 'pi' || target === 'pi') return routinePermissionSnapshot(live, stored);
  const selected = live.getPlanMode();
  if (selected !== stored?.planModeEnabled || live.isTurnRunning()) return null;
  const execution = live.stablePlanModeState;
  if (execution?.enabled === true && selected === false && live.hasCompletedPiPlanTurn) {
    const saved = routinePermissionSnapshot(undefined, stored);
    return saved && live.stablePermissionModeState?.mode === saved.permissionMode ? saved : null;
  }
  return routinePermissionSnapshot(live, stored);
}

export interface SettledRoutinePermissionMismatch {
  saved: { permissionMode: PermissionMode; planMode: boolean };
  running: { permissionMode: PermissionMode; planMode: boolean };
}

export function settledRoutinePermissionMismatch(
  live: RoutineLiveSession,
  stored: { permissionMode: unknown; planModeEnabled: unknown } | null,
): SettledRoutinePermissionMismatch | null {
  const saved = routinePermissionSnapshot(undefined, stored);
  const runningMode = permissionMode(live.stablePermissionModeState?.mode);
  const runningPlan = effectiveRoutineLivePlanMode(live);
  if (!saved || !runningMode || typeof runningPlan !== 'boolean') return null;
  if (runningMode === saved.permissionMode && runningPlan === saved.planMode) return null;
  return { saved, running: { permissionMode: runningMode, planMode: runningPlan } };
}
