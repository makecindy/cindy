import { useCallback, useId, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { Alert, Platform } from 'react-native';
import { mobileDebugLog } from '@/debug/mobileDebugLog';

export const NATIVE_SHEET_DISMISS_FALLBACK_MS = 800;

export const NATIVE_MODAL_TEARDOWN_SETTLE_MS = 120;

export type NativeSheetKind =
  | 'composer-sheet'
  | 'details-sheet'
  | 'search-sheet'
  | 'form-sheet'
  | 'invite-sheet'
  | 'handoff-sheet'
  | 'action-menu'
  | 'sheet-modal';

interface ActivePresentation {
  kind: NativeSheetKind;
  name: string;
  phase: 'presenting' | 'dismissing';
  dismissCallbackAmbiguous: boolean;
  startedAt: number;
  dismissStartedAt: number | null;
  dismissTimer: ReturnType<typeof setTimeout> | null;
}

const SAFE_NAME_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
type PresentationId = string | symbol;
const activePresentations = new Map<PresentationId, ActivePresentation>();
const listeners = new Set<() => void>();
let lastPresentationEndedAt = Number.NEGATIVE_INFINITY;

function sanitizePresentationName(name: string | undefined, fallback: NativeSheetKind): string {
  return typeof name === 'string' && SAFE_NAME_PATTERN.test(name) ? name : fallback;
}

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

function setActivePresentation(id: PresentationId, entry: ActivePresentation): void {
  const wasActive = activePresentations.size > 0;
  activePresentations.set(id, entry);
  if (!wasActive) notifyListeners();
}

function deleteActivePresentation(id: PresentationId): ActivePresentation | undefined {
  const existing = activePresentations.get(id);
  if (!existing) return undefined;
  if (existing.dismissTimer !== null) {
    clearTimeout(existing.dismissTimer);
    existing.dismissTimer = null;
  }
  activePresentations.delete(id);
  if (activePresentations.size === 0) {
    lastPresentationEndedAt = Date.now();
    notifyListeners();
  }
  return existing;
}

export function hasActiveNativeModal(): boolean {
  return activePresentations.size > 0;
}

export function isNativeModalMountInFlight(): boolean {
  if (activePresentations.size > 0) return true;
  const sinceEnded = Date.now() - lastPresentationEndedAt;
  return sinceEnded >= 0 && sinceEnded < NATIVE_MODAL_TEARDOWN_SETTLE_MS;
}

export function getActiveNativeModalCount(): number {
  return activePresentations.size;
}

export function subscribeActiveNativeModal(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useHasActiveNativeModal(): boolean {
  return useSyncExternalStore(subscribeActiveNativeModal, hasActiveNativeModal, () => false);
}

export function presentNativeActionMenu(present: (dismiss: () => void) => void): void {
  const id = Symbol();
  const dismiss = () => { deleteActivePresentation(id); };
  setActivePresentation(id, {
    kind: 'action-menu',
    name: 'action-menu',
    phase: 'presenting',
    dismissCallbackAmbiguous: false,
    startedAt: Date.now(),
    dismissStartedAt: null,
    dismissTimer: null,
  });
  try {
    present(dismiss);
  } catch (error) {
    dismiss();
    throw error;
  }
}

export function presentNativeInformationalAlert(title: string, message?: string): void {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') {
    Alert.alert(title, message);
    return;
  }
  presentNativeActionMenu(dismiss => Alert.alert(title, message, [{ onPress: dismiss }], { onDismiss: dismiss }));
}

export interface NativeSheetPresentationOptions {
  kind: NativeSheetKind;
  name?: string;
  visible: boolean;
  awaitDismiss?: boolean;
}

export interface NativeSheetPresentationHandle {
  markCloseRequested(): void;
  markShown(): void;
  markDismissed(): void;
}

export function useNativeSheetPresentation({
  kind,
  name,
  visible,
  awaitDismiss = false,
}: NativeSheetPresentationOptions): NativeSheetPresentationHandle {
  const id = useId();
  const safeName = sanitizePresentationName(name, kind);
  const metaRef = useRef({ kind, name: safeName });
  metaRef.current = { kind, name: safeName };
  const stateRef = useRef({ active: false, visible: false });

  useLayoutEffect(() => {
    const state = stateRef.current;
    const { kind: currentKind, name: currentName } = metaRef.current;
    if (visible) {
      const existing = activePresentations.get(id);
      if (!existing) {
        state.active = true;
        state.visible = true;
        setActivePresentation(id, {
          kind: currentKind,
          name: currentName,
          phase: 'presenting',
          dismissCallbackAmbiguous: false,
          startedAt: Date.now(),
          dismissStartedAt: null,
          dismissTimer: null,
        });
        mobileDebugLog('info', 'lifecycle', 'native sheet presentation', {
          kind: currentKind,
          name: currentName,
          phase: 'present',
          activeCount: activePresentations.size,
        });
      } else {
        if (existing.dismissTimer !== null) {
          clearTimeout(existing.dismissTimer);
          existing.dismissTimer = null;
        }
        const wasDismissing = existing.phase === 'dismissing';
        existing.dismissCallbackAmbiguous ||= wasDismissing;
        existing.kind = currentKind;
        existing.name = currentName;
        existing.phase = 'presenting';
        existing.dismissStartedAt = null;
        state.active = true;
        state.visible = true;
        if (wasDismissing) {
          mobileDebugLog('info', 'lifecycle', 'native sheet presentation', {
            kind: currentKind,
            name: currentName,
            phase: 're-present',
            activeCount: activePresentations.size,
          });
        }
      }
      return;
    }

    if (!state.active || !state.visible) return;
    state.visible = false;
    const existing = activePresentations.get(id);
    if (!existing) {
      state.active = false;
      return;
    }

    if (!awaitDismiss) {
      state.active = false;
      deleteActivePresentation(id);
      mobileDebugLog('info', 'lifecycle', 'native sheet presentation', {
        kind: existing.kind,
        name: existing.name,
        phase: 'dismissed',
        activeCount: activePresentations.size,
        elapsedMs: Math.max(0, Date.now() - existing.startedAt),
      });
      return;
    }

    const now = Date.now();
    existing.phase = 'dismissing';
    existing.dismissStartedAt = now;
    if (existing.dismissTimer !== null) clearTimeout(existing.dismissTimer);
    existing.dismissTimer = setTimeout(() => {
      const stale = activePresentations.get(id);
      if (!stale || stale.phase !== 'dismissing') return;
      stale.dismissTimer = null;
      stateRef.current.active = false;
      stateRef.current.visible = false;
      deleteActivePresentation(id);
      const finishedAt = Date.now();
      mobileDebugLog('warn', 'lifecycle', 'native sheet presentation', {
        kind: stale.kind,
        name: stale.name,
        phase: 'dismiss-timeout',
        activeCount: activePresentations.size,
        elapsedMs: Math.max(0, finishedAt - stale.startedAt),
        dismissElapsedMs: stale.dismissStartedAt !== null ? Math.max(0, finishedAt - stale.dismissStartedAt) : 0,
      });
    }, NATIVE_SHEET_DISMISS_FALLBACK_MS);
    mobileDebugLog('info', 'lifecycle', 'native sheet presentation', {
      kind: existing.kind,
      name: existing.name,
      phase: 'dismissing',
      activeCount: activePresentations.size,
    });
  }, [awaitDismiss, id, visible]);

  useLayoutEffect(() => () => {
    const state = stateRef.current;
    const wasVisible = state.visible;
    state.active = false;
    state.visible = false;
    const removed = deleteActivePresentation(id);
    if (!removed) return;
    mobileDebugLog('info', 'lifecycle', 'native sheet presentation', {
      kind: removed.kind,
      name: removed.name,
      phase: 'unmounted',
      wasVisible,
      activeCount: activePresentations.size,
      elapsedMs: Math.max(0, Date.now() - removed.startedAt),
    });
  }, [id]);

  const markCloseRequested = useCallback(() => {
    const existing = activePresentations.get(id);
    if (!existing) return;
    mobileDebugLog('info', 'lifecycle', 'native sheet presentation', {
      kind: existing.kind,
      name: existing.name,
      phase: 'close-requested',
      activeCount: activePresentations.size,
    });
  }, [id]);

  const markShown = useCallback(() => {
    const existing = activePresentations.get(id);
    if (!existing) return;
    mobileDebugLog('info', 'lifecycle', 'native sheet presentation', {
      kind: existing.kind,
      name: existing.name,
      phase: 'shown',
      activeCount: activePresentations.size,
    });
  }, [id]);

  const markDismissed = useCallback(() => {
    const existing = activePresentations.get(id);
    if (existing?.phase !== 'dismissing' || existing.dismissCallbackAmbiguous) return;
    const state = stateRef.current;
    state.active = false;
    state.visible = false;
    const removed = deleteActivePresentation(id);
    if (!removed) return;
    const now = Date.now();
    mobileDebugLog('info', 'lifecycle', 'native sheet presentation', {
      kind: removed.kind,
      name: removed.name,
      phase: 'dismissed',
      activeCount: activePresentations.size,
      elapsedMs: Math.max(0, now - removed.startedAt),
      ...(removed.dismissStartedAt !== null
        ? { dismissElapsedMs: Math.max(0, now - removed.dismissStartedAt) }
        : {}),
    });
  }, [id]);

  return useMemo(
    () => ({ markCloseRequested, markShown, markDismissed }),
    [markCloseRequested, markShown, markDismissed],
  );
}
