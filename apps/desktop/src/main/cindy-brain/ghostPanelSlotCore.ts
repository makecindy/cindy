export const GHOST_PANEL_SLOT_ACQUIRE_CHANNEL = 'ghosts:acquire-panel-slot';
export const GHOST_PANEL_SLOT_RELEASE_CHANNEL = 'ghosts:release-panel-slot';
export const DEFAULT_GHOST_PANEL_SLOT_WAIT_TIMEOUT_MS = 3_000;

export interface GhostPanelSlotAcquireResult {
  acquired: boolean;
  token: string | null;
}

export interface GhostPanelNativeReservation {
  release(): void;
}

export interface GhostPanelSlotAcquireOptions {
  native?: GhostPanelNativeReservation;
  requestId?: string;
  ownerId?: number;
  scope?: string;
  signal?: AbortSignal;
}

export interface GhostPanelGuestWebContentsLike {
  id: number;
  isDestroyed(): boolean;
  once(event: 'destroyed', listener: () => void): unknown;
  removeListener?(event: 'destroyed', listener: () => void): unknown;
}

export interface GhostPanelGuestRegistryLogger {
  warn(message: string, ...args: unknown[]): void;
}

interface ActiveHolder {
  native?: GhostPanelNativeReservation;
  token: string;
  requestId: string | null;
  ownerId: number | null;
  acquiredAt: number;
  guest: GhostPanelGuestWebContentsLike | null;
  guestCleanup: (() => void) | null;
  releasing: boolean;
  releasingAt: number | null;
  releaseWaiters: Array<() => void>;
}

interface QueuedWaiter {
  token: string;
  requestId: string | null;
  ownerId: number | null;
  enqueuedAt: number;
  resolve: (result: GhostPanelSlotAcquireResult) => void;
  abortCleanup: (() => void) | null;
}

interface InstanceSlotEntry {
  instanceKey: string;
  holder: ActiveHolder | null;
  waiters: QueuedWaiter[];
  evictTimer: NodeJS.Timeout | null;
}

function makeSlotKey(instanceKey: string, scope?: string): string {
  return scope ? `${instanceKey}\0${scope}` : instanceKey;
}

export class GhostPanelGuestRegistry {
  private readonly entries = new Map<string, InstanceSlotEntry>();
  private readonly nativeSlots = new Map<string, Map<GhostPanelNativeReservation, boolean>>();
  private readonly pendingLegacyAttachments = new Map<string, number>();
  private readonly legacyGuests = new Map<string, Set<GhostPanelGuestWebContentsLike>>();
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly log: GhostPanelGuestRegistryLogger;
  private tokenSeq = 0;

  constructor(options?: {
    timeoutMs?: number;
    now?: () => number;
    log?: GhostPanelGuestRegistryLogger;
  }) {
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_GHOST_PANEL_SLOT_WAIT_TIMEOUT_MS;
    this.now = options?.now ?? (() => Date.now());
    this.log = options?.log ?? { warn: () => {} };
  }

  hasNativeReservation(instanceKey: string, scope?: string): boolean {
    if (scope) return this.nativeSlots.has(makeSlotKey(instanceKey, scope));
    for (const key of this.nativeSlots.keys()) {
      if (key.startsWith(`${instanceKey}\0`)) return true;
    }
    return false;
  }

  reserveNativeSlot(instanceKey: string, scope: string, multiple: boolean): GhostPanelNativeReservation | null {
    const key = makeSlotKey(instanceKey, scope);
    for (const legacyKey of [key, instanceKey]) {
      if (this.entries.get(legacyKey)?.holder ||
          this.pendingLegacyAttachments.has(legacyKey) ||
          [...this.legacyGuests.get(legacyKey) ?? []].some(guest => !guest.isDestroyed())) return null;
    }
    const existing = this.nativeSlots.get(key);
    if (existing && (!multiple || [...existing.values()].includes(false))) return null;
    const reservations = existing ?? new Map<GhostPanelNativeReservation, boolean>();
    const reservation = {
      release: () => {
        if (!reservations.delete(reservation)) return;
        if (!reservations.size) this.nativeSlots.delete(key);
        const entry = this.entries.get(key);
        if (entry?.holder?.native === reservation) {
          const holder = entry.holder;
          entry.holder = null;
          try { this.finishHolder(holder); }
          finally { this.promoteNext(key, entry); }
        }
      },
    };
    reservations.set(reservation, multiple);
    this.nativeSlots.set(key, reservations);
    return reservation;
  }

