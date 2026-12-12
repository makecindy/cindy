import { createLogger } from '../logger';

const log = createLogger('device-link-busy');

let busyProbe: (() => boolean) | null = null;
let lastReportedBusy = false;
let probeFailureLogged = false;

export function setBusyProbe(probe: (() => boolean) | null): void {
  busyProbe = probe;
  probeFailureLogged = false;
}

function probeBusy(): boolean | null {
  if (!busyProbe) return false;
  try {
    const busy = busyProbe();
    probeFailureLogged = false;
    return busy;
  } catch (err) {
    if (!probeFailureLogged) {
      probeFailureLogged = true;
      log.warn('busy probe unavailable; skipping presence ticks until it recovers', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return null;
  }
}

export function currentBusy(): boolean {
  return probeBusy() ?? false;
}

export function helloBusy(): boolean {
  const busy = currentBusy();
  lastReportedBusy = busy;
  return busy;
}

export function pollBusyChange(): boolean | null {
  const busy = probeBusy();
  if (busy === null) return null;
  if (busy === lastReportedBusy) return null;
  lastReportedBusy = busy;
  return busy;
}

export function resetBusyDedupe(): void {
  lastReportedBusy = false;
}

export const __testing = {
  reset(): void {
    busyProbe = null;
    lastReportedBusy = false;
    probeFailureLogged = false;
  },
  getLastReported: (): boolean => lastReportedBusy,
};
