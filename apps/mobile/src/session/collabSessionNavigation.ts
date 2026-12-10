import { parseSourceSessionTarget } from "@cindy/maker-shared/message-source";
import type { OrcaTeamWorker } from "@cindy/maker-shared/orca-team";
import { recentTaskKey } from "@/session/recentTasks";

export const SESSION_ROUTE_NAME = "sessions/[sessionId]";

export interface CollabSessionTarget {
  deviceId: string;
  deviceName: string;
  sessionId: string;
}

export function resolveOrcaSourceSessionTarget(
  originSessionId: string,
  leadDeviceId: string,
  workers: readonly Pick<OrcaTeamWorker, "sessionId" | "executionDevice">[],
): ReturnType<typeof parseSourceSessionTarget> {
  const target = parseSourceSessionTarget(originSessionId);
  if (!target || (target.deviceId && target.deviceId !== leadDeviceId)) return target;

  const execution = workers.find((worker) => worker.sessionId === target.sessionId)?.executionDevice;
  return execution ? { deviceId: execution.deviceId, sessionId: execution.remoteSessionId } : target;
}

export interface CollabSessionRouteLike {
  key?: unknown;
  name?: unknown;
  params?: unknown;
  state?: CollabSessionStateLike;
}

export interface CollabSessionStateLike {
  routes?: readonly CollabSessionRouteLike[];
  state?: CollabSessionStateLike;
}

export interface CollabSessionNavigator {
  getState(): CollabSessionStateLike | undefined;
  push(target: CollabSessionTarget): void;
  dismissTo(target: CollabSessionTarget): void;
}

export type CollabSessionNavigationPlan = "noop" | "popTo" | "push";

const isTargetRoute = (
  route: CollabSessionRouteLike,
  target: CollabSessionTarget,
): boolean => {
  if (route.name !== SESSION_ROUTE_NAME) return false;
  const params = (route.params ?? {}) as {
    deviceId?: unknown;
    sessionId?: unknown;
  };
  return recentTaskKey(params) === recentTaskKey(target);
};

export function findStackedSessionRoute(
  state: CollabSessionStateLike | undefined | null,
  target: CollabSessionTarget,
): boolean {
  for (const route of state?.routes ?? []) {
    if (isTargetRoute(route, target)) return true;
    if (findStackedSessionRoute(route.state, target)) return true;
  }
  return false;
}

export function planCollabSessionNavigation(
  state: CollabSessionStateLike | undefined | null,
  target: CollabSessionTarget,
  currentSessionId: string,
): CollabSessionNavigationPlan {
  if (
    !target.deviceId ||
    !target.sessionId ||
    target.sessionId === currentSessionId
  )
    return "noop";
  return findStackedSessionRoute(state, target) ? "popTo" : "push";
}

export function navigateToCollabSession(
  navigator: CollabSessionNavigator,
  target: CollabSessionTarget,
  currentSessionId: string,
): CollabSessionNavigationPlan {
  const plan = planCollabSessionNavigation(
    navigator.getState(),
    target,
    currentSessionId,
  );
  if (plan === "popTo") navigator.dismissTo(target);
  else if (plan === "push") navigator.push(target);
  return plan;
}