  beginLegacyAttachment(instanceKey: string, scope?: string) {
    if (this.hasNativeReservation(instanceKey, scope)) return null;
    const key = makeSlotKey(instanceKey, scope);
    this.pendingLegacyAttachments.set(key, (this.pendingLegacyAttachments.get(key) ?? 0) + 1);
    let pending = true;
    const release = () => {
      if (!pending) return;
      pending = false;
      const count = this.pendingLegacyAttachments.get(key)!;
      if (count === 1) this.pendingLegacyAttachments.delete(key);
      else this.pendingLegacyAttachments.set(key, count - 1);
    };
    return {
      attach: (guest: GhostPanelGuestWebContentsLike) => {
        if (!pending) return false;
        this.trackLegacyGuest(key, guest);
        release();
        return true;
      },
      release,
    };
  }

  private trackLegacyGuest(key: string, guest: GhostPanelGuestWebContentsLike): void {
    if (guest.isDestroyed()) return;
    const guests = this.legacyGuests.get(key) ?? new Set<GhostPanelGuestWebContentsLike>();
    if (guests.has(guest)) return;
    guests.add(guest);
    this.legacyGuests.set(key, guests);
    guest.once('destroyed', () => {
      guests.delete(guest);
      if (!guests.size) this.legacyGuests.delete(key);
    });
  }

  private canAcquire(instanceKey: string, scope?: string, native?: GhostPanelNativeReservation): boolean {
    if (!native) return !this.hasNativeReservation(instanceKey, scope);
    return this.nativeSlots.get(makeSlotKey(instanceKey, scope))?.get(native) === false;
  }

  acquire(
    instanceKey: string,
    options?: GhostPanelSlotAcquireOptions,
  ): Promise<GhostPanelSlotAcquireResult> {
    if (options?.signal?.aborted || !this.canAcquire(instanceKey, options?.scope, options?.native)) {
      return Promise.resolve({ acquired: false, token: null });
    }
    const token = `gp-${++this.tokenSeq}`;
    const requestId = options?.requestId ?? null;
    const ownerId = options?.ownerId ?? null;
    const slotKey = makeSlotKey(instanceKey, options?.scope);
    const entry = this.getOrCreateEntry(slotKey, instanceKey);

    if (!entry.holder) {
      entry.holder = {
        native: options?.native,
        token,
        requestId,
        ownerId,
        acquiredAt: this.now(),
        guest: null,
        guestCleanup: null,
        releasing: false,
        releasingAt: null,
        releaseWaiters: [],
      };
      return Promise.resolve({ acquired: true, token });
    }

    if (options?.native) return Promise.resolve({ acquired: false, token: null });

    return new Promise<GhostPanelSlotAcquireResult>((resolve) => {
      const waiter: QueuedWaiter = {
        token,
        requestId,
        ownerId,
        enqueuedAt: this.now(),
        resolve,
        abortCleanup: null,
      };
      const signal = options?.signal;
      if (signal) {
        const onAbort = () => {
          this.cancelQueuedWaiter(slotKey, entry, waiter);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.abortCleanup = () => signal.removeEventListener('abort', onAbort);
      }
      entry.waiters.push(waiter);
      this.syncEvictionTimer(slotKey, entry);
    });
  }

  trackExternalHolder(
    instanceKey: string,
    token: string,
    ownerId: number,
    scope?: string,
    native?: GhostPanelNativeReservation,
  ): boolean {
    if (!this.canAcquire(instanceKey, scope, native)) return false;
    const slotKey = makeSlotKey(instanceKey, scope);
    const entry = this.getOrCreateEntry(slotKey, instanceKey);
    if (native && entry.holder) return false;
    if (entry.holder) {
      this.finishHolder(entry.holder);
    }
    this.clearEvictionTimer(entry);
    entry.holder = {
      native,
      token,
      requestId: null,
      ownerId,
      acquiredAt: this.now(),
      guest: null,
      guestCleanup: null,
      releasing: false,
      releasingAt: null,
      releaseWaiters: [],
    };
    return true;
  }

  waitGuestReleased(
    instanceKey: string,
    token: string,
    ownerId: number,
    scope?: string,
  ): Promise<void> {
    const slotKey = makeSlotKey(instanceKey, scope);
    const entry = this.entries.get(slotKey);
    const holder = entry?.holder;
    if (!entry || !holder || !this.matchesIdentity(holder, token, ownerId)) {
      return Promise.resolve();
    }
    if (!holder.guest || holder.guest.isDestroyed()) {
      this.finishHolder(holder);
      entry.holder = null;
      this.promoteNext(slotKey, entry);
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      holder.releaseWaiters.push(resolve);
      this.releaseActiveHolder(slotKey, entry);
    });
  }

