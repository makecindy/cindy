import { useSyncExternalStore } from 'react';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { resolveSessionViewDeviceId } from '@/features/device-link/sessionViewOrigin';
import { sessionsStore } from '@/lib/sessionsStore';

export type ProjectFocusOptions =
  | { sessionId: string; deviceId?: string; onlyIfVisible?: never }
  | { sessionId?: never; deviceId?: never; onlyIfVisible?: boolean };

type PendingFocus = ProjectFocusOptions & {
  workingDir: string;
  nonce: number;
};

let pending: PendingFocus | null = null;
let nextNonce = 1;
const listeners = new Set<() => void>();

let pendingImplicitSession: { nonce: number; sessionId: string } | null = null;
let stopImplicitWatch: (() => void) | null = null;

function emit(): void {
  for (const l of listeners) l();
}

function stopWatchingImplicitSession(): void {
  stopImplicitWatch?.();
  stopImplicitWatch = null;
}

function clearPending(): void {
  pending = null;
  pendingImplicitSession = null;
  stopWatchingImplicitSession();
}

function resolveImplicitSessionDeviceId(sessionId: string): string | undefined {
  return resolveSessionViewDeviceId({
    sessionId,
    rawRouteDeviceId: null,
    hasLocalSession: sessionsStore.findById(sessionId) !== null,
    remoteSessions: remoteProjectsStore.getVisibleMergedRemoteSessions(),
  });
}

function rebuildPendingSession(
  focus: PendingFocus & { sessionId: string },
  deviceId: string | undefined,
): PendingFocus {
  return {
    sessionId: focus.sessionId,
    ...(deviceId === undefined ? {} : { deviceId }),
    workingDir: focus.workingDir,
    nonce: focus.nonce,
  };
}

function watchImplicitSession(nonce: number, sessionId: string): void {
  pendingImplicitSession = { nonce, sessionId };
  stopWatchingImplicitSession();
  const refresh = (): void => {
    if (!pendingImplicitSession || pendingImplicitSession.nonce !== nonce) return;
    if (!pending || pending.nonce !== nonce || pending.sessionId !== sessionId) {
      pendingImplicitSession = null;
      stopWatchingImplicitSession();
      return;
    }
    const hasLocalSession = sessionsStore.findById(sessionId) !== null;
    const deviceId = resolveImplicitSessionDeviceId(sessionId);
    const changed = (pending.deviceId ?? undefined) !== deviceId;
    if (changed) pending = rebuildPendingSession(pending, deviceId);
    if (hasLocalSession) {
      pendingImplicitSession = null;
      stopWatchingImplicitSession();
    }
    if (changed) emit();
  };
  const unsubscribeRemote = typeof remoteProjectsStore.subscribe === 'function'
    ? remoteProjectsStore.subscribe(refresh)
    : () => {};
  const unsubscribeLocal = typeof sessionsStore.subscribe === 'function'
    ? sessionsStore.subscribe(refresh)
    : () => {};
  stopImplicitWatch = () => {
    unsubscribeRemote();
    unsubscribeLocal();
  };
}

export function requestProjectFocus(workingDir: string, options?: ProjectFocusOptions): void {
  if (!workingDir && !options?.sessionId) return;
  const rawDeviceId = options?.deviceId;
  const sessionId = options?.sessionId;
  let deviceId: string | undefined;
  let watchImplicit = false;
  if (rawDeviceId === 'local') {
    deviceId = undefined;
  } else if (rawDeviceId !== undefined) {
    deviceId = rawDeviceId;
  } else if (sessionId !== undefined) {
    deviceId = resolveImplicitSessionDeviceId(sessionId);
    watchImplicit = sessionsStore.findById(sessionId) === null;
  }
  const focus: ProjectFocusOptions = sessionId !== undefined
    ? { sessionId, ...(deviceId === undefined ? {} : { deviceId }) }
    : { ...(options?.onlyIfVisible === undefined ? {} : { onlyIfVisible: options.onlyIfVisible }) };
  pending = { ...focus, workingDir, nonce: nextNonce++ };
  if (watchImplicit && sessionId !== undefined) {
    watchImplicitSession(pending.nonce, sessionId);
  } else {
    pendingImplicitSession = null;
    stopWatchingImplicitSession();
  }
  emit();
}

export function consumePendingProjectFocus(): void {
  if (!pending) return;
  clearPending();
  emit();
}

