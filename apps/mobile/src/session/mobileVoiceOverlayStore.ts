import type { HoldToTalkOverlayAction } from './composerHoldToTalk';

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
  minimize?: string;
};

export type MobileVoiceHistoryScope = Readonly<{ token: symbol }>;

export type MobileVoiceOverlayState = {
  sessionId: string;
  tapMode: boolean;
  minimizeSupported?: boolean;
  historyScope?: MobileVoiceHistoryScope;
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

type OverlayEntry = {
  state: MobileVoiceOverlayState;
  onAction: (action: HoldToTalkOverlayAction) => void;
  safetyTimer: ReturnType<typeof setTimeout> | null;
};

const SEND_SAFETY_DISMISS_MS = 2_500;
const ZONE_HIT_SLACK = 14;

let currentEntry: OverlayEntry | null = null;
export type MobileVoiceHistoryViewport = Readonly<{
  frame: MobileVoiceOverlayRect;
  topInset: number;
  bottomInset: number;
  windowWidth: number;
  windowHeight: number;
}>;
let historyViewport: {
  scope: MobileVoiceHistoryScope;
  run: string;
  value: MobileVoiceHistoryViewport | null;
} | null = null;
type MobileVoiceHistoryControls = Readonly<{
  frame: MobileVoiceOverlayRect;
  height: number;
  windowWidth: number;
  windowHeight: number;
}>;
let historyControls: MobileVoiceHistoryControls | null = null;
let cancelRect: MobileVoiceOverlayRect | null = null;
let editRect: MobileVoiceOverlayRect | null = null;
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

export function getMobileVoiceHistoryRun(scope: MobileVoiceHistoryScope | undefined): string | null {
  const state = currentEntry?.state;
  return scope && state?.historyScope === scope && state.tapMode && !state.closing && state.phase !== 'finishing'
    ? state.sessionId : null;
}

export function readMobileVoiceHistoryViewport(run: string): MobileVoiceHistoryViewport | null {
  const viewport = historyViewport;
  return viewport && viewport.run === run && getMobileVoiceHistoryRun(viewport.scope) === run
    ? viewport.value : null;
}

export function setMobileVoiceHistoryControls(scope: MobileVoiceHistoryScope, run: string, next: MobileVoiceHistoryControls | null): void {
  if (getMobileVoiceHistoryRun(scope) !== run) return;
  if (next) {
    const { frame, height, windowWidth, windowHeight } = next;
    if (![frame.x, frame.y, frame.width, frame.height, height, windowWidth, windowHeight].every(Number.isFinite)
      || frame.width <= 0 || frame.height <= 0 || height <= 0 || height > frame.height || windowWidth <= 0 || windowHeight <= 0) next = null;
  }
  const old = historyControls;
  if (old === next || (old && next && old.height === next.height
    && old.windowWidth === next.windowWidth && old.windowHeight === next.windowHeight
    && old.frame.x === next.frame.x && old.frame.y === next.frame.y
    && old.frame.width === next.frame.width && old.frame.height === next.frame.height)) return;
  historyControls = next;
  emit();
}

export function getMobileVoiceHistoryBottomInset(
  scope: MobileVoiceHistoryScope | undefined,
  windowWidth: number,
  windowHeight: number,
): number {
  const run = getMobileVoiceHistoryRun(scope);
  const viewport = run ? readMobileVoiceHistoryViewport(run) : null;
  const controls = historyControls;
  if (!viewport || !controls || !Number.isFinite(windowWidth) || !Number.isFinite(windowHeight)
    || Math.abs(viewport.windowWidth - windowWidth) >= 1 || Math.abs(viewport.windowHeight - windowHeight) >= 1
    || Math.abs(controls.windowWidth - windowWidth) >= 1 || Math.abs(controls.windowHeight - windowHeight) >= 1) return 0;
  const list = viewport.frame;
  const overlay = controls.frame;
  const controlsTop = overlay.y + overlay.height - controls.height;
  if (Math.min(list.x + list.width, overlay.x + overlay.width) <= Math.max(list.x, overlay.x)
    || controlsTop <= list.y || controlsTop >= list.y + list.height
    || list.y >= overlay.y + overlay.height) return 0;
  return Math.ceil(list.y + list.height - controlsTop);
}

export function registerMobileVoiceHistoryViewport(scope: MobileVoiceHistoryScope, run: string) {
  if (getMobileVoiceHistoryRun(scope) !== run) return null;
  const previous = historyViewport?.value;
  const entry = { scope, run, value: null as MobileVoiceHistoryViewport | null };
  historyViewport = entry;
  if (previous) emit();
  let sequence = 0;
  return {
    beginMeasure() {
      if (historyViewport !== entry) return null;
      if (entry.value) {
        entry.value = null;
        emit();
      }
      return ++sequence;
    },
    publish(version: number, value: MobileVoiceHistoryViewport) {
      if (historyViewport !== entry || sequence !== version || version === 0 || getMobileVoiceHistoryRun(scope) !== run) return;
      const { frame, topInset, bottomInset, windowWidth, windowHeight } = value;
      if (![frame.x, frame.y, frame.width, frame.height, topInset, bottomInset, windowWidth, windowHeight].every(Number.isFinite)
        || frame.width <= 0 || frame.height <= 0 || windowWidth <= 0 || windowHeight <= 0 || topInset < 0 || bottomInset < 0) return;
      entry.value = { frame: { ...frame }, topInset, bottomInset, windowWidth, windowHeight };
      emit();
    },
    release() {
      if (historyViewport !== entry) return;
      const value = entry.value;
      historyViewport = null;
      if (value) emit();
    },
  };
}

export function isMobileVoiceOverlayActive(): boolean {
  return currentEntry !== null;
}

export function setMobileVoiceOverlayZoneRects(rects: {
  cancel?: MobileVoiceOverlayRect | null;
  edit?: MobileVoiceOverlayRect | null;
}): void {
  if (rects.cancel !== undefined) cancelRect = rects.cancel;
  if (rects.edit !== undefined) editRect = rects.edit;
}

export function presentMobileVoiceOverlay(input: {
  sessionId: string;
  tapMode: boolean;
  minimizeSupported?: boolean;
  historyScope?: MobileVoiceHistoryScope;
  limitSeconds: number;
  startedAt?: number;
  strings: MobileVoiceOverlayStrings;
  onAction: (action: HoldToTalkOverlayAction) => void;
}): boolean {
  if (currentEntry) return false;
  historyViewport = null;
  historyControls = null;
  cancelRect = null;
  editRect = null;
  currentEntry = {
    state: {
      sessionId: input.sessionId,
      tapMode: input.tapMode,
      ...(input.tapMode && input.historyScope ? { historyScope: input.historyScope } : {}),
      limitSeconds: input.limitSeconds > 0 ? input.limitSeconds : 180,
      startedAt: input.startedAt ?? Date.now(),
      minimizeSupported: input.minimizeSupported,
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
  const entry = currentEntry;
  if (!entry || entry.state.sessionId !== sessionId) return;
  const level = Number.isFinite(input.level) ? Math.max(0, Math.min(1, input.level)) : 0;
  const nextLevel = entry.state.held ? 0 : level;
  const nextPhase = entry.state.held ? 'listening' : input.phase;
  const state = entry.state;
  if (
    state.settled === input.settled
    && state.pending === input.pending
    && state.level === nextLevel
    && state.phase === nextPhase
  ) return;
  currentEntry = {
    ...entry,
    state: {
      ...state,
      settled: input.settled,
      pending: input.pending,
      level: nextLevel,
      phase: nextPhase,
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
  const nextZone = resolveMobileVoiceOverlayZone(x, y, cancelRect, editRect);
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
  action: HoldToTalkOverlayAction,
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

  if (action === 'minimize' && (!entry.state.tapMode || !entry.state.minimizeSupported)) return;

  if (action === 'cancel' || action === 'edit' || action === 'interrupted' || action === 'minimize') {
    if (entry.safetyTimer) clearTimeout(entry.safetyTimer);
    currentEntry = null;
    cancelRect = null;
    editRect = null;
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
  point?: { x: number; y: number },
): void {
  const entry = currentEntry;
  if (!entry || entry.state.sessionId !== sessionId) return;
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
  currentEntry = null;
  historyControls = null;
  cancelRect = null;
  editRect = null;
  emit();
}

export const __testing = {
  reset(): void {
    dismissMobileVoiceOverlay();
  },
};