  attachGuest(
    instanceKey: string,
    ownerId: number,
    guest: GhostPanelGuestWebContentsLike,
    options: { token?: string; scope?: string; native?: GhostPanelNativeReservation },
  ): boolean {
    if (!this.canAcquire(instanceKey, options.scope, options.native)) return false;
    const token = options.token;
    if (!token) return false;
    const slotKey = makeSlotKey(instanceKey, options.scope);
    const entry = this.entries.get(slotKey);
    const holder = entry?.holder;
    if (!entry || !holder || holder.ownerId !== ownerId || holder.token !== token || holder.guest || holder.native !== options.native) {
      return false;
    }
    if (guest.isDestroyed()) {
      if (holder.releasing) {
        this.finishHolder(holder);
        entry.holder = null;
        this.promoteNext(slotKey, entry);
      }
      return true;
    }
    const onGuestDestroyed = () => {
      if (entry.holder !== holder) return;
      holder.guest = null;
      holder.guestCleanup = null;
      if (holder.releasing) {
        this.resolveReleaseWaiters(holder);
        entry.holder = null;
        this.promoteNext(slotKey, entry);
      }
    };
    if (!options.native) this.trackLegacyGuest(slotKey, guest);
    holder.guest = guest;
    guest.once('destroyed', onGuestDestroyed);
    holder.guestCleanup = () => {
      guest.removeListener?.('destroyed', onGuestDestroyed);
    };
    return true;
  }

  release(
    instanceKey: string,
    tokenOrRequestId: string,
    ownerId?: number | null,
    scope?: string,
  ): boolean {
    const slotKey = makeSlotKey(instanceKey, scope);
    const entry = this.entries.get(slotKey);
    if (!entry) return false;

    if (entry.holder && this.matchesIdentity(entry.holder, tokenOrRequestId, ownerId)) {
      this.releaseActiveHolder(slotKey, entry);
      return true;
    }

    const waiterIndex = entry.waiters.findIndex((waiter) =>
      this.matchesIdentity(waiter, tokenOrRequestId, ownerId),
    );
    if (waiterIndex >= 0) {
      const [waiter] = entry.waiters.splice(waiterIndex, 1);
      if (waiter) {
        waiter.abortCleanup?.();
        waiter.abortCleanup = null;
        waiter.resolve({ acquired: false, token: null });
      }
      this.syncEvictionTimer(slotKey, entry);
      this.pruneIfEmpty(slotKey, entry);
      return true;
    }

    return false;
  }

  releaseOwner(ownerId: number): void {
    for (const [slotKey, entry] of [...this.entries.entries()]) {
      if (entry.waiters.length > 0) {
        const remaining: QueuedWaiter[] = [];
        for (const waiter of entry.waiters) {
          if (waiter.ownerId === ownerId) {
            waiter.abortCleanup?.();
            waiter.abortCleanup = null;
            waiter.resolve({ acquired: false, token: null });
          } else {
            remaining.push(waiter);
          }
        }
        entry.waiters = remaining;
      }

      if (entry.holder?.ownerId === ownerId) {
        this.releaseActiveHolder(slotKey, entry);
      } else {
        this.syncEvictionTimer(slotKey, entry);
        this.pruneIfEmpty(slotKey, entry);
      }
    }
  }

  activeToken(instanceKey: string, scope?: string): string | null {
    return this.entries.get(makeSlotKey(instanceKey, scope))?.holder?.token ?? null;
  }

  hasActiveHolderForInstance(instanceKey: string): boolean {
    for (const entry of this.entries.values()) {
      if (entry.instanceKey !== instanceKey) continue;
      if (entry.holder || entry.waiters.length > 0) return true;
    }
    return false;
  }

  waiterCount(instanceKey: string, scope?: string): number {
    return this.entries.get(makeSlotKey(instanceKey, scope))?.waiters.length ?? 0;
  }

  dispose(): void {
    for (const entry of this.entries.values()) {
      this.clearEvictionTimer(entry);
      if (entry.holder) {
        this.finishHolder(entry.holder);
        entry.holder = null;
      }
      const waiters = entry.waiters.splice(0);
      for (const waiter of waiters) {
        waiter.abortCleanup?.();
        waiter.abortCleanup = null;
        waiter.resolve({ acquired: false, token: null });
      }
    }
    this.entries.clear();
  }

  private getOrCreateEntry(slotKey: string, instanceKey: string): InstanceSlotEntry {
    let entry = this.entries.get(slotKey);
    if (!entry) {
      entry = { instanceKey, holder: null, waiters: [], evictTimer: null };
      this.entries.set(slotKey, entry);
    }
    return entry;
  }

