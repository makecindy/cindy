/**
 * When the quota overview should re-read on its own: right after the earliest reset passes, so
 * tubes roll over without a refresh button. Kept apart from the service so it stays a plain function.
 */

import type { MenubarSourceInput } from '../menubar/snapshot.js';

export interface QuotaResetReads {
  providers: ReadonlySet<string>;
  remote: boolean;
  periodQuota: boolean;
}

function resetTimes(source: MenubarSourceInput): readonly (number | null)[] {
  if (source.kind === 'subscription' && !source.shared) return source.windows.map((window) => window.resetsAtMs);
  if (source.kind === 'balance' && source.quota) return [source.quota.resetsAtMs];
  return [];
}

export function quotaResetReads(sources: readonly MenubarSourceInput[], firstResetMs: number, nowMs: number): QuotaResetReads {
  const providers = new Set<string>();
  let remote = false;
  let periodQuota = false;
  for (const source of sources) {
    if (!resetTimes(source).some((atMs) => atMs !== null && atMs >= firstResetMs && atMs <= nowMs)) continue;
    if (source.kind === 'balance') periodQuota = true;
    else if (source.kind === 'subscription') {
      if (source.device) remote = true;
      else providers.add(source.providerId);
    }
  }
  return { providers, remote, periodQuota };
}

/**
 * Earliest future reset or display expiry across non-shared subscriptions and period quotas
 * (received shares manage their own expiry timer inside `SharedQuotaReader`).
 */
export function nextResetDeadlineMs(sources: readonly MenubarSourceInput[], nowMs: number): number | null {
  let earliest: number | null = null;
  const consider = (ms: number | null | undefined) => {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= nowMs) return;
    if (earliest === null || ms < earliest) earliest = ms;
  };
  for (const source of sources) {
    if (source.kind === 'subscription' && !source.shared) {
      for (const window of source.windows) consider(window.resetsAtMs ?? window.expiresAtMs);
    } else {
      for (const atMs of resetTimes(source)) consider(atMs);
    }
  }
  return earliest;
}
