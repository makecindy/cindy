import {
  parseSharedTaskSnapshot, parseSharedTaskPeer, type SharedTaskApi, type SharedTaskCaller,
  type SharedTaskDetail, type SharedTaskIdentity, type SharedTaskQueueItem, type SharedTaskOfflineRetention,
} from '@cindy/device-link';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';
import type { SharedTaskJournal } from '../localDb/sharedTasks.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { SharedTaskAccess } from './sharedTaskAccess.js';

interface HostedSharedTask {
  identity: SharedTaskIdentity;
  access: SharedTaskAccess;
  detail: SharedTaskDetail | null;
}
export interface SharedTaskCreationState {
  pending: Map<Promise<unknown>, string>;
  identities: Map<string, SharedTaskIdentity>;
  closedSessions?: Set<string>;
  sessionGenerations?: Map<string, number>;
  taskClosures?: Map<string, Promise<string[]>>;
}
export interface SharedTaskHostOptions {
  api: SharedTaskApi;
  journal: SharedTaskJournal;
  ownerAccountId: string;
  hostDeviceId: string;
  creationState?: SharedTaskCreationState;
  isCurrent(): boolean;
  readSession(sessionId: string): Promise<{ id: string; title: string; status: string; source?: string | null } | null>;
  revoke(sharedTaskId: string, memberId?: string): void;
  changed(sharedTaskId: string): void;
}

export class SharedTaskHost {
  private disposed = false;
  private boundaryClosed = false;
  private readonly closedSessions: Set<string>;
  private readonly sessionGenerations: Map<string, number>;
  private readonly taskClosures: Map<string, Promise<string[]>>;
  private readonly creating: SharedTaskCreationState['pending'];
  private readonly created: SharedTaskCreationState['identities'];
  private readonly entries = new Map<string, HostedSharedTask>();
  private readonly failedBoundaryWrites = new WeakSet<Promise<string[]>>();
  private readonly boundaryRevoked = new WeakSet<HostedSharedTask>();
  private readonly closed = new Set<string>();
  private readonly managementClosures = new Map<string, number>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly closeWrites = new Map<string, Promise<void>>();
  private readonly reconciliation = new Map<string, Map<string, () => void>>();
  private readonly settled = new Set<string>();
  private journalIds: string[] = [];
  private failedCreates = 0;
  private listedAfterFailedCreates = 0;
  constructor(private readonly options: SharedTaskHostOptions) {
    const lifecycle: SharedTaskCreationState = options.creationState ?? { pending: new Map(), identities: new Map() };
    this.creating = lifecycle.pending;
    this.created = lifecycle.identities;
    this.closedSessions = lifecycle.closedSessions ??= new Set();
    this.sessionGenerations = lifecycle.sessionGenerations ??= new Map();
    this.taskClosures = lifecycle.taskClosures ??= new Map();
  }

