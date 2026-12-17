import type { HoldToTalkExternalActionKind } from './composerHoldToTalk';

export type MobileVoiceOverlayZone = 'send' | 'cancel' | 'edit';

export type MobileVoiceOverlayPhase = 'preparing' | 'listening' | 'finishing';

export type MobileVoiceOverlayRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type MobileVoiceOverlayStrings = {
  releaseToSend: string;
  releaseToCancel: string;
  releaseToEdit: string;
  secondsLeft: string;
  tapToSend: string;
  tapLimitReached: string;
  cancel: string;
  edit: string;
  send: string;
  listening: string;
  preparing: string;
};

export type MobileVoiceOverlayState = {
  sessionId: string;
  geometryInstanceId: number;
  tapMode: boolean;
  limitSeconds: number;
  startedAt: number;
  zone: MobileVoiceOverlayZone;
  settled: string;
  pending: string;
  level: number;
  phase: MobileVoiceOverlayPhase;
  closing: boolean;
  held: boolean;
  strings: MobileVoiceOverlayStrings;
};

type OverlayPoint = { x: number; y: number };
type OverlayZones = { cancel: MobileVoiceOverlayRect; edit: MobileVoiceOverlayRect };

type OverlayEntry = {
  state: MobileVoiceOverlayState;
  onAction: (action: HoldToTalkExternalActionKind) => void;
  safetyTimer: ReturnType<typeof setTimeout> | null;
  geometry: {
    zones: OverlayZones | null;
    measurement: number;
    awaitingLayout: boolean;
    needsPointerAfterResize: boolean;
    lastPoint?: OverlayPoint;
    pendingRelease?: { point?: OverlayPoint; timer: ReturnType<typeof setTimeout> };
  };
};

const SEND_SAFETY_DISMISS_MS = 2_500;
const RESIZE_RELEASE_WAIT_MS = 150;
const ZONE_HIT_SLACK = 14;

let currentEntry: OverlayEntry | null = null;
let nextGeometryInstanceId = 0;
const listeners = new Set<() => void>();

function emit(): void {
  listeners.forEach((listener) => {
    listener();
  });
}

function pointInRect(
  x: number,
  y: number,
  rect: MobileVoiceOverlayRect | null,
  slack: number,
): boolean {
  if (!rect || rect.width <= 0 || rect.height <= 0) return false;
  return (
    x >= rect.x - slack
    && x <= rect.x + rect.width + slack
    && y >= rect.y - slack
    && y <= rect.y + rect.height + slack
  );
}

export function resolveMobileVoiceOverlayZone(
  x: number,
  y: number,
  cancel: MobileVoiceOverlayRect | null,
  edit: MobileVoiceOverlayRect | null,
  slack = ZONE_HIT_SLACK,
): MobileVoiceOverlayZone {
  if (pointInRect(x, y, cancel, slack)) return 'cancel';
  if (pointInRect(x, y, edit, slack)) return 'edit';
  return 'send';
}

