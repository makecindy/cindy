import { createLogger } from '../logger.js';
import type { ComputerDriverAutoUpdateOutcome, ComputerDriverAutoUpdateRecord } from './computer.js';

const logger = createLogger('mcp/cindy_computer/auto-update');

// The first check waits for startup work to settle. Jitter spreads clients so a
// newly released version is not fetched by every client at the same moment.
const FIRST_CHECK_DELAY_MS = 5 * 60_000;
const FIRST_CHECK_JITTER_MS = 5 * 60_000;
// The mirror moves the released version at most once per six-hour sync.
const CHECK_INTERVAL_MS = 6 * 60 * 60_000;
const CHECK_JITTER_MS = 30 * 60_000;
const BUSY_RETRY_MS = 15 * 60_000;
const CHECK_FAILED_RETRY_MS = 60 * 60_000;
// A version that fails to install twice is left alone until the next app start.
const MAX_INSTALL_FAILURES_PER_VERSION = 2;

export interface ComputerDriverAutoUpdateSchedulerDeps {
  attempt(options: { shouldSkip(version: string): boolean }): Promise<ComputerDriverAutoUpdateOutcome>;
  onUpdated(record: ComputerDriverAutoUpdateRecord): void;
  random?: () => number;
  setTimer?: (run: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * Keeps the computer-control driver on the mirror's released version. Attempts
 * never overlap: the next one is scheduled only after the previous one settles,
 * paced by what it found (busy driver, network failure, install failure).
 */
export function startComputerDriverAutoUpdate(deps: ComputerDriverAutoUpdateSchedulerDeps): { stop(): void } {
  const random = deps.random ?? Math.random;
  const setTimer = deps.setTimer ?? ((run, delayMs) => {
    const timer = setTimeout(run, delayMs);
    timer.unref?.();
    return timer;
  });
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const installFailures = new Map<string, number>();
  let timer: unknown = null;
  let stopped = false;

  const schedule = (delayMs: number) => {
    if (stopped) return;
    timer = setTimer(() => {
      timer = null;
      void run();
    }, delayMs);
  };

  const run = async () => {
    let outcome: ComputerDriverAutoUpdateOutcome;
    try {
      outcome = await deps.attempt({
        shouldSkip: (version) => (installFailures.get(version) ?? 0) >= MAX_INSTALL_FAILURES_PER_VERSION,
      });
    } catch (err) {
      outcome = { kind: 'check-failed', message: err instanceof Error ? err.message : String(err) };
    }
    if (stopped) return;
    switch (outcome.kind) {
      case 'busy':
        schedule(BUSY_RETRY_MS);
        return;
      case 'check-failed':
        logger.debug('computer driver auto-update check failed', { message: outcome.message });
        schedule(CHECK_FAILED_RETRY_MS);
        return;
      case 'install-failed':
        installFailures.set(outcome.version, (installFailures.get(outcome.version) ?? 0) + 1);
        break;
      case 'updated':
        try {
          deps.onUpdated(outcome.record);
        } catch (err) {
          logger.warn('computer driver auto-update follow-up failed', {
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      default:
        break;
    }
    schedule(CHECK_INTERVAL_MS + random() * CHECK_JITTER_MS);
  };

  schedule(FIRST_CHECK_DELAY_MS + random() * FIRST_CHECK_JITTER_MS);
  return {
    stop() {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
  };
}