  private assertCurrent(): void {
    if (this.disposed || this.boundaryClosed || !this.options.isCurrent()) throw new Error('SharedTask host generation changed');
  }
  private assertSessionGeneration(sessionId: string, generation: number): void {
    this.assertCurrent();
    if ((this.sessionGenerations.get(sessionId) ?? 0) !== generation) throw new Error('Shared task was closed');
  }
  private assertSessionOpen(sessionId: string, generation = this.sessionGenerations.get(sessionId) ?? 0): void {
    this.assertSessionGeneration(sessionId, generation);
    if (this.closedSessions.has(sessionId)) throw new Error('Shared task was closed');
  }
  private requireEntry(sharedTaskId: string): HostedSharedTask {
    this.assertCurrent();
    const entry = this.entries.get(sharedTaskId);
    if (!entry || this.closed.has(sharedTaskId)) throw new Error('SharedTask is not active here');
    return entry;
  }
  private serial<T>(sharedTaskId: string, work: () => Promise<T>): Promise<T> {
    const result = (this.chains.get(sharedTaskId) ?? Promise.resolve()).catch(() => undefined).then(() => {
      this.assertCurrent();
      return work();
    });
    this.chains.set(sharedTaskId, result);
    void result.finally(() => { if (this.chains.get(sharedTaskId) === result) this.chains.delete(sharedTaskId); }).catch(() => undefined);
    return result;
  }
  private async accept(detail: SharedTaskDetail, generation: number): Promise<void> {
    this.assertCurrent();
    const snapshot = parseSharedTaskSnapshot(detail);
    this.assertSessionOpen(snapshot.sessionId, generation);
    if (snapshot.ownerAccountId !== this.options.ownerAccountId || snapshot.hostDeviceId !== this.options.hostDeviceId) throw new Error('SharedTask is not hosted by this device');
    if (this.closed.has(snapshot.sharedTaskId)) throw new Error('SharedTask is closed locally');
    const session = await this.options.readSession(snapshot.sessionId);
    this.assertSessionOpen(snapshot.sessionId, generation);
    if (!session || session.id !== snapshot.sessionId || session.status !== 'active'
        || !CINDY_MAKE_ENABLED && isCindyMakeSource(session.source)) throw new Error('SharedTask task is unavailable');
    const persisted = (await this.options.journal.latest()).find((item) => item.sharedTaskId === snapshot.sharedTaskId);
    this.assertSessionOpen(snapshot.sessionId, generation);
    if (persisted?.terminal || this.closed.has(snapshot.sharedTaskId)) throw new Error('SharedTask is closed locally');
    if (persisted?.snapshot) {
      const check = new SharedTaskAccess(persisted.snapshot);
      check.applyVerifiedSnapshot(persisted.snapshot);
      check.applyVerifiedSnapshot(snapshot);
      if (persisted.snapshot.revision > snapshot.revision) return;
    }
    let entry = this.entries.get(snapshot.sharedTaskId);
    if (entry) {
      for (const key of ['sharedTaskId', 'sessionId', 'ownerAccountId', 'hostDeviceId'] as const) {
        if (entry.identity[key] !== snapshot[key]) throw new Error('SharedTask scope changed');
      }
    }
    await this.trackWrite(this.options.journal.recordAuthority(snapshot));
    this.assertSessionOpen(snapshot.sessionId, generation);
    if (this.closed.has(snapshot.sharedTaskId)) return;
    const latest = (await this.options.journal.latest()).find((item) => item.sharedTaskId === snapshot.sharedTaskId);
    this.assertSessionOpen(snapshot.sessionId, generation);
    if (!latest || latest.terminal && snapshot.status !== 'closed' || this.closed.has(snapshot.sharedTaskId)) return;
    if (!latest.snapshot || latest.snapshot.revision !== snapshot.revision) return;
    if (!entry) {
      entry = { identity: snapshot, access: new SharedTaskAccess(snapshot), detail: null };
      this.entries.set(snapshot.sharedTaskId, entry);
    }
    if (entry.access.applyVerifiedSnapshot(snapshot) || entry.detail === null) {
      for (const previous of entry.detail?.guests ?? []) {
        const current = snapshot.guests.find((guest) => guest.memberId === previous.memberId);
        if (!current || previous.deviceIds.some((id) => !current.deviceIds.includes(id))) {
          this.options.revoke(snapshot.sharedTaskId, previous.memberId);
        }
      }
      entry.detail = detail;
      if (snapshot.status === 'closed') {
        entry.access.close();
        this.markClosed(snapshot.sharedTaskId, snapshot.sessionId);
        this.options.revoke(snapshot.sharedTaskId);
      }
      this.options.changed(snapshot.sharedTaskId);
    }
  }
  private async refreshNow(sharedTaskId: string): Promise<void> {
    this.assertCurrent();
    const generations = new Map(this.sessionGenerations);
    const detail = await this.options.api.get(sharedTaskId);
    await this.accept(detail, generations.get(detail.sessionId) ?? 0);
    for (const release of this.reconciliation.get(sharedTaskId)?.values() ?? []) release();
    this.reconciliation.delete(sharedTaskId);
  }
  refresh(sharedTaskId: string): Promise<void> { return this.serial(sharedTaskId, () => this.refreshNow(sharedTaskId)); }

