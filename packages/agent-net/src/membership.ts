import type { PeerRule } from './socketPorts.js';

export interface AgentNetMembershipPorts {
  readDeviceLinkDeviceIds(): Promise<readonly string[] | null>;
  apply(rule: PeerRule): void;
  active(): boolean;
  registrationPending?(): boolean;
  now?(): number;
  random?(): number;
  log?: { info(message: string): void };
}

export const MEMBERSHIP_READ_MIN_INTERVAL_MS = 10_000;
export const MEMBERSHIP_RECHECK_INTERVAL_MS = 60_000;
export const MEMBERSHIP_PERIODIC_MS = 5 * 60_000;
export const MEMBERSHIP_RETRY_FIRST_MS = 10_000;

export class AgentNetMembership {
  private directory = new Map<string, boolean>();
  private listed: { ids: ReadonlySet<string>; at: number; registrationPending: boolean } | null = null;
  private removedHere = new Map<string, number>();
  private excludedIds: ReadonlySet<string> = new Set();
  private current: PeerRule = { allowed: null, refused: [] };
  private reading: Promise<void> | null = null;
  private lastReadAt = Number.NEGATIVE_INFINITY;
  private deferred: ReturnType<typeof setTimeout> | null = null;
  private lastRecheckAt = Number.NEGATIVE_INFINITY;
  private background: ReturnType<typeof setTimeout> | null = null;
  private retryMs = MEMBERSHIP_RETRY_FIRST_MS;
  private lastReadFailed = false;
  private epoch = 0;
  private resetAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly ports: AgentNetMembershipPorts) {}

  private now(): number { return this.ports.now?.() ?? Date.now(); }

  excluded(): ReadonlySet<string> { return this.excludedIds; }

  rule(): PeerRule { return this.current; }

  hasDeviceList(): boolean { return this.listed !== null; }

  listPredatesRegistration(): boolean { return this.listed?.registrationPending === true; }

  lists(deviceId: string): boolean | null { return this.listed ? this.listed.ids.has(deviceId) : null; }

  noteDirectory(members: Iterable<{ deviceId: string; online: boolean }>): void {
    const next = new Map<string, boolean>();
    let check = false, recheck = false;
    for (const { deviceId, online } of members) {
      const was = this.directory.get(deviceId);
      next.set(deviceId, online);
      if (was === undefined && !this.listed?.ids.has(deviceId)) check = true;
      if (online && was === false && this.excludedIds.has(deviceId)) recheck = true;
    }
    this.directory = next;
    this.recompute();
    if (!check && recheck && this.now() - this.lastRecheckAt >= MEMBERSHIP_RECHECK_INTERVAL_MS) { this.lastRecheckAt = this.now(); check = true; }
    if (check) this.requestRead();
    if (!this.background && !this.reading) this.scheduleBackground();
  }

  prime(): Promise<void> {
    this.requestRead();
    if (!this.background && !this.reading) this.scheduleBackground();
    return this.reading ?? Promise.resolve();
  }

  noteDeviceList(ids: Iterable<string>, startedAt = this.now(), registrationPending = false): void {
    if (startedAt < this.resetAt) return;
    if (this.listed && this.listed.at > startedAt) return;
    this.listed = { ids: new Set(ids), at: startedAt, registrationPending };
    this.lastReadAt = Math.max(this.lastReadAt, startedAt);
    this.lastReadFailed = false;
    for (const [id, removedAt] of this.removedHere) if (removedAt < startedAt) this.removedHere.delete(id);
    this.recompute();
  }

  noteRemoved(deviceId: string): void {
    this.removedHere.set(deviceId, this.now());
    this.recompute();
  }

  refresh(): Promise<void> {
    if (this.reading) return this.reading;
    if (this.deferred) { clearTimeout(this.deferred); this.deferred = null; }
    const startedAt = this.now();
    const registrationPending = this.ports.registrationPending?.() === true;
    this.lastReadAt = startedAt;
    const epoch = this.epoch;
    const reading = (async () => {
      let ids: readonly string[] | null = null;
      try { ids = await this.ports.readDeviceLinkDeviceIds(); } catch { ids = null; }
      if (epoch !== this.epoch) return;
      this.lastReadFailed = !ids;
      if (ids) this.noteDeviceList(ids, startedAt, registrationPending);
    })().finally(() => {
      if (this.reading === reading) this.reading = null;
      if (epoch === this.epoch) this.scheduleBackground();
    });
    this.reading = reading;
    return reading;
  }

  reset(): void {
    this.epoch++;
    this.resetAt = this.now();
    if (this.deferred) { clearTimeout(this.deferred); this.deferred = null; }
    if (this.background) { clearTimeout(this.background); this.background = null; }
    this.retryMs = MEMBERSHIP_RETRY_FIRST_MS;
    this.lastReadFailed = false;
    this.directory.clear();
    this.listed = null;
    this.removedHere.clear();
    this.reading = null;
    this.lastReadAt = Number.NEGATIVE_INFINITY;
    this.lastRecheckAt = Number.NEGATIVE_INFINITY;
    this.recompute();
  }

  private requestRead(): void {
    if (this.deferred) return;
    const wait = this.lastReadAt + MEMBERSHIP_READ_MIN_INTERVAL_MS - this.now();
    if (wait <= 0 && !this.reading) { void this.refresh(); return; }
    const epoch = this.epoch;
    this.deferred = setTimeout(() => {
      this.deferred = null;
      if (epoch !== this.epoch) return;
      if (this.reading) { void this.reading.then(() => { if (epoch === this.epoch) this.requestRead(); }); return; }
      void this.refresh();
    }, Math.max(wait, 0));
    (this.deferred as { unref?: () => void }).unref?.();
  }

  private scheduleBackground(): void {
    if (this.background) { clearTimeout(this.background); this.background = null; }
    if (!this.ports.active()) return;
    const refusedOnline = [...this.excludedIds].some((id) => this.directory.get(id) === true);
    let delay: number;
    if (!this.listed || this.lastReadFailed || refusedOnline) {
      delay = this.retryMs;
      this.retryMs = Math.min(this.retryMs * 2, MEMBERSHIP_PERIODIC_MS);
    } else {
      this.retryMs = MEMBERSHIP_RETRY_FIRST_MS;
      delay = MEMBERSHIP_PERIODIC_MS * (0.8 + 0.4 * (this.ports.random?.() ?? Math.random()));
    }
    const epoch = this.epoch;
    this.background = setTimeout(() => {
      this.background = null;
      if (epoch !== this.epoch || !this.ports.active()) return;
      if (this.reading) { void this.reading.then(() => { if (epoch === this.epoch && !this.background) this.scheduleBackground(); }); return; }
      void this.refresh();
    }, Math.max(delay, MEMBERSHIP_READ_MIN_INTERVAL_MS));
    (this.background as { unref?: () => void }).unref?.();
  }

  private recompute(): void {
    const listed = this.listed;
    const refused = [...this.removedHere].filter(([, removedAt]) => !listed || listed.at <= removedAt).map(([id]) => id);
    const rule: PeerRule = { allowed: listed ? [...listed.ids] : null, refused };
    const accepted = (id: string) => !refused.includes(id) && (!listed || listed.ids.has(id));
    const next = new Set([...this.directory.keys()].filter((id) => !accepted(id)));
    const sameList = (a: readonly string[] | null, b: readonly string[] | null) =>
      a === b || (!!a && !!b && a.length === b.length && a.every((id) => b.includes(id)));
    if (sameList(rule.allowed, this.current.allowed) && sameList(rule.refused, this.current.refused)) { this.excludedIds = next; return; }
    const added = [...next].filter((id) => !this.excludedIds.has(id)), released = [...this.excludedIds].filter((id) => !next.has(id));
    this.excludedIds = next;
    this.current = rule;
    if (added.length || released.length) {
      this.ports.log?.info(`agent-net membership: refusing ${next.size} device(s) not in the Device Link device list`
        + (added.length ? ` added=${added.map((id) => id.slice(0, 8)).join(',')}` : '')
        + (released.length ? ` released=${released.map((id) => id.slice(0, 8)).join(',')}` : ''));
    }
    this.ports.apply(rule);
  }
}
