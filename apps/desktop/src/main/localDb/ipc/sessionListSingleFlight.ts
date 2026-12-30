export type SessionListStatusFilter = 'active' | 'archived' | null;

const inflight = new Map<string, Promise<unknown>>();

let revision = 0;

export function sessionListRevision(): number {
  return revision;
}

export function invalidateSessionListFlight(): void {
  revision++;
  inflight.clear();
}

export function buildSessionListFlightKey(input: {
  userId: string;
  clientEpoch: number;
  cap: number;
  statusFilter: SessionListStatusFilter;
  includePinned: boolean;
}): string {
  const status = input.statusFilter ?? 'all';
  return `${input.userId}|c${input.clientEpoch}|${status}|${input.cap}|${input.includePinned ? 'pinned' : 'plain'}`;
}

export function runSessionListSingleFlight<T>(key: string, run: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key);
  if (existing) return existing as Promise<T>;

  let flight: Promise<T>;
  try {
    flight = Promise.resolve(run()).finally(() => {
      if (inflight.get(key) === flight) inflight.delete(key);
    });
  } catch (err) {
    return Promise.reject(err);
  }
  inflight.set(key, flight);
  return flight;
}

export function resetSessionListSingleFlightForTests(): void {
  inflight.clear();
}