  async open(sessionId: string): Promise<string> {
    this.assertCurrent();
    const generation = this.sessionGenerations.get(sessionId) ?? 0;
    await this.taskClosures.get(sessionId);
    this.assertSessionGeneration(sessionId, generation);
    const session = await this.options.readSession(sessionId);
    this.assertSessionGeneration(sessionId, generation);
    if (!session || session.id !== sessionId || session.status !== 'active'
        || !CINDY_MAKE_ENABLED && isCindyMakeSource(session.source)) throw new Error('SharedTask task is unavailable');
    const journal = await this.options.journal.latest();
    this.assertSessionGeneration(sessionId, generation);
    for (const item of journal) {
      if (item.sessionId !== sessionId || !item.terminal) continue;
      await this.options.api.close(item.sharedTaskId);
      this.assertSessionGeneration(sessionId, generation);
    }
    this.closedSessions.delete(sessionId);
    this.assertSessionOpen(sessionId, generation);
    const rememberCreated = (sharedTaskId: string) => {
      this.created.set(sharedTaskId, { sharedTaskId, sessionId, ownerAccountId: this.options.ownerAccountId, hostDeviceId: this.options.hostDeviceId });
    };
    const creating = session.source !== undefined
      ? this.options.api.create(sessionId, session.title, rememberCreated, { sessionSource: session.source })
      : this.options.api.create(sessionId, session.title, rememberCreated);
    this.creating.set(creating, sessionId);
    let created: Awaited<typeof creating>;
    try {
      created = await creating;
      rememberCreated(created.sharedTaskId);
    } catch (error) {
      this.failedCreates++;
      throw error;
    } finally { this.creating.delete(creating); }
    if (this.boundaryClosed || this.closedSessions.has(sessionId)) {
      throw new Error('Shared task was closed');
    }
    this.assertSessionOpen(sessionId, generation);
    await this.serial(created.sharedTaskId, async () => {
      const detail = await this.options.api.get(created.sharedTaskId);
      if (detail.sessionId !== sessionId) throw new Error('SharedTask task does not match');
      await this.accept(detail, generation);
    });
    const detail = this.entries.get(created.sharedTaskId)?.detail;
    if (!detail || detail.sessionId !== sessionId || detail.status !== 'active') throw new Error('SharedTask could not be opened');
    return created.sharedTaskId;
  }

  private markClosed(sharedTaskId: string, sessionId: string): void {
    if (!this.closed.has(sharedTaskId)) {
      this.managementClosures.set(sessionId, (this.managementClosures.get(sessionId) ?? 0) + 1);
      this.closed.add(sharedTaskId);
    }
  }
  private revokeLocally(sharedTaskId: string, sessionId: string): void {
    const alreadyClosed = this.closed.has(sharedTaskId);
    this.markClosed(sharedTaskId, sessionId);
    const entry = this.entries.get(sharedTaskId);
    entry?.access.close();
    if (entry?.detail) entry.detail = Object.freeze({ ...entry.detail, status: 'closed' });
    if (!alreadyClosed) {
      this.options.revoke(sharedTaskId);
      this.options.changed(sharedTaskId);
    }
  }

  needsAuthorityRefresh(): boolean {
    if (this.creating.size || this.failedCreates !== this.listedAfterFailedCreates) return true;
    for (const [id, entry] of this.entries) if (!this.closed.has(id) && entry.detail?.status === 'active') return true;
    for (const id of [...this.closed, ...this.created.keys(), ...this.journalIds]) if (!this.settled.has(id)) return true;
    return false;
  }

  private readonly pendingWrites = new Set<Promise<unknown>>();
  private trackWrite<T>(write: Promise<T>): Promise<T> {
    this.pendingWrites.add(write);
    const done = () => this.pendingWrites.delete(write);
    void write.then(done, done);
    return write;
  }

