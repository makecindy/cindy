import { localizeSubscriptionAccountError } from './errorRedaction.js';
import { resetTimeLevel, willLeaveQuotaUnused } from './quotaLevel';

export function isPiSubscriptionModelId(model: string): boolean {
  return /^chatgpt\/[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.-]*)*$/.test(model);
}

export function piSubscriptionCatalogMissModel(message: string): string | undefined {
  const model = /(?:^|: Error: )(?:\[IPC_ERROR\]\s*)?(?:(?:LAZY_CREATE_FAILED|REHYDRATE_FAILED):\s*)?Model '([^'\r\n]+)' is unavailable in the current Pi catalog\.$/.exec(message)?.[1];
  return model && isPiSubscriptionModelId(model) ? model : undefined;
}

export const localizeSubscriptionSelectionError: typeof localizeSubscriptionAccountError = (message, translate, locale) =>
  localizeSubscriptionAccountError(message, translate, locale)
    ?? (piSubscriptionCatalogMissModel(message) ? translate('chat.subscriptionAccountError.poolUnavailable') : null);

export function selectableSubscriptionAccount<
  T extends {
    id?: string;
    paused: boolean;
    status: string;
    running: number;
    limit: number;
    identity?: string;
  },
>(
  pool: {
    configured: boolean;
    accounts: readonly T[];
    boundAccountId?: string | null;
  },
  taskScoped = false,
): T | null | undefined {
  if (!pool.configured) return undefined;
  if (taskScoped && pool.boundAccountId === undefined) return null;
  if (pool.boundAccountId)
    return (
      pool.accounts.find((account) => account.id === pool.boundAccountId) ??
      null
    );
  const available = pool.accounts.filter(
    (account) =>
      !account.paused &&
      account.status === "ready" &&
      account.running < account.limit,
  );
  return available.length === 1 && available[0].identity?.trim()
    ? available[0]
    : null;
}

export function subscriptionQuotaAccounts<
  T extends {
    id?: string;
    paused: boolean;
    status: string;
  },
>(pool: {
  accounts: readonly T[];
  boundAccountId?: string | null;
}): readonly T[] {
  if (pool.boundAccountId)
    return pool.accounts.filter(
      (account) => account.id === pool.boundAccountId,
    );
  return pool.accounts.filter(
    (account) =>
      !account.paused &&
      (account.status === "ready" || account.status === "limited"),
  );
}

export function subscriptionQuotaOverview(
  accounts: readonly {
    remaining?: number | null;
    resetsAt?: number | null;
    weight?: number | null;
    usableRemaining?: number | null;
  }[],
  nowMs: number,
) {
  const members = accounts.map((account) => {
    const resetMs =
      typeof account.resetsAt === "number" &&
      Number.isFinite(account.resetsAt) &&
      account.resetsAt > 0
        ? account.resetsAt * 1000
        : null;
    const remaining =
      typeof account.remaining === "number" &&
      Number.isFinite(account.remaining) &&
      (resetMs === null || resetMs > nowMs)
        ? Math.round(Math.max(0, Math.min(100, account.remaining)))
        : null;
    const weight =
      typeof account.weight === "number" &&
      Number.isFinite(account.weight) &&
      account.weight > 0
        ? account.weight
        : 1;
    const leftMs = resetMs === null ? 0 : resetMs - nowMs;
    const usable = account.usableRemaining === undefined ? remaining : account.usableRemaining;
    const reminderRemaining = remaining !== null && typeof usable === 'number' && Number.isFinite(usable)
      ? Math.max(0, Math.min(remaining, Math.round(usable)))
      : 0;
    const resetLevel = resetTimeLevel(leftMs, reminderRemaining > 0 && remaining !== null && willLeaveQuotaUnused({
      usedPercent: 100 - remaining, windowMs: 7 * 24 * 60 * 60_000, leftMs,
    }));
    return { remaining, resetLevel, resetSoon: resetLevel !== 'normal', reminderRemaining, weight };
  });
  const nextResetIndex = members.reduce<number | null>((earliest, member, index) => {
    if (!member.resetSoon) return earliest;
    return earliest === null || accounts[index].resetsAt! < accounts[earliest].resetsAt!
      ? index : earliest;
  }, null);
  const resetMs = nextResetIndex === null ? null : accounts[nextResetIndex].resetsAt! * 1000 - nowMs;
  const resetHours = resetMs === null ? 0 : Math.floor(resetMs / 3_600_000);
  const resetTime = resetMs === null ? null : resetHours > 0
    ? `${resetHours}h` : `${Math.max(1, Math.ceil(resetMs / 60_000))}m`;
  const totalWeight = members.reduce((sum, member) => sum + member.weight, 0);
  return {
    members: members.map(({ weight: _w, ...rest }) => rest),
    nextResetIndex,
    reset: nextResetIndex === null ? null : {
      remaining: members[nextResetIndex].reminderRemaining, time: resetTime!, level: members[nextResetIndex].resetLevel,
    },
    average:
      members.length && totalWeight > 0 && members.every((member) => member.remaining !== null)
        ? Math.round(
            members.reduce((sum, member) => sum + member.remaining! * member.weight, 0) /
              totalWeight,
          )
        : null,
    resetSoonCount: members.filter((member) => member.resetSoon).length,
  };
}
