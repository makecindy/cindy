import * as ReactNative from 'react-native';
import type { AppStateStatus } from 'react-native';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import type { NativeBackgroundWork, NativeForegroundState } from '@/notifications/backgroundWork';

/** Ignore touches still draining across the bridge right after a real foreground->background transition. */
export const BACKGROUND_TOUCH_SETTLE_MS = 500;
/** Wall-clock gap during a reconciled-active override that proves the OS suspended the process. */
export const RECONCILED_SUSPENSION_GAP_MS = 15_000;
/** Watchdog tick interval while a foreground reconciliation override is active (zero timers otherwise). */
export const RECONCILED_WATCHDOG_INTERVAL_MS = 5_000;
/** Minimum interval between passive native foreground probes while raw AppState stays "background". */
export const NATIVE_PROBE_THROTTLE_MS = 5_000;

export type AppForegroundListener = (state: AppStateStatus) => void;

export interface AppForegroundStateDeps {
  getRawState: () => AppStateStatus;
  addRawListener: (listener: AppForegroundListener) => { remove(): void };
  readNativeForegroundState: () => Promise<NativeForegroundState | null>;
  now?: () => number;
  log?: (event: string, data?: Record<string, unknown>) => void;
}

/**
 * Only explicit active application/window-scene states prove foreground passively.
 * Window visibility/key flags remain true on iOS while a connected scene is backgrounded,
 * so they are recorded for diagnostics only and never used as passive foreground proof.
 */
export function isNativeForegroundActive(
  snapshot: NativeForegroundState | null | undefined,
): boolean {
  if (!snapshot) return false;
  if (snapshot.windowSceneState === 'foregroundActive') return true;
  if (
    snapshot.windowSceneState === 'foregroundInactive'
    || snapshot.windowSceneState === 'background'
  ) {
    return false;
  }
  return snapshot.appState === 'active';
}

