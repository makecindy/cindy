import { evaluateBundleUpdate, type BundleUpdateEvaluation } from './bundleUpdate';
import { withTimeout } from './startupOtaUpdate';

export type ResumeOtaOutcome = 'skipped' | 'up-to-date' | 'fetched' | 'error';
export type ResumeBundleOutcome = 'skipped' | 'up-to-date' | 'update-available' | 'forced' | 'error';

export interface ResumeUpdateOutcome {
  ota: ResumeOtaOutcome;
  bundle: ResumeBundleOutcome;
}

export interface ResumeOtaClient {
  checkForUpdateAsync: () => Promise<{ isAvailable: boolean }>;
  fetchUpdateAsync: () => Promise<{ isNew: boolean }>;
}

export interface ResumeUpdateCheckDeps {
  otaEnabled: boolean;
  withOtaClient?: <T>(operation: (client: ResumeOtaClient) => Promise<T>) => Promise<T>;
  checkForUpdateAsync: () => Promise<{ isAvailable: boolean }>;
  fetchUpdateAsync: () => Promise<{ isNew: boolean }>;
  bundleCheckEnabled: boolean;
  fetchLatest: () => Promise<unknown>;
  getCurrentRuntimeVersion: () => string | null | undefined;
  getCurrentVersion: () => string | null | undefined;
  onForcedUpdate: (evaluation: BundleUpdateEvaluation) => void;
  onAvailableUpdate?: (evaluation: BundleUpdateEvaluation) => void;
  now: () => number;
  isCurrent?: () => boolean;
}

export interface ResumeUpdateCheckOptions {
  minIntervalMs?: number;
  checkTimeoutMs?: number;
  fetchTimeoutMs?: number;
  latestTimeoutMs?: number;
}

const DEFAULT_MIN_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_CHECK_TIMEOUT_MS = 10_000;
const DEFAULT_FETCH_TIMEOUT_MS = 60_000;
const DEFAULT_LATEST_TIMEOUT_MS = 10_000;

export interface ResumeUpdateChecker {
  handleAppStateChange: (next: string) => Promise<ResumeUpdateOutcome> | null;
}

export function createResumeUpdateChecker(
  deps: ResumeUpdateCheckDeps,
  {
    minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
    checkTimeoutMs = DEFAULT_CHECK_TIMEOUT_MS,
    fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    latestTimeoutMs = DEFAULT_LATEST_TIMEOUT_MS,
  }: ResumeUpdateCheckOptions = {},
): ResumeUpdateChecker {
  let lastRunAt = deps.now();
  let wasBackground = false;
  let inFlight = false;

  async function runOtaCheck(): Promise<ResumeOtaOutcome> {
    if (!deps.otaEnabled) return 'skipped';
    try {
      const operation = async (client: ResumeOtaClient): Promise<ResumeOtaOutcome> => {
        if (deps.isCurrent && !deps.isCurrent()) return 'skipped';
        const check = await withTimeout(client.checkForUpdateAsync(), checkTimeoutMs);
        if (deps.isCurrent && !deps.isCurrent()) return 'skipped';
        if (!check.isAvailable) return 'up-to-date';
        const fetched = await withTimeout(client.fetchUpdateAsync(), fetchTimeoutMs);
        if (deps.isCurrent && !deps.isCurrent()) return 'skipped';
        return fetched.isNew ? 'fetched' : 'up-to-date';
      };
      return deps.withOtaClient
        ? await deps.withOtaClient(operation)
        : await operation(deps);
    } catch {
      return 'error';
    }
  }

  async function runBundleCheck(): Promise<ResumeBundleOutcome> {
    if (!deps.bundleCheckEnabled) return 'skipped';
    try {
      const latest = await withTimeout(deps.fetchLatest(), latestTimeoutMs);
      if (deps.isCurrent && !deps.isCurrent()) return 'skipped';
      const evaluation = evaluateBundleUpdate({
        currentRuntimeVersion: deps.getCurrentRuntimeVersion(),
        currentVersion: deps.getCurrentVersion(),
        latest,
      });
      if (!evaluation.needsUpdate || !evaluation.target) return 'up-to-date';
      if (!evaluation.forced) {
        deps.onAvailableUpdate?.(evaluation);
        return 'update-available';
      }
      if (deps.isCurrent && !deps.isCurrent()) return 'skipped';
      deps.onForcedUpdate(evaluation);
      return 'forced';
    } catch {
      return 'error';
    }
  }

  async function run(): Promise<ResumeUpdateOutcome> {
    inFlight = true;
    try {
      const [ota, bundle] = await Promise.all([runOtaCheck(), runBundleCheck()]);
      return { ota, bundle };
    } finally {
      inFlight = false;
    }
  }

  return {
    handleAppStateChange(next: string): Promise<ResumeUpdateOutcome> | null {
      if (next === 'background') {
        wasBackground = true;
        return null;
      }
      if (next !== 'active' || !wasBackground) return null;
      wasBackground = false;
      if (inFlight || deps.now() - lastRunAt < minIntervalMs) return null;
      lastRunAt = deps.now();
      return run();
    },
  };
}
