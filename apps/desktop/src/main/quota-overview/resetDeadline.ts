/**
 * When the quota overview should re-read on its own: right after the earliest reset passes, so
 * tubes roll over without a refresh button. Kept apart from the service so it stays a plain function.
 */

import type { MenubarSourceInput } from '../menubar/snapshot.js';

/**
 * Earliest future reset timestamp across non-shared subscription windows and period quotas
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
      for (const window of source.windows) consider(window.resetsAtMs);
    } else if (source.kind === 'balance') {
      consider(source.quota?.resetsAtMs);
    }
  }
  return earliest;
}