  async restore(allowNetwork = true): Promise<void> {
    this.assertCurrent();
    const journal = await this.options.journal.latest();
    this.assertCurrent();
    this.journalIds = journal.map((item) => item.sharedTaskId);
    for (const item of journal) if (item.terminal) this.revokeLocally(item.sharedTaskId, item.sessionId);
    const sessions = new Set([...this.entries.values()].map((entry) => entry.identity.sessionId));
    for (const identity of this.created.values()) sessions.add(identity.sessionId);
    for (const sessionId of this.creating.values()) sessions.add(sessionId);
    const runtimeSessions = new Set(sessions);
    for (const item of journal) if (!item.terminal && item.snapshot
        && item.snapshot.ownerAccountId === this.options.ownerAccountId
        && item.snapshot.hostDeviceId === this.options.hostDeviceId) sessions.add(item.sessionId);
    for (const sessionId of sessions) {
      const session = await this.options.readSession(sessionId);
      this.assertCurrent();
      if ((runtimeSessions.has(sessionId) && (!session || session.status !== 'active')
          || !CINDY_MAKE_ENABLED && isCindyMakeSource(session?.source)) && !this.closedSessions.has(sessionId)) {
        await this.closeLocallyForBoundary(sessionId);
        this.assertCurrent();
      }
    }
    if (!allowNetwork) return;
    const candidates = [...this.journalIds, ...this.created.keys(), ...this.closed];
    const failedCreates = this.failedCreates;
    const active = await this.options.api.list();
    this.assertCurrent();
    const unavailable = new Set(active.unavailableSharedTaskIds ?? []);
    const owned = active.filter((item) => item.ownerAccountId === this.options.ownerAccountId && item.hostDeviceId === this.options.hostDeviceId);
    for (const item of journal) {
      if (item.terminal) this.markClosed(item.sharedTaskId, item.sessionId);
      else if (item.snapshot && !unavailable.has(item.sharedTaskId) && !owned.some((sharedTask) => sharedTask.sharedTaskId === item.sharedTaskId)) {
        this.markClosed(item.sharedTaskId, item.sessionId);
        this.entries.get(item.sharedTaskId)?.access.close();
        this.options.revoke(item.sharedTaskId);
        await this.trackWrite(this.options.journal.close(item.snapshot));
        this.assertCurrent();
      }
    }
    const ownedIds = new Set(owned.map((item) => item.sharedTaskId));
    for (const id of candidates) {
      if (!unavailable.has(id) && !ownedIds.has(id) && (this.closed.has(id) || !this.entries.has(id))) this.settled.add(id);
    }
    const failures: unknown[] = [];
    for (const item of owned) {
      try {
        this.assertCurrent();
        const session = await this.options.readSession(item.sessionId);
        this.assertCurrent();
        if (!session || session.status !== 'active' || !CINDY_MAKE_ENABLED && isCindyMakeSource(session.source)) {
          this.revokeLocally(item.sharedTaskId, item.sessionId);
          await this.trackWrite(this.options.journal.close(item));
          this.assertCurrent();
        }
        if (this.closed.has(item.sharedTaskId)) {
          await this.options.api.close(item.sharedTaskId);
          this.settled.add(item.sharedTaskId);
        } else await this.refresh(item.sharedTaskId);
      } catch (error) {
        this.assertCurrent();
        failures.push(error);
      }
    }
    if (failures.length) throw failures[0];
    if (unavailable.size === 0 && !active.authorityIncomplete) this.listedAfterFailedCreates = failedCreates;
  }

  captureManagementScope(sessionId: string): () => void {
    this.assertCurrent();
    const generation = this.sessionGenerations.get(sessionId) ?? 0;
    const closures = this.managementClosures.get(sessionId) ?? 0;
    return () => {
      this.assertSessionGeneration(sessionId, generation);
      if ((this.managementClosures.get(sessionId) ?? 0) !== closures) throw new Error('Shared task management changed');
    };
  }

  async readState(sessionId: string): Promise<SharedTaskDetail | null> {
    this.assertCurrent();
    const generation = this.sessionGenerations.get(sessionId) ?? 0;
    const session = await this.options.readSession(sessionId);
    this.assertSessionGeneration(sessionId, generation);
    if (!session || session.id !== sessionId || session.status !== 'active'
        || !CINDY_MAKE_ENABLED && isCindyMakeSource(session.source)) throw new Error('SharedTask task is unavailable');
    const owned = (await this.options.api.list()).filter(item => item.sessionId === sessionId &&
      item.ownerAccountId === this.options.ownerAccountId && item.hostDeviceId === this.options.hostDeviceId);
    this.assertSessionGeneration(sessionId, generation);
    if (owned.length > 1) throw new Error('SharedTask identity is ambiguous');
    const sharedTaskId = owned[0]?.sharedTaskId;
    if (!sharedTaskId) return null;
    if (this.closed.has(sharedTaskId)) throw new Error('SharedTask changed during state query');
    if (this.closedSessions.has(sessionId)) return null;
    await this.refresh(sharedTaskId);
    this.assertSessionGeneration(sessionId, generation);
    const detail = this.detail(sharedTaskId);
    if (detail?.sessionId !== sessionId) throw new Error('SharedTask task does not match');
    if (this.closed.has(sharedTaskId) || detail.status !== 'active') throw new Error('SharedTask changed during state query');
    return detail;
  }

