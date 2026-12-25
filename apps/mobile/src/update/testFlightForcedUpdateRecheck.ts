import type { ForcedUpdateTarget } from './forcedUpdateStore';
import { withTimeout } from './startupOtaUpdate';
import {
  DEDICATED_TESTFLIGHT_VERSION,
  evaluateTestFlightUpdate,
  parseTestFlightRelease,
  toForcedTestFlightTarget,
} from './testFlightUpdate';
import { isValidTestFlightBuildNumber } from './testFlightUpdateStorage';

const RECHECK_INTERVAL_MS = 30_000;
const RECHECK_TIMEOUT_MS = 10_000;

export function createTestFlightForcedRechecker(deps: {
  fetchLatest: () => Promise<unknown>;
  getCurrentVersion: () => string | null;
  getCurrentBuildNumber: () => string | null;
  getCurrentRuntimeVersion: () => string | null | undefined;
  getLocale: () => string;
  onCleared: (expectedRevision: number) => void;
  onStillForced: (target: ForcedUpdateTarget, expectedRevision: number) => void;
  getRevision: () => number;
  getHeldTarget: () => ForcedUpdateTarget | null;
  now: () => number;
  isCurrent: () => boolean;
  getAppState: () => string;
}) {
  let lastRunAt = deps.now();
  let wasBackground = deps.getAppState() !== 'active';
  let inFlight = false;

  async function run(): Promise<void> {
    const held = deps.getHeldTarget();
    if (held?.source !== 'testflight' || !isValidTestFlightBuildNumber(held.buildNumber)) return;
    const startRevision = deps.getRevision();
    inFlight = true;
    try {
      const latest = await withTimeout(deps.fetchLatest(), RECHECK_TIMEOUT_MS);
      if (!deps.isCurrent() || deps.getRevision() !== startRevision) return;
      if (latest === null) {
        deps.onCleared(startRevision);
        return;
      }
      const parsed = parseTestFlightRelease(latest);
      const currentVersion = deps.getCurrentVersion()?.trim();
      const currentBuildNumber = deps.getCurrentBuildNumber();
      if (!parsed || currentVersion !== DEDICATED_TESTFLIGHT_VERSION || parsed.tfVersion !== currentVersion
        || !isValidTestFlightBuildNumber(currentBuildNumber)
        || BigInt(parsed.buildNumber) < BigInt(held.buildNumber)
        || (parsed.minBuildNumber && BigInt(parsed.minBuildNumber) > BigInt(parsed.buildNumber))) return;

      const evaluation = evaluateTestFlightUpdate({
        currentVersion,
        currentBuildNumber,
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

  function tryRun(): Promise<void> | null {
    if (inFlight || deps.now() - lastRunAt < RECHECK_INTERVAL_MS) return null;
    lastRunAt = deps.now();
    return run();
  }

  return {
    handleAppStateChange(next: string): Promise<void> | null {
      if (next === 'background') {
        wasBackground = true;
        return null;
      }
      if (next !== 'active' || !wasBackground) return null;
      wasBackground = false;
      return tryRun();
    },
    handleTick: tryRun,
  };
}
