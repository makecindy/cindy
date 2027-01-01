import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { createPowerConstraintTracker, parseMacPower, type PowerSample } from './powerConstraintCore.js';
import type { ResourceGovernor } from './governorCore.js';

const run = promisify(execFile);
const POLL_INTERVAL_MS = 60_000;
const READ_OPTIONS = { timeout: 5_000, maxBuffer: 512 * 1024 };

export async function readMacPower(): Promise<PowerSample> {
  const [battery, settings] = await Promise.all([
    run('/usr/sbin/ioreg', ['-rn', 'AppleSmartBattery'], READ_OPTIONS),
    run('/usr/bin/pmset', ['-g'], READ_OPTIONS),
  ]);
  return parseMacPower(battery.stdout, settings.stdout);
}

export interface PowerConstraintMonitorDeps {
  governor: Pick<ResourceGovernor, 'wantsPowerSamples' | 'setPowerReason'>;
  log: { info(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
  platform?: NodeJS.Platform;
  read?: () => Promise<PowerSample>;
  now?: () => number;
}

export function startPowerConstraintMonitor(deps: PowerConstraintMonitorDeps): { poll(): Promise<void>; stop(): void } {
  if ((deps.platform ?? process.platform) !== 'darwin') return { poll: async () => {}, stop: () => {} };
  const read = deps.read ?? readMacPower;
  const now = deps.now ?? Date.now;
  let tracker = createPowerConstraintTracker();
  let reported: string | null = null;
  let polling = false;
  let failing = false;
  let stopped = false;

  async function poll(): Promise<void> {
    if (polling || stopped) return;
    polling = true;
    try {
      if (!deps.governor.wantsPowerSamples()) {
        tracker = createPowerConstraintTracker();
        reported = null;
        deps.governor.setPowerReason(null);
        return;
      }
      const reason = tracker.observe(await read(), now());
      failing = false;
      if (stopped) return;
      if (reason !== reported) deps.log.info('power constraint changed', { from: reported ?? 'none', to: reason ?? 'none' });
      reported = reason;
      deps.governor.setPowerReason(reason);
    } catch (error) {
      if (!failing) deps.log.warn('power state unavailable', { code: String((error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN') });
      failing = true;
    } finally {
      polling = false;
    }
  }

  const timer = setInterval(() => { void poll(); }, POLL_INTERVAL_MS);
  timer.unref?.();
  void poll();
  return {
    poll,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
