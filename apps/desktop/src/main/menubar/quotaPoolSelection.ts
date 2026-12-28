import { extractAccountQuotaState, type QuotaPoolMemberInput } from '@cindy/maker-shared/quota-pool-math';
import type { MenubarSubscriptionInput } from './snapshot.js';

export interface QuotaReadingPriority {
  ready: boolean;
  identityKinds: number;
  updatedAtMs: number | null;
  stableId: string;
}

type PoolMemberSource = Pick<MenubarSubscriptionInput, 'accountKeys' | 'updatedAtMs'>;

export function identityKindCount(source: Pick<MenubarSubscriptionInput, 'accountKeys'> | undefined): number {
  if (!source?.accountKeys?.length) return 0;
  return new Set(source.accountKeys.map((key) => key.split(':', 2).join(':'))).size;
}

export function quotaPoolReadingPriority(
  member: QuotaPoolMemberInput,
  source: PoolMemberSource | undefined,
  nowMs: number,
): QuotaReadingPriority {
  const state = extractAccountQuotaState(member, nowMs);
  return {
    ready: state?.primaryEstimate?.status === 'ready',
    identityKinds: identityKindCount(source),
    updatedAtMs: source?.updatedAtMs ?? null,
    stableId: member.id,
  };
}

export function compareQuotaReadingPriority(a: QuotaReadingPriority, b: QuotaReadingPriority): number {
  if (a.ready !== b.ready) return a.ready ? -1 : 1;
  if (a.identityKinds !== b.identityKinds) return b.identityKinds - a.identityKinds;
  const aUpdated = a.updatedAtMs ?? -Infinity;
  const bUpdated = b.updatedAtMs ?? -Infinity;
  if (aUpdated !== bUpdated) return bUpdated - aUpdated;
  return a.stableId < b.stableId ? -1 : a.stableId > b.stableId ? 1 : 0;
}

export function orderQuotaPoolMembers(
  members: readonly QuotaPoolMemberInput[],
  nowMs: number,
  sourceOf: (member: QuotaPoolMemberInput) => PoolMemberSource | undefined,
): QuotaPoolMemberInput[] {
  const ordered = [...members];
  const positions = new Map<string, number[]>();
  const priorities = new Map<QuotaPoolMemberInput, QuotaReadingPriority>();
  for (const [index, member] of members.entries()) {
    const key = member.dedupeKey?.trim();
    if (!key) continue;
    const indices = positions.get(key) ?? [];
    indices.push(index);
    positions.set(key, indices);
    priorities.set(member, quotaPoolReadingPriority(member, sourceOf(member), nowMs));
  }
  for (const indices of positions.values()) {
    if (indices.length < 2) continue;
    const sorted = indices
      .map((index) => members[index]!)
      .sort((a, b) => compareQuotaReadingPriority(priorities.get(a)!, priorities.get(b)!));
    indices.forEach((index, position) => {
      ordered[index] = sorted[position]!;
    });
  }
  return ordered;
}

export function earliestExpiringPerAccountDeterministic<
  T extends { key: string; resetsAt: number; priority: QuotaReadingPriority },
>(items: readonly T[]): T[] {
  const byKey = new Map<string, T>();
  for (const item of items) {
    const current = byKey.get(item.key);
    if (
      !current
      || item.resetsAt < current.resetsAt
      || (item.resetsAt === current.resetsAt && compareQuotaReadingPriority(item.priority, current.priority) < 0)
    ) {
      byKey.set(item.key, item);
    }
  }
  return [...byKey.values()];
}