  detail(sharedTaskId: string): SharedTaskDetail | null {
    this.assertCurrent();
    return this.entries.get(sharedTaskId)?.detail ?? null;
  }
  authorize(sharedTaskId: string, caller: SharedTaskCaller, sessionId: string, operation: string, queueItem?: SharedTaskQueueItem) {
    if (this.disposed || !this.options.isCurrent() || this.closed.has(sharedTaskId)) return { allowed: false as const, reason: 'sharedTask-unavailable' as const };
    return this.entries.get(sharedTaskId)?.access.authorize(caller, sessionId, operation, queueItem) ?? { allowed: false as const, reason: 'sharedTask-unavailable' as const };
  }

  setOfflineRetention(sharedTaskId: string, retention: SharedTaskOfflineRetention) {
    return this.serial(sharedTaskId, async () => {
      if (!this.requireEntry(sharedTaskId).detail?.offlineRetention) throw new Error('Offline retention is unavailable');
      const saved = await this.options.api.setOfflineRetention(sharedTaskId, retention);
      this.assertCurrent();
      this.requireEntry(sharedTaskId);
      await this.refreshNow(sharedTaskId);
      const detail = this.requireEntry(sharedTaskId).detail;
      if (!detail || detail.revision < saved.revision || detail.offlineRetention?.minutes !== saved.offlineRetention.minutes
          || detail.offlineRetention.permanent !== saved.offlineRetention.permanent) throw new Error('Offline retention changed');
      return detail;
    });
  }
  invite(sharedTaskId: string) {
    return this.serial(sharedTaskId, async () => {
      this.requireEntry(sharedTaskId);
      const invitation = await this.options.api.invite(sharedTaskId);
      this.assertCurrent();
      return invitation;
    });
  }
  remove(sharedTaskId: string, memberId: string): Promise<void> {
    const release = this.requireEntry(sharedTaskId).access.suspendMember(memberId);
    return this.serial(sharedTaskId, async () => {
      let missingMember: Error | undefined;
      try {
        this.requireEntry(sharedTaskId);
        await this.options.api.remove(sharedTaskId, memberId);
      } catch (error) {
        if (!isIpcError(error) || error.code !== 'NOT_FOUND') throw error;
        missingMember = error;
      } finally {
        try {
          await this.refreshNow(sharedTaskId);
          release();
        } catch (error) {
          let pending = this.reconciliation.get(sharedTaskId);
          if (!pending) this.reconciliation.set(sharedTaskId, pending = new Map());
          const previous = pending.get(memberId);
          pending.set(memberId, () => { previous?.(); release(); });
          throw error;
        }
      }
      if (missingMember) {
        const detail = this.detail(sharedTaskId);
        if (detail?.status !== 'active' || detail.guests.some((guest) => guest.memberId === memberId)) {
          throw missingMember;
        }
      }
    });
  }
  private async resolveOwnedIdentity(sharedTaskId: string): Promise<SharedTaskIdentity | null> {
    const created = this.created.get(sharedTaskId);
    if (created && created.ownerAccountId === this.options.ownerAccountId && created.hostDeviceId === this.options.hostDeviceId) {
      return created;
    }
    const journal = await this.options.journal.latest();
    this.assertCurrent();
    const recorded = journal.find((item) => item.sharedTaskId === sharedTaskId);
    if (recorded?.snapshot
      && recorded.snapshot.ownerAccountId === this.options.ownerAccountId
      && recorded.snapshot.hostDeviceId === this.options.hostDeviceId) {
      return recorded.snapshot;
    }
    const listed = (await this.options.api.list()).find((item) =>
      item.sharedTaskId === sharedTaskId
      && item.ownerAccountId === this.options.ownerAccountId
      && item.hostDeviceId === this.options.hostDeviceId);
    this.assertCurrent();
    if (listed) {
      return {
        sharedTaskId: listed.sharedTaskId,
        sessionId: listed.sessionId,
        ownerAccountId: listed.ownerAccountId,
        hostDeviceId: listed.hostDeviceId,
      };
    }
    if (recorded && !recorded.snapshot) {
      return {
        sharedTaskId: recorded.sharedTaskId,
        sessionId: recorded.sessionId,
        ownerAccountId: this.options.ownerAccountId,
        hostDeviceId: this.options.hostDeviceId,
      };
    }
    return null;
  }
  private trackCloseWrite(sharedTaskId: string, write: Promise<void>): void {
    this.closeWrites.set(sharedTaskId, write);
    void write.then(() => {
      if (this.closeWrites.get(sharedTaskId) === write) this.closeWrites.delete(sharedTaskId);
    }, () => {});
  }

