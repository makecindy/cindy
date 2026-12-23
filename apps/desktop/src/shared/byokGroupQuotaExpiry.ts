import type { ByokQuotaGroup } from './modelAccess.js';

function resetTime(group: ByokQuotaGroup): number {
  return group.resetAt === null ? Infinity : Date.parse(group.resetAt);
}

export function earliestQuotaReset(groups: readonly ByokQuotaGroup[]): number {
  return groups.reduce((earliest, group) => Math.min(earliest, resetTime(group)), Infinity);
}

export function unexpiredQuotaGroups(groups: readonly ByokQuotaGroup[], now: number): ByokQuotaGroup[] {
  return groups.filter(group => now < resetTime(group));
}
