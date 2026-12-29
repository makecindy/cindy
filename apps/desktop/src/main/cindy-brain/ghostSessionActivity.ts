export interface GhostSessionActivityDeps {
  broadcast(sessionId: string, busy: boolean): void;
  scheduleTimeout?(fn: () => void, ms: number): unknown;
  cancelTimeout?(handle: unknown): void;
  log?: {
    debug(msg: string, meta?: Record<string, unknown>): void;
    warn(msg: string, meta?: Record<string, unknown>): void;
  };
}

export const GHOST_SESSION_ACTIVITY_TTL_MS = 180_000;

export interface CardClick {
  callId: string;
  spawnCallId: string;
  form?: boolean;
}

export interface CardClickUpdate {
  clickId: string;
  answered: boolean;
}

export interface SettledCardClick extends CardClick, CardClickUpdate {}

interface ActivityEntry {
  sessionId?: string;
  runtimeId?: string;
  timer: unknown;
  click?: CardClick;
  hasOwnCard?: boolean;
}

export class GhostSessionActivityTracker {
  private readonly entries = new Map<string, ActivityEntry>();
  private readonly sessionKeys = new Map<string, Set<string>>();

  constructor(private readonly deps: GhostSessionActivityDeps) {}

  private schedule(fn: () => void, ms: number): unknown {
    return this.deps.scheduleTimeout ? this.deps.scheduleTimeout(fn, ms) : setTimeout(fn, ms);
  }

  private cancel(handle: unknown): void {
    if (this.deps.cancelTimeout) this.deps.cancelTimeout(handle);
    else clearTimeout(handle as ReturnType<typeof setTimeout>);
  }

  isSessionBusy(sessionId: string): boolean {
    return (this.sessionKeys.get(sessionId)?.size ?? 0) > 0;
  }

  anySessionBusy(): boolean {
    for (const keys of this.sessionKeys.values()) {
      if (keys.size > 0) return true;
    }
    return false;
  }

  activeCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) if (entry.sessionId !== undefined) count += 1;
    return count;
  }

  isActive(key: string): boolean {
    return this.entries.get(key)?.sessionId !== undefined;
  }

  hasActivityForRuntime(runtimeId: string): boolean {
    for (const entry of this.entries.values()) {
      if (entry.sessionId !== undefined && entry.runtimeId === runtimeId) return true;
    }
    return false;
  }

  begin(key: string, sessionId: string, runtimeId?: string, click?: CardClick): void {
    const existing = this.entries.get(key);
    if (existing) this.renew(key, existing);
    if (existing?.sessionId !== undefined) return;
    if (existing) Object.assign(existing, { sessionId, runtimeId, click });
    else this.entries.set(key, { sessionId, runtimeId, timer: this.armTtl(key), click });
    let keys = this.sessionKeys.get(sessionId);
    if (!keys) {
      keys = new Set();
      this.sessionKeys.set(sessionId, keys);
    }
    keys.add(key);
    if (keys.size === 1) {
      this.deps.log?.debug('ghost session activity: busy', { sessionId, key });
      this.deps.broadcast(sessionId, true);
    }
  }

  noteCardUpdate(key: string, sessionId: string | null, state: 'working' | 'done' | null, runtimeId?: string): void {
    if (state === 'done') {
      this.end(key);
      return;
    }
    for (const [clickId, entry] of this.entries) {
      if (!entry.click) continue;
      const { callId, spawnCallId, form } = entry.click;
      if (spawnCallId === key && callId !== key) entry.hasOwnCard = true;
      if (entry.sessionId !== undefined && (spawnCallId === key || (form && callId === key))) this.renew(clickId, entry);
    }
    const existing = this.entries.get(key);
    if (existing) this.renew(key, existing);
    else if (state === 'working' && sessionId) this.begin(key, sessionId, runtimeId);
  }

  captureUpdate(callId: string, state: 'working' | 'done' | null, current: CardClickUpdate | null): () => void {
    const candidates = [...this.entries].filter(([clickId, { click, hasOwnCard }]) =>
      click && (click.callId === callId ? !hasOwnCard : click.spawnCallId === callId) &&
      (current?.clickId !== clickId || current.answered));
    const answered = candidates.find(([clickId]) => clickId === current?.clickId);
    let target: (typeof candidates)[number] | undefined;
    if (state === 'done') {
      target = candidates.find(([, entry]) => entry.sessionId === undefined) ?? answered ?? candidates[0];
    } else if (candidates.length === 1 && (answered || (state === 'working' && candidates[0]![1].click!.callId !== callId))) {
      target = candidates[0];
    }
    return () => {
      if (!target) return;
      const [clickId, entry] = target;
      if (this.entries.get(clickId) !== entry || (entry.hasOwnCard && entry.click!.callId === callId)) return;
      this.end(clickId);
      if (state !== 'done') return;
      for (const [otherId, other] of candidates) {
        if (this.isActive(otherId) && this.entries.get(otherId) === other) this.renew(otherId, other);
      }
    };
  }

  settleClick({ clickId, callId, spawnCallId, answered }: SettledCardClick): void {
    if (answered) {
      this.end(clickId);
      return;
    }
    const entry = this.entries.get(clickId);
    if (!entry) {
      this.entries.set(clickId, { click: { callId, spawnCallId }, timer: this.armTtl(clickId) });
      return;
    }
    this.renew(clickId, entry);
    this.leaveSession(clickId, entry);
  }

  end(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.cancel(entry.timer);
    this.entries.delete(key);
    this.leaveSession(key, entry);
  }

  private leaveSession(key: string, entry: ActivityEntry): void {
    const { sessionId } = entry;
    if (sessionId === undefined) return;
    entry.sessionId = undefined;
    const keys = this.sessionKeys.get(sessionId);
    if (!keys?.delete(key) || keys.size > 0) return;
    this.sessionKeys.delete(sessionId);
    this.deps.log?.debug('ghost session activity: idle', { sessionId, key });
    this.deps.broadcast(sessionId, false);
  }

  private renew(key: string, entry: ActivityEntry): void {
    this.cancel(entry.timer);
    entry.timer = this.armTtl(key);
  }

  private armTtl(key: string): unknown {
    return this.schedule(() => {
      if (this.isActive(key)) this.deps.log?.warn('ghost session activity: ttl expired', { key });
      this.end(key);
    }, GHOST_SESSION_ACTIVITY_TTL_MS);
  }
}