export function subscribeMobileVoiceOverlay(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getMobileVoiceOverlaySnapshot(): MobileVoiceOverlayState | null {
  return currentEntry?.state ?? null;
}

export function isMobileVoiceOverlayActive(): boolean {
  return currentEntry !== null;
}

export function hasPendingMobileVoiceOverlayResizeRelease(sessionId: string): boolean {
  return currentEntry?.state.sessionId === sessionId && currentEntry.geometry.pendingRelease !== undefined;
}

export function beginMobileVoiceOverlayZoneMeasurement(
  instanceId: number,
  rootChanged = false,
): number | null {
  const entry = currentEntry;
  if (!entry || entry.state.geometryInstanceId !== instanceId || entry.state.closing) return null;
  const { geometry } = entry;
  if (rootChanged && !entry.state.tapMode) {
    if (geometry.pendingRelease) {
      chooseMobileVoiceOverlayAction(entry.state.sessionId, 'edit');
      return null;
    }
    geometry.awaitingLayout = true;
    geometry.needsPointerAfterResize = true;
    geometry.lastPoint = undefined;
  }
  return ++geometry.measurement;
}

export function commitMobileVoiceOverlayZoneMeasurement(
  instanceId: number,
  measurement: number,
  zones: OverlayZones,
): void {
  const entry = currentEntry;
  if (!entry || entry.state.geometryInstanceId !== instanceId || entry.state.closing) return;
  const { geometry } = entry;
  if (geometry.measurement !== measurement) return;
  if (![zones.cancel, zones.edit].every(({ x, y, width, height }) =>
    [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0)) return;
  geometry.zones = zones;
  if (!geometry.awaitingLayout) return;
  geometry.awaitingLayout = false;
  if (geometry.pendingRelease) {
    const { point } = geometry.pendingRelease;
    chooseMobileVoiceOverlayAction(entry.state.sessionId, point
      ? resolveMobileVoiceOverlayZone(point.x, point.y, zones.cancel, zones.edit)
      : 'edit');
  } else if (geometry.lastPoint) {
    moveMobileVoiceOverlayPointer(entry.state.sessionId, geometry.lastPoint.x, geometry.lastPoint.y);
  }
}

function clearPendingResizeRelease(entry: OverlayEntry): void {
  if (!entry.geometry.pendingRelease) return;
  clearTimeout(entry.geometry.pendingRelease.timer);
  entry.geometry.pendingRelease = undefined;
}

export function presentMobileVoiceOverlay(input: {
  sessionId: string;
  tapMode: boolean;
  limitSeconds: number;
  strings: MobileVoiceOverlayStrings;
  onAction: (action: HoldToTalkExternalActionKind) => void;
}): boolean {
  if (currentEntry) return false;
  currentEntry = {
    state: {
      sessionId: input.sessionId,
      geometryInstanceId: ++nextGeometryInstanceId,
      tapMode: input.tapMode,
      limitSeconds: input.limitSeconds > 0 ? input.limitSeconds : 180,
      startedAt: Date.now(),
      zone: 'send',
      settled: '',
      pending: '',
      level: 0,
      phase: 'preparing',
      closing: false,
      held: false,
      strings: input.strings,
    },
    onAction: input.onAction,
    safetyTimer: null,
    geometry: { zones: null, measurement: 0, awaitingLayout: false, needsPointerAfterResize: false },
  };
  emit();
  return true;
}

export function updateMobileVoiceOverlay(
  sessionId: string,
  input: {
    settled: string;
    pending: string;
    level: number;
    phase: MobileVoiceOverlayPhase;
  },
): void {
  if (!currentEntry || currentEntry.state.sessionId !== sessionId) return;
  const level = Number.isFinite(input.level) ? Math.max(0, Math.min(1, input.level)) : 0;
  currentEntry = {
    ...currentEntry,
    state: {
      ...currentEntry.state,
      settled: input.settled,
      pending: input.pending,
      level: currentEntry.state.held ? 0 : level,
      phase: currentEntry.state.held ? 'listening' : input.phase,
    },
  };
  emit();
}

export function moveMobileVoiceOverlayPointer(
  sessionId: string,
  x: number,
  y: number,
): boolean {
  if (!currentEntry || currentEntry.state.sessionId !== sessionId) return false;
  if (currentEntry.state.tapMode || currentEntry.state.closing) return false;
  const { geometry } = currentEntry;
  geometry.lastPoint = { x, y };
  geometry.needsPointerAfterResize = false;
  if (geometry.awaitingLayout || geometry.pendingRelease) return false;
  const nextZone = resolveMobileVoiceOverlayZone(x, y, geometry.zones?.cancel ?? null, geometry.zones?.edit ?? null);
  if (nextZone === currentEntry.state.zone) return false;
  currentEntry = {
    ...currentEntry,
    state: {
      ...currentEntry.state,
      zone: nextZone,
    },
  };
  emit();
  return true;
}

export function chooseMobileVoiceOverlayAction(
  sessionId: string,
  action: HoldToTalkExternalActionKind,
): void {
  const entry = currentEntry;
  if (!entry || entry.state.sessionId !== sessionId) return;

  if (action === 'limitReached') {
    if (entry.state.closing || entry.state.held) return;
    currentEntry = {
      ...entry,
      state: {
        ...entry.state,
        held: true,
        level: 0,
      },
    };
    emit();
    entry.onAction('limitReached');
    return;
  }

  if (entry.state.closing) return;
  clearPendingResizeRelease(entry);

  if (action === 'cancel' || action === 'edit' || action === 'interrupted') {
    if (entry.safetyTimer) clearTimeout(entry.safetyTimer);
    currentEntry = null;
    emit();
    entry.onAction(action);
    return;
  }

  if (entry.safetyTimer) clearTimeout(entry.safetyTimer);
  const safetyTimer = setTimeout(() => {
    dismissMobileVoiceOverlay(sessionId);
  }, SEND_SAFETY_DISMISS_MS);
  currentEntry = {
    ...entry,
    safetyTimer,
    state: {
      ...entry.state,
      zone: 'send',
      closing: true,
      phase: 'finishing',
    },
  };
  emit();
  entry.onAction('send');
}

export function releaseMobileVoiceOverlayPointer(
  sessionId: string,
  point?: OverlayPoint,
): void {
  const entry = currentEntry;
  if (!entry || entry.state.sessionId !== sessionId || entry.state.closing) return;
  const { geometry } = entry;
  if (!entry.state.tapMode && geometry.awaitingLayout) {
    if (geometry.pendingRelease) return;
    const timer = setTimeout(() => {
      if (currentEntry?.geometry !== geometry || !geometry.pendingRelease) return;
      chooseMobileVoiceOverlayAction(sessionId, 'edit');
    }, RESIZE_RELEASE_WAIT_MS);
    geometry.pendingRelease = { point: point ?? geometry.lastPoint, timer };
    return;
  }
  if (!entry.state.tapMode && !point && geometry.needsPointerAfterResize) {
    chooseMobileVoiceOverlayAction(sessionId, 'edit');
    return;
  }
  if (point) {
    moveMobileVoiceOverlayPointer(sessionId, point.x, point.y);
  }
  const latest = currentEntry;
  if (!latest || latest.state.sessionId !== sessionId) return;
  chooseMobileVoiceOverlayAction(sessionId, latest.state.zone);
}

export function dismissMobileVoiceOverlay(sessionId?: string): void {
  const entry = currentEntry;
  if (!entry) return;
  if (sessionId && entry.state.sessionId !== sessionId) return;
  if (entry.safetyTimer) clearTimeout(entry.safetyTimer);
  clearPendingResizeRelease(entry);
  currentEntry = null;
  emit();
}

export const __testing = {
  reset(): void {
    dismissMobileVoiceOverlay();
  },
};