export function createAppForegroundStateController(deps: AppForegroundStateDeps) {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((event, data) => mobileDebugLog('info', 'lifecycle', event, data));

  let reconciledActive = false;
  let reconciledGeneration = 0;
  let lastRawState: AppStateStatus = deps.getRawState();
  let backgroundEnteredFromForegroundAt = -Infinity;
  let lastInteractionAt = -Infinity;
  let lastWatchdogTickAt = -Infinity;
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;
  let probeInFlight: Promise<boolean> | null = null;
  let lastPassiveProbeAt = -Infinity;
  const subscribers = new Set<AppForegroundListener>();

  const stopWatchdog = () => {
    if (watchdogTimer !== null) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const clearReconciliation = () => {
    reconciledGeneration += 1;
    reconciledActive = false;
    stopWatchdog();
  };

  const syncRawState = (observed: AppStateStatus) => {
    if (observed === lastRawState) return;
    if ((lastRawState === 'active' || lastRawState === 'inactive') && observed === 'background') {
      backgroundEnteredFromForegroundAt = now();
    }
    lastRawState = observed;
    if (observed !== 'background' && reconciledActive) {
      clearReconciliation();
    }
  };

  const handleRawStateEvent = (next: AppStateStatus) => {
    const previous = lastRawState;
    if ((previous === 'active' || previous === 'inactive') && next === 'background') {
      backgroundEnteredFromForegroundAt = now();
    }
    lastRawState = next;
    // Any fresh OS lifecycle transition reclaims authority from a synthetic override.
    if (reconciledActive) {
      clearReconciliation();
    } else if (next !== 'background') {
      reconciledGeneration += 1;
    }
  };

  const emitSyntheticState = (next: AppStateStatus) => {
    for (const subscriber of [...subscribers]) {
      subscriber(next);
    }
  };

  const startWatchdog = () => {
    if (watchdogTimer !== null) return;
    lastWatchdogTickAt = now();
    watchdogTimer = setInterval(() => {
      const current = now();
      const gapMs = current - lastWatchdogTickAt;
      lastWatchdogTickAt = current;
      if (!reconciledActive) {
        stopWatchdog();
        return;
      }
      const raw = deps.getRawState();
      if (raw !== 'background') {
        syncRawState(raw);
        return;
      }
      if (
        gapMs <= RECONCILED_SUSPENSION_GAP_MS
        || current - lastInteractionAt <= RECONCILED_SUSPENSION_GAP_MS
      ) {
        return;
      }
      const capturedGeneration = reconciledGeneration;
      void deps.readNativeForegroundState().catch(() => null).then((snapshot) => {
        if (!reconciledActive || capturedGeneration !== reconciledGeneration) return;
        const latestRaw = deps.getRawState();
        if (latestRaw !== 'background') {
          syncRawState(latestRaw);
          return;
        }
        if (now() - lastInteractionAt <= RECONCILED_SUSPENSION_GAP_MS) {
          return;
        }
        if (isNativeForegroundActive(snapshot)) {
          lastInteractionAt = now();
          return;
        }
        clearReconciliation();
        log('app state reconciliation expired', {
          reason: 'suspended',
          gapMs,
          ...(snapshot
            ? {
                nativeAppState: snapshot.appState,
                windowSceneState: snapshot.windowSceneState,
              }
            : {}),
        });
        emitSyntheticState('background');
      });
    }, RECONCILED_WATCHDOG_INTERVAL_MS);
  };

  const promoteToActive = (source: string, extra?: Record<string, unknown>): boolean => {
    const raw = deps.getRawState();
    syncRawState(raw);
    if (raw !== 'background') return false;
    if (reconciledActive) {
      lastInteractionAt = now();
      return false;
    }
    reconciledActive = true;
    reconciledGeneration += 1;
    lastInteractionAt = now();
    startWatchdog();
    log('app state reconciled', {
      source,
      rawAppState: raw,
      ...(extra ?? {}),
    });
    emitSyntheticState('active');
    return true;
  };

  const getEffectiveState = (): AppStateStatus => {
    const raw = deps.getRawState();
    syncRawState(raw);
    if (raw === 'background' && reconciledActive) {
      return 'active';
    }
    return raw;
  };

  const subscribe = (listener: AppForegroundListener): { remove(): void } => {
    subscribers.add(listener);
    const rawSubscription = deps.addRawListener((next) => {
      handleRawStateEvent(next);
      listener(next);
    });
    return {
      remove() {
        subscribers.delete(listener);
        rawSubscription.remove();
      },
    };
  };

  const noteUserForegroundInteraction = (source: 'touch'): boolean => {
    const raw = deps.getRawState();
    syncRawState(raw);
    if (raw !== 'background') {
      return false;
    }
    if (reconciledActive) {
      lastInteractionAt = now();
      return false;
    }
    if (now() - backgroundEnteredFromForegroundAt < BACKGROUND_TOUCH_SETTLE_MS) {
      return false;
    }
    const promoted = promoteToActive(source);
    if (promoted) {
      const capturedGeneration = reconciledGeneration;
      void deps.readNativeForegroundState().then((snapshot) => {
        if (!snapshot || capturedGeneration !== reconciledGeneration) return;
        log('app state native snapshot', {
          trigger: source,
          appState: snapshot.appState,
          windowSceneState: snapshot.windowSceneState,
          hasVisibleWindow: snapshot.hasVisibleWindow,
          hasKeyWindow: snapshot.hasKeyWindow,
        });
      }).catch(() => undefined);
    }
    return promoted;
  };

  const reconcileFromNative = (
    trigger: string,
    options?: { force?: boolean },
  ): Promise<boolean> => {
    const raw = deps.getRawState();
    syncRawState(raw);
    if (raw !== 'background' || reconciledActive) {
      return Promise.resolve(false);
    }
    const current = now();
    if (!options?.force && current - lastPassiveProbeAt < NATIVE_PROBE_THROTTLE_MS) {
      return Promise.resolve(false);
    }
    if (probeInFlight) {
      return probeInFlight;
    }
    const capturedGeneration = reconciledGeneration;
    lastPassiveProbeAt = current;
    const run = (async () => {
      const snapshot = await deps.readNativeForegroundState().catch(() => null);
      if (!snapshot || capturedGeneration !== reconciledGeneration) return false;
      const latestRaw = deps.getRawState();
      syncRawState(latestRaw);
      if (latestRaw !== 'background' || reconciledActive) return false;
      if (!isNativeForegroundActive(snapshot)) return false;
      return promoteToActive(`native:${trigger}`, {
        nativeAppState: snapshot.appState,
        windowSceneState: snapshot.windowSceneState,
        hasVisibleWindow: snapshot.hasVisibleWindow,
        hasKeyWindow: snapshot.hasKeyWindow,
      });
    })().finally(() => {
      if (probeInFlight === run) probeInFlight = null;
    });
    probeInFlight = run;
    return run;
  };

  const dispose = () => {
    clearReconciliation();
    subscribers.clear();
    probeInFlight = null;
    backgroundEnteredFromForegroundAt = -Infinity;
    lastInteractionAt = -Infinity;
    lastPassiveProbeAt = -Infinity;
  };

  return {
    getEffectiveState,
    isReconciledActive: () => reconciledActive,
    subscribe,
    noteUserForegroundInteraction,
    reconcileFromNative,
    dispose,
  };
}

let cachedNativeBackgroundWork: NativeBackgroundWork | null | undefined;

async function readDefaultNativeForegroundState(): Promise<NativeForegroundState | null> {
  // Only iOS defines `getForegroundState` on CindyBackgroundWork; load expo-modules-core
  // lazily so pure-JS environments and Android/older iOS binaries degrade cleanly to null.
  if (cachedNativeBackgroundWork === undefined) {
    try {
      const expoCore = await import('expo-modules-core');
      cachedNativeBackgroundWork = typeof expoCore?.requireOptionalNativeModule === 'function'
        ? expoCore.requireOptionalNativeModule<NativeBackgroundWork>('CindyBackgroundWork')
        : null;
    } catch {
      cachedNativeBackgroundWork = null;
    }
  }
  const native = cachedNativeBackgroundWork;
  if (typeof native?.getForegroundState !== 'function') {
    return null;
  }
  const snapshot = await native.getForegroundState().catch(() => null);
  if (!snapshot || typeof snapshot !== 'object') return null;
  if (typeof snapshot.appState !== 'string' || typeof snapshot.windowSceneState !== 'string') {
    return null;
  }
  return {
    appState: snapshot.appState,
    windowSceneState: snapshot.windowSceneState,
    hasVisibleWindow: snapshot.hasVisibleWindow === true,
    hasKeyWindow: snapshot.hasKeyWindow === true,
  };
}

function readRawAppState(): typeof ReactNative.AppState | undefined {
  try {
    return ReactNative.AppState;
  } catch {
    return undefined;
  }
}

const defaultController = createAppForegroundStateController({
  getRawState: () => (readRawAppState()?.currentState ?? 'unknown') as AppStateStatus,
  addRawListener: (listener) => {
    const appState = readRawAppState();
    if (typeof appState?.addEventListener !== 'function') {
      return { remove: () => {} };
    }
    return appState.addEventListener('change', listener);
  },
  readNativeForegroundState: readDefaultNativeForegroundState,
});

export function getEffectiveAppState(): AppStateStatus {
  return defaultController.getEffectiveState();
}

export function subscribeAppForegroundState(listener: AppForegroundListener): { remove(): void } {
  return defaultController.subscribe(listener);
}

export function noteUserForegroundInteraction(source: 'touch'): boolean {
  return defaultController.noteUserForegroundInteraction(source);
}

export function reconcileForegroundStateFromNative(
  trigger: string,
  options?: { force?: boolean },
): Promise<boolean> {
  return defaultController.reconcileFromNative(trigger, options);
}

export function resetAppForegroundStateForTests(): void {
  defaultController.dispose();
}
