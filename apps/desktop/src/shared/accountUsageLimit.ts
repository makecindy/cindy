/** Pure quota checks shared by automatic continuation and provider-group routing. */
import { matchScopedWindowForModel, type ClaudeSubscriptionUsageSnapshot } from '@cindy/maker-shared/subscription-usage';

export interface AccountUsageLimit {
  limited: boolean;
  /** Latest reset among exhausted windows; null if any exhausted window has no reset. */
  resetAtMs: number | null;
}

export interface UsageWindow {
  usedPercent: number;
  resetsAtSec: number | null | undefined;
}

/** Expired windows cannot keep an account blocked; unknown resets cannot borrow another window's reset. */
export function accountUsageLimitFromExhaustedResets(
  resetsMs: readonly (number | null)[],
  nowMs: number,
): AccountUsageLimit {
  let latest: number | null = null;
  for (const reset of resetsMs) {
    if (reset === null || !Number.isFinite(reset) || reset <= 0) return { limited: true, resetAtMs: null };
    if (reset > nowMs && (latest === null || reset > latest)) latest = reset;
  }
  return { limited: latest !== null, resetAtMs: latest };
}

export function accountUsageLimitFromWindows(windows: readonly UsageWindow[], nowMs: number): AccountUsageLimit {
  const exhausted = windows.filter(w => w.usedPercent >= 100);
  const resetsMs = exhausted.map(w => typeof w.resetsAtSec === 'number' ? w.resetsAtSec * 1000 : null);
  return accountUsageLimitFromExhaustedResets(resetsMs, nowMs);
}

/** Only this model's scoped weekly window can restrict the selected model. */
export function claudeAccountUsageLimit(
  snapshot: ClaudeSubscriptionUsageSnapshot | null,
  modelId?: string | null,
  nowMs = Date.now(),
): AccountUsageLimit | null {
  if (!snapshot) return null;
  const scoped = matchScopedWindowForModel(snapshot.scoped, modelId);
  const windows: UsageWindow[] = [snapshot.fiveHour, snapshot.sevenDay, scoped]
    .filter((w): w is NonNullable<typeof w> => !!w && typeof w.utilization === 'number')
    .map((w) => ({ usedPercent: w.utilization, resetsAtSec: w.resetsAt }));
  const claimedWindow = snapshot.representativeClaim === 'five_hour' ? snapshot.fiveHour
    : snapshot.representativeClaim === 'seven_day' ? snapshot.sevenDay : null;
  if (snapshot.usingOverage === true) {
    const reset = claudeOveragePlanReset(snapshot);
    if (reset !== null || !windows.some(window => window.usedPercent >= 100
      && (window.resetsAtSec == null || window.resetsAtSec * 1000 > nowMs))) {
      windows.push({ usedPercent: 100, resetsAtSec: reset });
    }
  } else if (snapshot.rateLimitStatus === 'rejected' && claimedWindow) {
    windows.push({ usedPercent: 100, resetsAtSec: claimedWindow.resetsAt });
  }
  return windows.length === 0 ? null : accountUsageLimitFromWindows(windows, nowMs);
}

export function claudeOveragePlanReset(snapshot: ClaudeSubscriptionUsageSnapshot): number | null {
  const claim = snapshot.representativeClaim;
  if (claim === 'five_hour' || claim === 'seven_day') {
    return (claim === 'five_hour' ? snapshot.fiveHour : snapshot.sevenDay)?.resetsAt ?? null;
  }
  const exhausted = [snapshot.fiveHour, snapshot.sevenDay].filter(window => (window?.utilization ?? 0) >= 100);
  return exhausted.length && exhausted.every(window => window?.resetsAt != null)
    ? Math.max(...exhausted.map(window => window!.resetsAt!)) : null;
}
