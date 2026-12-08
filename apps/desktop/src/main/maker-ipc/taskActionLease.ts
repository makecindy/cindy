export const TASK_ACTION_LEASE_VERSION = 1;
export const TASK_ACTION_LEASE_ACTION = 'task-action-lease';
export const TASK_ACTION_LEASE_RENEW_INTERVAL_MS = 10_000;
export const TASK_ACTION_LEASE_MAX_IDS = 256;

const LEASE_FRESH_MS = 25_000;
const LEASE_RENEWAL_WAIT_MS = 20_000;
const LEASE_LIFETIME_MS = 60 * 60_000;
const SETTLED_RETENTION_MS = 10 * 60_000;
const MAX_LEASES = 1024;

type LeaseState = 'active' | 'revoked' | 'settled';

interface Lease {
  openedAt: number;
  renewedAt: number;
  state: LeaseState;
  settledAt?: number;
  waiters: Set<() => void>;
  onDrop?: () => void;
}

export interface TaskActionLeaseRenewal {
  settled: string[];
  unknown: string[];
}

export class TaskActionLeaseBook {
  private readonly leases = new Map<string, Lease>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly wait: (ms: number, wake: (resolve: () => void) => () => void) => Promise<void> = waitFor,
  ) {}

  open(controller: string, receiptId: string, onDrop?: () => void): 'opened' | 'duplicate' | 'full' {
    this.purge();
    const key = leaseKey(controller, receiptId);
    if (this.leases.has(key)) return 'duplicate';
    if (this.leases.size >= MAX_LEASES) return 'full';
    const at = this.now();
    this.leases.set(key, { openedAt: at, renewedAt: at, state: 'active', waiters: new Set(), onDrop });
    return 'opened';
  }

  async assertCurrent(controller: string, receiptId: string): Promise<void> {
    const key = leaseKey(controller, receiptId);
    const lease = this.leases.get(key);
    if (!lease || !this.isLive(lease)) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
    if (this.isFresh(lease)) return;
    await this.wait(LEASE_RENEWAL_WAIT_MS, (resolve) => {
      lease.waiters.add(resolve);
      return () => { lease.waiters.delete(resolve); };
    });
    if (this.leases.get(key) !== lease || !this.isLive(lease) || !this.isFresh(lease))
      throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
  }

  settle(controller: string, receiptId: string): void {
    const lease = this.leases.get(leaseKey(controller, receiptId));
    if (!lease || lease.state === 'settled') return;
    lease.state = 'settled';
    lease.settledAt = this.now();
    wake(lease);
  }

  renew(controller: string, input: { renew: readonly string[]; revoke: readonly string[] }): TaskActionLeaseRenewal {
    this.purge();
    const at = this.now();
    for (const receiptId of input.revoke) {
      const key = leaseKey(controller, receiptId);
      const lease = this.leases.get(key);
      if (!lease) continue;
      if (lease.state === 'active') lease.state = 'revoked';
      wake(lease);
      if (lease.state === 'settled') release(lease);
    }
    const settled: string[] = [];
    const unknown: string[] = [];
    for (const receiptId of input.renew) {
      const key = leaseKey(controller, receiptId);
      const lease = this.leases.get(key);
      if (!lease) {
        unknown.push(receiptId);
        continue;
      }
      if (lease.state === 'active' && this.isLive(lease)) {
        lease.renewedAt = at;
        wake(lease);
        continue;
      }
      settled.push(receiptId);
      if (lease.state === 'settled') release(lease);
    }
    return { settled, unknown };
  }

  private isLive(lease: Lease): boolean {
    return lease.state === 'active' && this.now() - lease.openedAt < LEASE_LIFETIME_MS;
  }

  private isFresh(lease: Lease): boolean {
    const age = this.now() - lease.renewedAt;
    return age >= 0 && age <= LEASE_FRESH_MS;
  }

  private drop(key: string, lease: Lease): void {
    if (this.leases.get(key) !== lease) return;
    this.leases.delete(key);
    wake(lease);
    release(lease);
  }

  private purge(): void {
    const at = this.now();
    for (const [key, lease] of this.leases) {
      const expired = at - lease.openedAt >= LEASE_LIFETIME_MS + SETTLED_RETENTION_MS;
      const settledLongAgo = lease.state === 'settled' && at - (lease.settledAt ?? at) >= SETTLED_RETENTION_MS;
      if (expired || settledLongAgo) this.drop(key, lease);
    }
  }
}

export function readTaskActionLeaseIds(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > TASK_ACTION_LEASE_MAX_IDS) return null;
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0 || item.length > 128) return null;
    ids.push(item);
  }
  return ids;
}

function leaseKey(controller: string, receiptId: string): string {
  return JSON.stringify([controller, receiptId]);
}

function release(lease: Lease): void {
  const onDrop = lease.onDrop;
  lease.onDrop = undefined;
  onDrop?.();
}

function wake(lease: Lease): void {
  const waiters = [...lease.waiters];
  lease.waiters.clear();
  for (const resolve of waiters) resolve();
}

function waitFor(ms: number, wakeOn: (resolve: () => void) => () => void): Promise<void> {
  return new Promise((resolve) => {
    let release = (): void => undefined;
    const timer = setTimeout(() => { release(); resolve(); }, ms);
    (timer as { unref?: () => void }).unref?.();
    release = wakeOn(() => { clearTimeout(timer); release(); resolve(); });
  });
}
