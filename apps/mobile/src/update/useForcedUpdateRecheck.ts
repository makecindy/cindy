import { useEffect } from 'react';
import { AppState, Platform } from 'react-native';
import * as Application from 'expo-application';
import * as Updates from 'expo-updates';
import { i18n } from '@/i18n';
import { APP_BINARY_VERSION, ENDPOINT_MANIFEST_BASE_URL } from '@/config/env';
import { fetchLatestRelease } from './fetchLatestRelease';
import { createForcedUpdateRechecker } from './forcedUpdateRecheck';
import {
  clearForcedUpdate,
  enterForcedUpdate,
  getForcedUpdateRevision,
  getForcedUpdateTarget,
} from './forcedUpdateStore';
import { resolveUpdateChannelForDevice } from './canaryChannelStore';
import {
  evaluateTestFlightUpdate,
  fetchTestFlightRelease,
  parseTestFlightRelease,
} from './testFlightUpdate';
import { toForcedTestFlightTarget } from './useTestFlightUpdatePrompt';
import { withTimeout } from './startupOtaUpdate';
import type { UpdateChannel } from '@cindy/maker-shared/update-channel';

const RECHECK_TICK_MS = 30_000;
const TESTFLIGHT_RECHECK_TIMEOUT_MS = 10_000;

function createTestFlightForcedRechecker(deps: {
  fetchLatest: () => Promise<unknown | null>;
  getCurrentVersion: () => string | null;
  getCurrentBuildNumber: () => string | null;
  getCurrentRuntimeVersion: () => string | null | undefined;
  getLocale: () => string;
  onCleared: (expectedRevision?: number) => void;
  onStillForced: (target: ReturnType<typeof toForcedTestFlightTarget>, expectedRevision?: number) => void;
  getRevision: () => number;
  now: () => number;
  isCurrent: () => boolean;
  getAppState: () => string;
}) {
  let lastRunAt = deps.now();
  let wasBackground = deps.getAppState() !== 'active';
  let inFlight = false;

  async function run(): Promise<void> {
    inFlight = true;
    const startRevision = deps.getRevision();
    try {
      const latest = await withTimeout(deps.fetchLatest(), TESTFLIGHT_RECHECK_TIMEOUT_MS);
      if (!deps.isCurrent()) return;
      if (latest === null) {
        deps.onCleared(startRevision);
        return;
      }
      const parsed = parseTestFlightRelease(latest);
      if (!parsed) return;
      const evaluation = evaluateTestFlightUpdate({
        currentVersion: deps.getCurrentVersion(),
        currentBuildNumber: deps.getCurrentBuildNumber(),
        currentRuntimeVersion: deps.getCurrentRuntimeVersion(),
        latest,
        locale: deps.getLocale(),
      });
      if (evaluation.forced && evaluation.target) {
        deps.onStillForced(toForcedTestFlightTarget(evaluation.target), startRevision);
        return;
      }
      deps.onCleared(startRevision);
    } catch {
    } finally {
      inFlight = false;
    }
  }

  function tryRun(): void {
    if (inFlight || deps.now() - lastRunAt < RECHECK_TICK_MS) return;
    lastRunAt = deps.now();
    void run();
  }

  return {
    handleAppStateChange(next: string) {
      if (next === 'background') {
        wasBackground = true;
        return;
      }
      if (next !== 'active' || !wasBackground) return;
      wasBackground = false;
      tryRun();
    },
    handleTick() {
      tryRun();
    },
  };
}

export function useForcedUpdateRecheck(
  channel: UpdateChannel = resolveUpdateChannelForDevice(),
): void {
  useEffect(() => {
    let current = true;
    const isTestFlightForced = getForcedUpdateTarget()?.source === 'testflight';
    const rechecker = isTestFlightForced
      ? createTestFlightForcedRechecker({
          fetchLatest: () => fetchTestFlightRelease(ENDPOINT_MANIFEST_BASE_URL),
          getCurrentVersion: () => APP_BINARY_VERSION || null,
          getCurrentBuildNumber: () => Application.nativeBuildVersion ?? null,
          getCurrentRuntimeVersion: () => Updates.runtimeVersion,
          getLocale: () => i18n.language || '',
          onCleared: clearForcedUpdate,
          onStillForced: enterForcedUpdate,
          getRevision: getForcedUpdateRevision,
          now: () => Date.now(),
          isCurrent: () => current,
          getAppState: () => AppState.currentState ?? 'unknown',
        })
      : createForcedUpdateRechecker({
          fetchLatest: () => fetchLatestRelease(
            Platform.OS === 'android' ? 'android' : 'ios',
            undefined,
            undefined,
            channel,
          ),
          getCurrentRuntimeVersion: () => Updates.runtimeVersion,
          getCurrentVersion: () => APP_BINARY_VERSION || null,
          onCleared: clearForcedUpdate,
          onStillForced: enterForcedUpdate,
          getRevision: getForcedUpdateRevision,
          getHeldTarget: getForcedUpdateTarget,
          now: () => Date.now(),
          isCurrent: () => current,
          getAppState: () => AppState.currentState ?? "unknown",
        });

    const subscription = AppState.addEventListener('change', (next) => {
      void rechecker.handleAppStateChange(next);
    });
    const timer = setInterval(() => {
      if (AppState.currentState !== 'active') return;
      void rechecker.handleTick();
    }, RECHECK_TICK_MS);
    return () => {
      current = false;
      subscription.remove();
      clearInterval(timer);
    };
  }, [channel]);
}