export function getPendingProjectFocus(): PendingFocus | null {
  return pending;
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function usePendingProjectFocus(): PendingFocus | null {
  return useSyncExternalStore(subscribe, getPendingProjectFocus, getPendingProjectFocus);
}

const RESERVED_SESSION_ROUTE_SEGMENTS = new Set(['boot', 'new', 'new-dialogue', 'scheduled', 'files']);

export interface OrdinarySessionRouteTarget {
  sessionId: string;
  deviceId?: string;
}

function decodeRouteSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function ordinarySessionTargetFromRoute(committedPath: string): OrdinarySessionRouteTarget | null {
  const url = new URL(committedPath, 'https://cindy.invalid');
  const match = /^\/cc-agent\/(?:orca\/)?([^/]+)\/?$/.exec(url.pathname);
  if (!match?.[1]) return null;
  const leaderId = decodeRouteSegment(match[1]);
  if (!leaderId || RESERVED_SESSION_ROUTE_SEGMENTS.has(leaderId)) return null;
  const sessionId = leaderId;
  const rawDevice = url.searchParams.get('device');
  const deviceId = resolveSessionViewDeviceId({
    sessionId,
    rawRouteDeviceId: rawDevice,
    hasLocalSession: sessionsStore.findById(sessionId) !== null,
    remoteSessions: remoteProjectsStore.getVisibleMergedRemoteSessions(),
  });
  return deviceId === undefined ? { sessionId } : { sessionId, deviceId };
}

export function pendingFocusMatchesSession(
  focus: { sessionId?: string; deviceId?: string } | null | undefined,
  session: { id: string; deviceLinkDeviceId?: string | null },
): boolean {
  if (!focus?.sessionId) return false;
  return session.id === focus.sessionId
    && (session.deviceLinkDeviceId ?? undefined) === (focus.deviceId ?? undefined);
}

function isSessionOnlyPending(focus: PendingFocus | null): focus is PendingFocus & { sessionId: string } {
  return Boolean(focus && focus.sessionId && !focus.workingDir);
}

export function cancelSupersededSessionLocate(committedPath: string): void {
  if (!isSessionOnlyPending(pending)) return;
  const target = ordinarySessionTargetFromRoute(committedPath);
  if (!target) {
    clearPending();
    emit();
    return;
  }
  if (target.sessionId !== pending.sessionId
    || (target.deviceId ?? undefined) !== (pending.deviceId ?? undefined)) {
    clearPending();
    emit();
  }
}

export function locateDirectSessionRoute(committedPath: string): void {
  if (pending) return;
  const target = ordinarySessionTargetFromRoute(committedPath);
  if (!target) return;
  const rawDevice = new URL(committedPath, 'https://cindy.invalid').searchParams.get('device');
  requestProjectFocus('', rawDevice === 'local'
    ? { sessionId: target.sessionId, deviceId: 'local' }
    : rawDevice
      ? { sessionId: target.sessionId, deviceId: rawDevice }
      : target.deviceId === undefined
        ? { sessionId: target.sessionId }
        : { sessionId: target.sessionId, deviceId: target.deviceId });
}

let automaticRestoredRoute: string | null = null;
let explicitLinkActivationPath: string | null = null;
let sidebarSessionRoute: string | null = null;

export function markAutomaticSessionRouteRestore(targetPath: string): void {
  automaticRestoredRoute = targetPath;
}

export function consumeAutomaticSessionRouteRestore(committedPath: string): boolean {
  const restored = automaticRestoredRoute === committedPath;
  automaticRestoredRoute = null;
  return restored;
}

export function markSessionLinkActivation(targetPath: string): void {
  explicitLinkActivationPath = targetPath;
}

export function consumeSessionLinkActivation(committedPath: string): boolean {
  const activated = explicitLinkActivationPath === committedPath;
  explicitLinkActivationPath = null;
  return activated;
}

export function markSidebarSessionNavigation(targetPath: string): void {
  sidebarSessionRoute = targetPath;
}

export function consumeSidebarSessionNavigation(committedPath: string): boolean {
  const suppressed = sidebarSessionRoute === committedPath;
  sidebarSessionRoute = null;
  return suppressed;
}

function isCCAgentIndexPath(committedPath: string): boolean {
  const url = new URL(committedPath, 'https://cindy.invalid');
  return url.pathname === '/cc-agent' || url.pathname === '/cc-agent/';
}

export function shouldLocateDirectSessionRoute(args: {
  previousCommittedPath: string | null;
  committedPath: string;
  restored?: boolean;
  linkActivated?: boolean;
  sidebarNavigation?: boolean;
}): boolean {
  if (args.restored || args.sidebarNavigation) return false;
  const target = ordinarySessionTargetFromRoute(args.committedPath);
  if (!target) return false;
  if (args.linkActivated) return true;
  if (args.previousCommittedPath === null) return false;
  if (isCCAgentIndexPath(args.previousCommittedPath)) return false;
  const previousTarget = ordinarySessionTargetFromRoute(args.previousCommittedPath);
  if (previousTarget
    && previousTarget.sessionId === target.sessionId
    && (previousTarget.deviceId ?? undefined) === (target.deviceId ?? undefined)) return false;
  return true;
}

export interface SessionNavigationSuppression {
  markTarget: (currentPath: string, targetPath: string) => void;
  consumeCommit: (committedPath: string) => boolean;
}

export function createSessionNavigationSuppression(): SessionNavigationSuppression {
  const targets = new Set<string>();
  return {
    markTarget: (currentPath, targetPath) => {
      if (currentPath !== targetPath) targets.add(targetPath);
    },
    consumeCommit: (committedPath) => {
      const suppressed = targets.delete(committedPath);
      targets.clear();
      return suppressed;
    },
  };
}

const LOCATE_HIGHLIGHT_MS = 1200;
let locatedProjectKey: string | null = null;
let locateTimer: ReturnType<typeof setTimeout> | null = null;
const locateListeners = new Set<() => void>();

function emitLocated(): void {
  for (const l of locateListeners) l();
}

export function markProjectLocated(projectKey: string): void {
  if (locateTimer !== null) clearTimeout(locateTimer);
  locatedProjectKey = projectKey;
  emitLocated();
  locateTimer = setTimeout(() => {
    locateTimer = null;
    locatedProjectKey = null;
    emitLocated();
  }, LOCATE_HIGHLIGHT_MS);
}

function subscribeLocated(cb: () => void): () => void {
  locateListeners.add(cb);
  return () => locateListeners.delete(cb);
}

export function useProjectLocated(projectKey: string): boolean {
  const getSnapshot = () => locatedProjectKey === projectKey;
  return useSyncExternalStore(subscribeLocated, getSnapshot, getSnapshot);
}
