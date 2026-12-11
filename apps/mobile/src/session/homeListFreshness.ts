export interface HomeListFreshnessToken {
  readonly epoch: number;
  readonly invalidation: number;
}

interface FreshRecord extends HomeListFreshnessToken {
  readonly boundedListEpoch: number | null;
}

export interface HomeListFreshness {
  capture(deviceId: string): HomeListFreshnessToken;
  markFresh(deviceId: string, token: HomeListFreshnessToken, boundedListEpoch?: number | null): void;
  isFresh(deviceId: string, listMutationEpoch?: number): boolean;
  invalidate(deviceId: string): void;
  invalidateAll(): void;
  clear(): void;
}

export function createHomeListFreshness(): HomeListFreshness {
  let epoch = 0;
  const invalidations = new Map<string, number>();
  const fresh = new Map<string, FreshRecord>();
  const tokenFor = (deviceId: string): HomeListFreshnessToken => ({
    epoch,
    invalidation: invalidations.get(deviceId) ?? 0,
  });
  const isCurrent = (deviceId: string, token: HomeListFreshnessToken) => {
    const current = tokenFor(deviceId);
    return token.epoch === current.epoch && token.invalidation === current.invalidation;
  };
  return {
    capture: tokenFor,
    markFresh(deviceId, token, boundedListEpoch = null) {
      if (isCurrent(deviceId, token)) fresh.set(deviceId, { ...token, boundedListEpoch });
      else fresh.delete(deviceId);
    },
    isFresh(deviceId, listMutationEpoch) {
      const record = fresh.get(deviceId);
      if (record === undefined || !isCurrent(deviceId, record)) return false;
      return record.boundedListEpoch === null || record.boundedListEpoch === listMutationEpoch;
    },
    invalidate(deviceId) {
      invalidations.set(deviceId, (invalidations.get(deviceId) ?? 0) + 1);
      fresh.delete(deviceId);
    },
    invalidateAll() {
      epoch += 1;
      fresh.clear();
    },
    clear() {
      epoch += 1;
      invalidations.clear();
      fresh.clear();
    },
  };
}

export const HOME_LIST_FOCUS_REUSE_MAX_MS = 10 * 60_000;

export type HomeListFocusReturnPlan =
  | { kind: 'full' }
  | { kind: 'refill'; deviceIds: string[] };

export function planHomeListFocusReturn(input: {
  forceFull: boolean;
  blurredAt: number | null;
  lastSyncedAt: number | null;
  now: number;
  deviceIds: readonly string[];
  freshness: HomeListFreshness;
  listMutationEpoch(deviceId: string): number;
}): HomeListFocusReturnPlan {
  const awayMs = input.blurredAt === null ? null : input.now - input.blurredAt;
  if (
    input.forceFull
    || awayMs === null
    || input.lastSyncedAt === null
    || awayMs < 0
    || awayMs >= HOME_LIST_FOCUS_REUSE_MAX_MS
  ) return { kind: 'full' };
  return {
    kind: 'refill',
    deviceIds: input.deviceIds.filter((deviceId) => (
      !input.freshness.isFresh(deviceId, input.listMutationEpoch(deviceId))
    )),
  };
}
