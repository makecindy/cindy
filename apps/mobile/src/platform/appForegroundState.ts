import * as ReactNative from 'react-native';
import type { AppStateStatus } from 'react-native';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import type { NativeBackgroundWork, NativeForegroundState } from '@/notifications/backgroundWork';

export const BACKGROUND_TOUCH_SETTLE_MS = 500;
export const RECONCILED_SUSPENSION_GAP_MS = 15_000;
export const RECONCILED_WATCHDOG_INTERVAL_MS = 5_000;
export const NATIVE_PROBE_THROTTLE_MS = 5_000;

export type AppForegroundListener = (state: AppStateStatus) => void;

export interface AppForegroundStateDeps {
  getRawState: () => AppStateStatus;
  addRawListener: (listener: AppForegroundListener) => { remove(): void };
  readNativeForegroundState: () => Promise<NativeForegroundState | null>;
  now?: () => number;
  log?: (event: string, data?: Record<string, unknown>) => void;
}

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

function isNativeBackground(snapshot: NativeForegroundState): boolean {
  return snapshot.windowSceneState === 'background'
    || ((snapshot.windowSceneState === 'none' || snapshot.windowSceneState === 'unattached')
      && snapshot.appState === 'background');
}

export function createAppForegroundStateController(deps: AppForegroundStateDeps) {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((event, data) => mobileDebugLog('info', 'lifecycle', event, data));

  let reconciledActive = false;
  let reconciliationSuspectedSuspended = false;
  let reconciledGeneration = 0;
  let lastRawState: AppStateStatus = deps.getRawState();
  let backgroundEnteredFromForegroundAt = -Infinity;
  let lastInteractionAt = -Infinity;
  let lastWatchdogTickAt = -Infinity;
  let pendingSuspensionGapMs = 0;
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;
  let verifyingGeneration: number | null = null;
  let probeInFlight: Promise<boolean> | null = null;
  let lastPassiveProbeAt = -Infinity;
  const subscribers = new Set<AppForegroundListener>();
  const sceneSubscribers = new Set<AppForegroundListener>();
  let rawEventRevision = 0;
  let sceneState: AppStateStatus = 'background';

  const setSceneState = (next: AppStateStatus) => {
    if (sceneState === next) return;
    sceneState = next;
    for (const subscriber of [...sceneSubscribers]) subscriber(next);
  };

  const observeScene = (snapshot: NativeForegroundState | null) => {
    if (snapshot?.windowSceneState === 'foregroundActive') setSceneState('active');
    else if (sceneState !== 'background') {
      setSceneState(snapshot?.windowSceneState === 'foregroundInactive' ? 'inactive' : 'unknown');
    }
  };

  const stopWatchdog = () => {
    if (watchdogTimer !== null) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const clearReconciliation = () => {
    reconciledGeneration += 1;
    reconciledActive = false;
    sceneState = 'background';
    reconciliationSuspectedSuspended = false;
    pendingSuspensionGapMs = 0;
    verifyingGeneration = null;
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
    rawEventRevision += 1;
    const previous = lastRawState;
    if ((previous === 'active' || previous === 'inactive') && next === 'background') {
      backgroundEnteredFromForegroundAt = now();
    }
    lastRawState = next;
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

  const readFreshSnapshot = async (generation: number) => {
    let gapMs = pendingSuspensionGapMs;
    pendingSuspensionGapMs = 0;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const started = now();
      const snapshot = await deps.readNativeForegroundState().catch(() => null);
      if (generation !== reconciledGeneration) return null;
      const raw = deps.getRawState();
      if (raw !== 'background') {
        syncRawState(raw);
        return null;
      }
      const elapsed = now() - started;
      if (elapsed >= 0 && elapsed <= RECONCILED_SUSPENSION_GAP_MS && !pendingSuspensionGapMs) {
        return { snapshot, gapMs };
      }
      gapMs = Math.max(gapMs, elapsed, pendingSuspensionGapMs);
      pendingSuspensionGapMs = 0;
      observeScene(null);
    }
    return { snapshot: null, gapMs };
  };

  const verifyReconciliation = async (trigger: 'touch' | 'watchdog') => {
    const capturedGeneration = reconciledGeneration;
    if (!reconciledActive || verifyingGeneration === capturedGeneration) return;
    verifyingGeneration = capturedGeneration;
    const result = await readFreshSnapshot(capturedGeneration);
    if (capturedGeneration !== reconciledGeneration) return;
    verifyingGeneration = null;
    if (!result) return;
    const { snapshot, gapMs } = result;

    if (snapshot && trigger === 'touch') {
      log('app state native snapshot', {
        trigger,
        appState: snapshot.appState,
        windowSceneState: snapshot.windowSceneState,
        hasVisibleWindow: snapshot.hasVisibleWindow,
        hasKeyWindow: snapshot.hasKeyWindow,
      });
    }
    const nativeBackground = snapshot !== null && isNativeBackground(snapshot);
    const suspended = gapMs > RECONCILED_SUSPENSION_GAP_MS
      && now() - lastInteractionAt > RECONCILED_SUSPENSION_GAP_MS
      && !isNativeForegroundActive(snapshot);
    if (!nativeBackground && !suspended) {
      reconciliationSuspectedSuspended = false;
      lastWatchdogTickAt = now();
      observeScene(snapshot);
      return;
    }

    setSceneState('background');
    if (nativeBackground) backgroundEnteredFromForegroundAt = now();
    clearReconciliation();
    log('app state reconciliation expired', {
      reason: nativeBackground ? 'native-background' : 'suspended',
      gapMs,
      ...(snapshot ? { nativeAppState: snapshot.appState, windowSceneState: snapshot.windowSceneState } : {}),
    });
    emitSyntheticState('background');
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
      if (gapMs > RECONCILED_SUSPENSION_GAP_MS) {
        pendingSuspensionGapMs = Math.max(pendingSuspensionGapMs, gapMs);
        observeScene(null);
        if (current - lastInteractionAt > RECONCILED_SUSPENSION_GAP_MS) {
          reconciliationSuspectedSuspended = true;
        }
      }
      void verifyReconciliation('watchdog');
    }, RECONCILED_WATCHDOG_INTERVAL_MS);
  };

  const promoteToActive = (source: string, extra?: Record<string, unknown>): boolean => {
    const raw = deps.getRawState();
    syncRawState(raw);
    if (raw !== 'background') return false;
    if (reconciledActive) {
      reconciliationSuspectedSuspended = false;
      lastInteractionAt = now();
      return false;
    }
    reconciledActive = true;
    reconciliationSuspectedSuspended = false;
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
    if (raw === 'background' && reconciledActive && !reconciliationSuspectedSuspended) {
      return 'active';
    }
    return raw;
  };

  const getSceneState = (): AppStateStatus => {
    const raw = deps.getRawState();
    syncRawState(raw);
    if (raw !== 'background' || sceneState === 'background') return raw;
    if (now() - lastWatchdogTickAt > RECONCILED_SUSPENSION_GAP_MS) return 'unknown';
    return sceneState;
  };

  const subscribeTo = (target: Set<AppForegroundListener>, listener: AppForegroundListener) => {
    target.add(listener);
    const rawSubscription = deps.addRawListener((next) => {
      handleRawStateEvent(next);
      listener(next);
    });
    return {
      remove() {
        target.delete(listener);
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
      void verifyReconciliation(source);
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
    const probeRevision = rawEventRevision;
    lastPassiveProbeAt = current;
    const run = (async () => {
      const snapshot = (await readFreshSnapshot(capturedGeneration))?.snapshot;
      if (!snapshot || capturedGeneration !== reconciledGeneration) return false;
      const latestRaw = deps.getRawState();
      syncRawState(latestRaw);
      if (latestRaw !== 'background' || reconciledActive) return false;
      if (!isNativeForegroundActive(snapshot)) return false;
      const promoted = promoteToActive(`native:${trigger}`, {
        nativeAppState: snapshot.appState,
        windowSceneState: snapshot.windowSceneState,
        hasVisibleWindow: snapshot.hasVisibleWindow,
        hasKeyWindow: snapshot.hasKeyWindow,
      });
      if (promoted && reconciledActive && probeRevision === rawEventRevision) observeScene(snapshot);
      return promoted;
    })().finally(() => {
      if (probeInFlight === run) probeInFlight = null;
    });
    probeInFlight = run;
    return run;
  };

  const dispose = () => {
    clearReconciliation();
    subscribers.clear();
    sceneSubscribers.clear();
    probeInFlight = null;
    backgroundEnteredFromForegroundAt = -Infinity;
    lastInteractionAt = -Infinity;
    lastPassiveProbeAt = -Infinity;
  };

  return {
    getEffectiveState,
    getSceneState,
    subscribeScene: (listener: AppForegroundListener) => subscribeTo(sceneSubscribers, listener),
    isReconciledActive: () => reconciledActive,
    subscribe: (listener: AppForegroundListener) => subscribeTo(subscribers, listener),
    noteUserForegroundInteraction,
    reconcileFromNative,
    dispose,
  };
}

let cachedNativeBackgroundWork: NativeBackgroundWork | null | undefined;

async function readDefaultNativeForegroundState(): Promise<NativeForegroundState | null> {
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

export function getSceneAppState(): AppStateStatus {
  return defaultController.getSceneState();
}

export function subscribeSceneAppState(listener: AppForegroundListener): { remove(): void } {
  return defaultController.subscribeScene(listener);
}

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