  private async closeUnaccepted(sharedTaskId: string): Promise<void> {
    const identity = await this.resolveOwnedIdentity(sharedTaskId);
    this.assertCurrent();
    if (!identity) throw new Error('SharedTask is not hosted here');
    this.markClosed(sharedTaskId, identity.sessionId);
    const entry = this.entries.get(sharedTaskId);
    if (entry) {
      entry.access.close();
      if (entry.detail) entry.detail = Object.freeze({ ...entry.detail, status: 'closed' });
    }
    const persisted = this.options.journal.close(identity);
    this.trackCloseWrite(sharedTaskId, persisted);
    this.options.revoke(sharedTaskId);
    this.options.changed(sharedTaskId);
    await persisted;
    this.assertCurrent();
    await this.options.api.close(sharedTaskId);
    this.settled.add(sharedTaskId);
  }
  close(sharedTaskId: string): Promise<void> {
    this.assertCurrent();
    const entry = this.entries.get(sharedTaskId);
    if (!entry) return this.closeUnaccepted(sharedTaskId);
    this.markClosed(sharedTaskId, entry.identity.sessionId);
    entry.access.close();
    if (entry.detail) entry.detail = Object.freeze({ ...entry.detail, status: 'closed' });
    const persisted = this.options.journal.close(entry.identity);
    this.trackCloseWrite(sharedTaskId, persisted);
    const closing = persisted.then(async () => {
      this.assertCurrent();
      await this.options.api.close(sharedTaskId);
      this.settled.add(sharedTaskId);
    });
    this.options.revoke(sharedTaskId);
    this.options.changed(sharedTaskId);
    return closing;
  }
  peerStatus(source: string): 'available' | 'unavailable' | 'revoked' {
    const peer = parseSharedTaskPeer(source);
    if (!peer || peer.role !== 'guest') return 'revoked';
    if (this.closed.has(peer.sharedTaskId)) return 'revoked';
    if (this.disposed || !this.options.isCurrent()) return 'unavailable';
    const entry = this.entries.get(peer.sharedTaskId);
    if (!entry?.detail) return 'unavailable';
    if (this.boundaryClosed || this.closedSessions.has(entry.identity.sessionId)) return 'revoked';
    const member = entry.detail.guests.find((guest) => guest.memberId === peer.memberId);
    if (!member || !member.deviceIds.includes(peer.deviceId)) return 'revoked';
    return entry.access.authorize({ accountId: member.accountId, deviceId: peer.deviceId },
      entry.identity.sessionId, 'history.read').allowed ? 'available' : 'unavailable';
  }

  capturePeer(source: string) {
    const peer = parseSharedTaskPeer(source);
    if (!peer || peer.role !== 'guest' || this.disposed || !this.options.isCurrent()) return null;
    const entry = this.entries.get(peer.sharedTaskId);
    const member = entry?.detail?.guests.find((guest) => guest.memberId === peer.memberId);
    if (!entry || !member || this.closed.has(peer.sharedTaskId)) return null;
    const caller = Object.freeze({ accountId: member.accountId, deviceId: peer.deviceId });
    const captured = entry.access.capture(caller, entry.identity.sessionId, 'history.read');
    if (!captured.decision.allowed) return null;
    const author = Object.freeze({
      sharedTaskId: peer.sharedTaskId, sessionId: entry.identity.sessionId,
      memberId: member.memberId, accountId: member.accountId,
      displayName: entry.detail!.memberLabels.find((label) => label.memberId === member.memberId)?.displayName ?? member.accountId,
    });
    const isCurrent = () => !this.disposed && this.options.isCurrent() && captured.isCurrent();
    return {
      author, isCurrent,
      authorize: (operation: string, queueItem?: SharedTaskQueueItem) =>
        isCurrent() && entry.access.authorize(caller, author.sessionId, operation, queueItem).allowed,
    };
  }

