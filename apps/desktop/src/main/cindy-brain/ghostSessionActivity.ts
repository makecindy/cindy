import { GHOST_CARD_SPAWN_SEP } from '../../shared/ghost.js';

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

interface ActivityEntry {
  sessionId: string;
  runtimeId?: string;
  timer: unknown;
  updated?: boolean;
  working?: boolean;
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
    return this.entries.size;
  }

  isActive(key: string): boolean {
    return this.entries.has(key);
  }

  hasActivityForRuntime(runtimeId: string): boolean {
    for (const entry of this.entries.values()) {
      if (entry.runtimeId === runtimeId) return true;
    }
    return false;
  }

  begin(key: string, sessionId: string, runtimeId?: string): void {
    const existing = this.entries.get(key);
    if (existing) {
      this.cancel(existing.timer);
      existing.timer = this.armTtl(key);
      return;
    }
    this.entries.set(key, { sessionId, runtimeId, timer: this.armTtl(key) });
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

  noteCardUpdate(key: string, sessionId: string | null, state: 'working' | 'done' | null, runtimeId?: string, clickKey?: string): void {
    if (state === 'done') {
      this.end(key);
      if (clickKey !== undefined) this.endClick(clickKey, key);
      else this.endClicksAnsweredInPlace(key);
      return;
    }
    const existing = this.entries.get(key);
    if (existing) {
      existing.updated = true;
      if (state === 'working') existing.working = true;
      this.cancel(existing.timer);
      existing.timer = this.armTtl(key);
      return;
    }
    if (state === 'working' && sessionId) {
      this.begin(key, sessionId, runtimeId);
      const entry = this.entries.get(key);
      if (entry) entry.updated = entry.working = true;
    }
  }

  private endClicksAnsweredInPlace(rootKey: string): void {
    if (rootKey.includes(GHOST_CARD_SPAWN_SEP)) return;
    const prefix = rootKey + GHOST_CARD_SPAWN_SEP;
    for (const [key, entry] of this.entries) {
      if (key.startsWith(prefix) && !entry.updated) {
        this.end(key);
        return;
      }
    }
  }

  endClick(key: string, callId: string): void {
    const entry = this.entries.get(key);
    if (!entry || entry.working || (entry.updated && key !== callId)) return;
    this.end(key);
  }

  end(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.cancel(entry.timer);
    this.entries.delete(key);
    const keys = this.sessionKeys.get(entry.sessionId);
    if (keys) {
      keys.delete(key);
      if (keys.size === 0) {
        this.sessionKeys.delete(entry.sessionId);
        this.deps.log?.debug('ghost session activity: idle', { sessionId: entry.sessionId, key });
        this.deps.broadcast(entry.sessionId, false);
      }
    }
  }

  private armTtl(key: string): unknown {
    return this.schedule(() => {
      this.deps.log?.warn('ghost session activity: ttl expired', { key });
      this.end(key);
    }, GHOST_SESSION_ACTIVITY_TTL_MS);
  }
}
