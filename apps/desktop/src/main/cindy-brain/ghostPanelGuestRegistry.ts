import { acquireDocumentPanelSlot, releaseDocumentPanelSlot, panelSlotToken } from './pluginWindowRepliesCore.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';

import { isPluginInstanceKey } from '../../shared/pluginIdentity.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export const GHOST_PANEL_SLOT_ACQUIRE_CHANNEL = 'ghosts:acquire-panel-slot';
export const GHOST_PANEL_SLOT_RELEASE_CHANNEL = 'ghosts:release-panel-slot';
export const DEFAULT_GHOST_PANEL_SLOT_WAIT_TIMEOUT_MS = 3_000;

const MAX_SCOPE_LENGTH = 512;

export interface GhostPanelSlotAcquireResult {
  acquired: boolean;
  token: string | null;
}

export interface GhostPanelSlotAcquireOptions {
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
  token: string;
  requestId: string | null;
  ownerId: number | null;
  acquiredAt: number;
  guest: GhostPanelGuestWebContentsLike | null;
  guestCleanup: (() => void) | null;
  releasing: boolean;
  releasingAt: number | null;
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

  acquire(
    instanceKey: string,
    options?: GhostPanelSlotAcquireOptions,
  ): Promise<GhostPanelSlotAcquireResult> {
    if (options?.signal?.aborted) {
      return Promise.resolve({ acquired: false, token: null });
    }
    const token = `gp-${++this.tokenSeq}`;
    const requestId = options?.requestId ?? null;
    const ownerId = options?.ownerId ?? null;
    const slotKey = makeSlotKey(instanceKey, options?.scope);
    const entry = this.getOrCreateEntry(slotKey, instanceKey);

    if (!entry.holder) {
      entry.holder = {
        token,
        requestId,
        ownerId,
        acquiredAt: this.now(),
        guest: null,
        guestCleanup: null,
        releasing: false,
        releasingAt: null,
      };
      return Promise.resolve({ acquired: true, token });
    }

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

  attachGuest(
    instanceKey: string,
    ownerId: number,
    guest: GhostPanelGuestWebContentsLike,
    options: { token?: string; scope?: string },
  ): boolean {
    const token = options.token;
    if (!token) return false;
    const slotKey = makeSlotKey(instanceKey, options.scope);
    const entry = this.entries.get(slotKey);
    const holder = entry?.holder;
    if (!entry || !holder || holder.ownerId !== ownerId || holder.token !== token || holder.guest) {
      return false;
    }
    if (guest.isDestroyed()) {
      if (holder.releasing) {
        this.clearHolderGuest(holder);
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
        entry.holder = null;
        this.promoteNext(slotKey, entry);
      }
    };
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
        this.clearHolderGuest(entry.holder);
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
    this.clearHolderGuest(holder);
    entry.holder = null;
    this.promoteNext(slotKey, entry);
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
    };
    next.resolve({ acquired: true, token: next.token });
    this.syncEvictionTimer(slotKey, entry);
  }

  private syncEvictionTimer(slotKey: string, entry: InstanceSlotEntry): void {
    this.clearEvictionTimer(entry);
    if (!entry.holder) return;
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
      this.clearHolderGuest(entry.holder);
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

function validateInstanceKey(raw: unknown): string {
  if (!isPluginInstanceKey(raw)) {
    throwIpcError('INVALID_PARAMS', 'instanceKey must be a valid plugin instance key');
  }
  return raw;
}

export function registerGhostPanelGuestRegistryIpc(opts: {
  ipcMain: Pick<IpcMain, 'handle'>;
  assertTrustedSender: (event: IpcMainInvokeEvent) => void;
  registry: GhostPanelGuestRegistry;
}): void {
  const { ipcMain, assertTrustedSender, registry } = opts;
  const watchedOwners = new Map<number, number>();
  onAppSessionInvalidated(() => {
    for (const [owner, generation] of watchedOwners) {
      watchedOwners.set(owner, generation + 1);
      registry.releaseOwner(owner);
    }
  });

  const watchOwner = (sender: WebContents): void => {
    const ownerId = sender.id;
    if (watchedOwners.has(ownerId)) return;
    watchedOwners.set(ownerId, 0);
    const onGone = () => {
      watchedOwners.set(ownerId, (watchedOwners.get(ownerId) ?? 0) + 1);
      registry.releaseOwner(ownerId);
    };
    const onNavigation = (
      navEvent: unknown,
      _url?: string,
      isInPlace?: boolean,
      isMainFrame?: boolean,
    ) => {
      const eventObj =
        navEvent && typeof navEvent === 'object'
          ? (navEvent as { isMainFrame?: unknown; isSameDocument?: unknown })
          : null;
      const mainFrame =
        typeof eventObj?.isMainFrame === 'boolean' ? eventObj.isMainFrame : isMainFrame === true;
      const sameDocument =
        typeof eventObj?.isSameDocument === 'boolean'
          ? eventObj.isSameDocument
          : isInPlace === true;
      if (mainFrame && !sameDocument) {
        onGone();
      }
    };
    const onDestroyed = () => {
      watchedOwners.delete(ownerId);
      sender.removeListener?.('render-process-gone', onGone);
      sender.removeListener?.('did-start-navigation', onNavigation);
      registry.releaseOwner(ownerId);
    };
    sender.on?.('render-process-gone', onGone);
    sender.on?.('did-start-navigation', onNavigation);
    sender.once?.('destroyed', onDestroyed);
  };

  ipcMain.handle(
    GHOST_PANEL_SLOT_ACQUIRE_CHANNEL,
    (
      event: IpcMainInvokeEvent,
      rawInstanceKey: unknown,
      rawRequestId?: unknown,
      rawScope?: unknown,
    ) => {
      assertTrustedSender(event);
      const instanceKey = validateInstanceKey(rawInstanceKey);
      const requestId =
        rawRequestId === undefined ? undefined : panelSlotToken(rawRequestId, 'requestId');
      const scope =
        rawScope === undefined ? undefined : panelSlotToken(rawScope, 'scope', MAX_SCOPE_LENGTH);
      if (event.sender.isDestroyed?.()) {
        return { acquired: false, token: null };
      }
      watchOwner(event.sender);
      const owner = activeOwnerScopeKey();
      const generation = watchedOwners.get(event.sender.id);
      const current = () => !event.sender.isDestroyed?.() && !isAppSessionBoundaryPending() &&
        generation === watchedOwners.get(event.sender.id) && activeOwnerScopeKey() === owner &&
        event.senderFrame === event.sender.mainFrame;
      return acquireDocumentPanelSlot(current, () => registry.acquire(instanceKey, {
        ...(requestId !== undefined ? { requestId } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ownerId: event.sender.id,
      }), token => registry.release(instanceKey, token, event.sender.id, scope));
    },
  );

  ipcMain.handle(
    GHOST_PANEL_SLOT_RELEASE_CHANNEL,
    (
      event: IpcMainInvokeEvent,
      rawInstanceKey: unknown,
      rawToken: unknown,
      rawScope?: unknown,
    ) => {
      assertTrustedSender(event);
      const instanceKey = validateInstanceKey(rawInstanceKey);
      const token = panelSlotToken(rawToken, 'token');
      const scope =
        rawScope === undefined ? undefined : panelSlotToken(rawScope, 'scope', MAX_SCOPE_LENGTH);
      return releaseDocumentPanelSlot(() => !isAppSessionBoundaryPending() && event.senderFrame === event.sender.mainFrame,
        () => registry.release(instanceKey, token, event.sender.id, scope));
    },
  );
}