  activeSharedTaskIds(): string[] {
    this.assertCurrent();
    return [...this.entries].filter(([id, entry]) => !this.closed.has(id) && entry.detail?.status === 'active').map(([id]) => id);
  }

  closeLocallyForBoundary(sessionId?: string): Promise<string[]> {
    if (this.surrendered) return Promise.reject(new Error('SharedTask host surrendered'));
    if (sessionId) {
      this.closedSessions.add(sessionId);
      this.sessionGenerations.set(sessionId, (this.sessionGenerations.get(sessionId) ?? 0) + 1);
    }
    else this.boundaryClosed = true;
    let closing = this.trackWrite(this.persistBoundaryClosure(sessionId));
    if (sessionId) {
      const previous = this.taskClosures.get(sessionId);
      const requested = closing;
      if (previous && !this.failedBoundaryWrites.has(previous)) {
        closing = Promise.allSettled([previous, requested]).then(([prior, current]) => {
          if (prior.status === 'rejected' && !this.failedBoundaryWrites.has(previous)) throw prior.reason;
          if (current.status === 'rejected') throw current.reason;
          return [...new Set([...(prior.status === 'fulfilled' ? prior.value : []), ...current.value])];
        });
      }
      this.taskClosures.set(sessionId, closing);
      const trackedClosing = closing;
      void trackedClosing.then(() => {
        if (this.taskClosures.get(sessionId) === trackedClosing) this.taskClosures.delete(sessionId);
      }, async () => {
        if (previous && !this.failedBoundaryWrites.has(previous)) {
          try { await previous; } catch { return; }
        }
        this.failedBoundaryWrites.add(trackedClosing);
      });
    }
    return closing;
  }

  private async persistBoundaryClosure(sessionId?: string): Promise<string[]> {
    const identities = new Map<string, SharedTaskIdentity>();
    for (const [id, entry] of this.entries) {
      if (sessionId && entry.identity.sessionId !== sessionId) continue;
      identities.set(id, entry.identity);
      this.markClosed(id, entry.identity.sessionId);
      entry.access.close();
      if (entry.detail) entry.detail = Object.freeze({ ...entry.detail, status: 'closed' });
      if (!this.boundaryRevoked.has(entry)) {
        this.options.revoke(id);
        this.boundaryRevoked.add(entry);
      }
      this.options.changed(id);
    }
    await Promise.allSettled([...this.creating].filter(([, sid]) => !sessionId || sid === sessionId).map(([pending]) => pending));
    if (!sessionId) await Promise.all(this.taskClosures.values());
    for (const [id, identity] of this.created) {
      if (sessionId && identity.sessionId !== sessionId) continue;
      identities.set(id, identity);
      this.markClosed(id, identity.sessionId);
    }
    for (const item of await this.options.journal.latest()) {
      if (item.terminal || !item.snapshot || sessionId && item.sessionId !== sessionId) continue;
      if (item.snapshot.ownerAccountId !== this.options.ownerAccountId || item.snapshot.hostDeviceId !== this.options.hostDeviceId) continue;
      identities.set(item.sharedTaskId, item.snapshot);
      this.markClosed(item.sharedTaskId, item.sessionId);
    }
    for (const [id, identity] of identities) {
      const write = this.options.journal.close(identity);
      this.trackCloseWrite(id, write);
      await write;
    }
    return [...identities.keys()];
  }

  private surrendered = false;
  async drainForHandoff(): Promise<void> {
    if (!this.disposed) throw new Error('SharedTask host is still accepting work');
    await this.dispose(true);
  }

  async dispose(retiring = false): Promise<void> {
    this.disposed = true;
    if (retiring) this.surrendered = true;
    for (const [sharedTaskId, entry] of this.entries) {
      entry.access.close();
      this.options.revoke(sharedTaskId);
    }
    this.entries.clear();
    const persistence = Promise.allSettled([...this.pendingWrites, ...this.closeWrites.values()]);
    if (retiring) await Promise.allSettled([...this.creating.keys(), ...this.chains.values(), ...this.taskClosures.values()]);
    const writes = await persistence;
    for (const write of writes) if (write.status === 'rejected') throw write.reason;
  }
}