  private releaseActiveHolder(slotKey: string, entry: InstanceSlotEntry): void {
    const holder = entry.holder;
    if (!holder) return;
    if (holder.guest && !holder.guest.isDestroyed()) {
      if (!holder.releasing) {
        holder.releasing = true;
        holder.releasingAt = this.now();
        this.syncEvictionTimer(slotKey, entry);
      } else if (!entry.evictTimer) {
        this.syncEvictionTimer(slotKey, entry);
      }
      return;
    }
    this.finishHolder(holder);
    entry.holder = null;
    this.promoteNext(slotKey, entry);
  }

  private finishHolder(holder: ActiveHolder): void {
    this.clearHolderGuest(holder);
    this.resolveReleaseWaiters(holder);
  }

  private resolveReleaseWaiters(holder: ActiveHolder): void {
    const waiters = holder.releaseWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  private clearHolderGuest(holder: ActiveHolder): void {
    holder.guestCleanup?.();
    holder.guestCleanup = null;
    holder.guest = null;
  }

  private matchesIdentity(
    record: { token: string; requestId: string | null; ownerId: number | null },
    tokenOrRequestId: string,
    ownerId?: number | null,
  ): boolean {
    if (
      ownerId !== undefined &&
      ownerId !== null &&
      record.ownerId !== null &&
      record.ownerId !== ownerId
    ) {
      return false;
    }
    return (
      record.token === tokenOrRequestId ||
      (record.requestId !== null && record.requestId === tokenOrRequestId)
    );
  }

  private cancelQueuedWaiter(
    slotKey: string,
    entry: InstanceSlotEntry,
    waiter: QueuedWaiter,
  ): void {
    const index = entry.waiters.indexOf(waiter);
    if (index < 0) return;
    entry.waiters.splice(index, 1);
    waiter.abortCleanup?.();
    waiter.abortCleanup = null;
    waiter.resolve({ acquired: false, token: null });
    this.syncEvictionTimer(slotKey, entry);
    this.pruneIfEmpty(slotKey, entry);
  }

  private promoteNext(slotKey: string, entry: InstanceSlotEntry): void {
    this.clearEvictionTimer(entry);
    const next = entry.waiters.shift();
    if (!next) {
      this.pruneIfEmpty(slotKey, entry);
      return;
    }
    next.abortCleanup?.();
    next.abortCleanup = null;
    entry.holder = {
      token: next.token,
      requestId: next.requestId,
      ownerId: next.ownerId,
      acquiredAt: this.now(),
      guest: null,
      guestCleanup: null,
      releasing: false,
      releasingAt: null,
      releaseWaiters: [],
    };
    next.resolve({ acquired: true, token: next.token });
    this.syncEvictionTimer(slotKey, entry);
  }

  private syncEvictionTimer(slotKey: string, entry: InstanceSlotEntry): void {
    this.clearEvictionTimer(entry);
    if (!entry.holder || entry.holder.native) return;
    const head = entry.waiters[0];
    if (!head && !entry.holder.releasing) return;
    const waitOrigin = entry.holder.releasing
      ? (entry.holder.releasingAt ?? entry.holder.acquiredAt)
      : Math.max(entry.holder.acquiredAt, head!.enqueuedAt);
    const delay = Math.min(this.timeoutMs, Math.max(0, this.timeoutMs - (this.now() - waitOrigin)));
    entry.evictTimer = setTimeout(() => {
      entry.evictTimer = null;
      if (!entry.holder || (entry.waiters.length === 0 && !entry.holder.releasing)) return;
      const currentHead = entry.waiters[0];
      const reason = entry.holder.releasing ? 'guest-destroy-timeout' : 'acquire-timeout';
      this.log.warn('ghost panel guest slot timed out waiting for previous holder, forcibly reclaiming', {
        instanceKey: entry.instanceKey,
        reason,
        timeoutMs: this.timeoutMs,
        waitedMs: currentHead
          ? Math.max(0, this.now() - currentHead.enqueuedAt)
          : Math.max(0, this.now() - (entry.holder.releasingAt ?? entry.holder.acquiredAt)),
      });
      this.finishHolder(entry.holder);
      entry.holder = null;
      this.promoteNext(slotKey, entry);
    }, delay);
    entry.evictTimer.unref?.();
  }

  private clearEvictionTimer(entry: InstanceSlotEntry): void {
    if (!entry.evictTimer) return;
    clearTimeout(entry.evictTimer);
    entry.evictTimer = null;
  }

  private pruneIfEmpty(slotKey: string, entry: InstanceSlotEntry): void {
    if (!entry.holder && entry.waiters.length === 0) {
      this.clearEvictionTimer(entry);
      if (this.entries.get(slotKey) === entry) {
        this.entries.delete(slotKey);
      }
    }
  }
}
