/** Boundary for the official `bl usage token-plan --output json` reader.
 * This is a console account's personal subscription, never a model-Key balance.
 */

export { isBailianPersonalUsageRoute } from '../../shared/bailianPersonalUsage.js';

export interface BailianPersonalQuota {
  usedPercent: number;
  resetsAt: number | null;
}

/** The official CLI emits a fraction and an epoch-millisecond timestamp, not a percentage. */
export function parseBailianPersonalQuota(value: unknown, now: number): BailianPersonalQuota | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const ratio = row.per1MonthPercentage;
  if (row.hasQuotaData === false || typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) {
    return null;
  }
  const reset = row.per1MonthResetTime;
  if (reset === undefined || reset === null) return { usedPercent: ratio * 100, resetsAt: null };
  if (typeof reset !== 'number' || !Number.isSafeInteger(reset) || reset <= now || reset > 8.64e15) return null;
  return { usedPercent: ratio * 100, resetsAt: reset };
}

export type BailianPersonalQuotaRead =
  | { status: 'unbound' }
  | { status: 'unavailable' }
  | { status: 'ready'; quota: BailianPersonalQuota };

/**
 * The caller owns the local console connection and returns an opaque binding
 * revision covering Cindy owner, model connection and console identity. The
 * static CLI command uses that specific connection, never an ambient login.
 */
export async function readBoundBailianPersonalQuota(deps: {
  bindingRevision: () => string | undefined;
  readOfficialCli: (revision: string) => Promise<unknown>;
  now: () => number;
}): Promise<BailianPersonalQuotaRead> {
  const revision = deps.bindingRevision();
  if (!revision) return { status: 'unbound' };
  try {
    const raw = await deps.readOfficialCli(revision);
    if (revision !== deps.bindingRevision()) return { status: 'unbound' };
    const quota = parseBailianPersonalQuota(raw, deps.now());
    return quota ? { status: 'ready', quota } : { status: 'unavailable' };
  } catch {
    return revision === deps.bindingRevision() ? { status: 'unavailable' } : { status: 'unbound' };
  }
}
