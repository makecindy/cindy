import { compareVersions, evaluateBundleUpdate, isSupportedBundleVersion, parseLatestRelease } from './bundleUpdate';
import { withTimeout } from './startupOtaUpdate';

export type ForcedUpdateRecheckOutcome = 'still-forced' | 'cleared' | 'error';

export interface ForcedUpdateRecheckDeps {
  fetchLatest: () => Promise<unknown>;
  getCurrentRuntimeVersion: () => string | null | undefined;
  getCurrentVersion: () => string | null | undefined;
  onCleared: (expectedRevision?: number) => void;
  onStillForced: (
    target: {
      version: string;
      runtimeVersion: string;
      installUrl: string;
      itmsUrl: string;
      releaseNotes?: string;
    },
    expectedRevision?: number,
  ) => void;
  now: () => number;
  isCurrent?: () => boolean;
  getAppState?: () => string;
  getRevision?: () => number;
  getHeldTarget?: () => { version: string } | null;
}

export interface ForcedUpdateRecheckOptions {
  minIntervalMs?: number;
  latestTimeoutMs?: number;
}

const DEFAULT_MIN_INTERVAL_MS = 30_000;
const DEFAULT_LATEST_TIMEOUT_MS = 10_000;

export interface ForcedUpdateRechecker {
  handleAppStateChange: (next: string) => Promise<ForcedUpdateRecheckOutcome> | null;
  handleTick: () => Promise<ForcedUpdateRecheckOutcome> | null;
}

export function createForcedUpdateRechecker(
  deps: ForcedUpdateRecheckDeps,
  {
    minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
    latestTimeoutMs = DEFAULT_LATEST_TIMEOUT_MS,
  }: ForcedUpdateRecheckOptions = {},
): ForcedUpdateRechecker {
  let lastRunAt = deps.now();
  let wasBackground = deps.getAppState ? deps.getAppState() !== 'active' : false;
  let inFlight = false;

  async function run(): Promise<ForcedUpdateRecheckOutcome> {
    inFlight = true;
    const startRevision = deps.getRevision?.();
    try {
      const latest = await withTimeout(deps.fetchLatest(), latestTimeoutMs);
      if (deps.isCurrent && !deps.isCurrent()) return 'still-forced';
      if (latest === null) {
        deps.onCleared(startRevision);
        return 'cleared';
      }
      const record = parseLatestRelease(latest);
      const currentRuntimeVersion = String(deps.getCurrentRuntimeVersion() ?? '').trim();
      const currentVersion = String(deps.getCurrentVersion() ?? '').trim();
      if (!record || !currentRuntimeVersion || !currentVersion) return 'error';
      if (!isSupportedBundleVersion(currentVersion)) return 'error';
      const held = deps.getHeldTarget?.();
      if (held?.version && (!record.version
        || compareVersions(record.version, held.version) < 0)) {
        return 'error';
      }
      const evaluation = evaluateBundleUpdate({
        currentRuntimeVersion,
        currentVersion,
        latest,
      });
      if (evaluation.forced) {
        if (evaluation.target) deps.onStillForced(evaluation.target, startRevision);
        return 'still-forced';
      }
      deps.onCleared(startRevision);
      return 'cleared';
    } catch {
      return 'error';
    } finally {
      inFlight = false;
    }
  }

  function tryRun(): Promise<ForcedUpdateRecheckOutcome> | null {
    if (inFlight || deps.now() - lastRunAt < minIntervalMs) return null;
    lastRunAt = deps.now();
    return run();
  }

  return {
    handleAppStateChange(next: string): Promise<ForcedUpdateRecheckOutcome> | null {
      if (next === 'background') {
        wasBackground = true;
        return null;
      }
      if (next !== 'active' || !wasBackground) return null;
      wasBackground = false;
      return tryRun();
    },
    handleTick(): Promise<ForcedUpdateRecheckOutcome> | null {
      return tryRun();
    },
  };
}
