import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { WebContents } from 'electron';
import { PtyManager, type CreateOptions, type DataPayload, type ExitPayload, type PtyEventSink, type PtyOwner, type PtySnapshot } from './ptyManager.js';
import type { PtySpawnFn } from './ptyFactory.js';

export interface HostTerminalScope {
  key: string;
  revision: string;
  pluginId?: string;
  defaultCwd: string;
  createDefaultCwd?: boolean;
  environment: NodeJS.ProcessEnv;
  environmentForCwd?(cwd: string): NodeJS.ProcessEnv | undefined;
  assertCurrent(): void;
  onClosed?(dispose: () => void): () => void;
  onData?(payload: DataPayload): void;
  onExit?(payload: ExitPayload): void;
  allowHeld?: boolean;
  reattachExisting?: boolean;
  sharedGuest?: boolean;
}

export type HostTerminalStart = Pick<CreateOptions, 'cwd' | 'program' | 'cols' | 'rows' | 'shellPref'> & { id?: string };

class ProcessOwner extends EventEmitter implements PtyOwner {
  private destroyed = false;
  readonly settled = new Map<string, string>();
  readonly sharedGuestJobs = new Set<string>();
  isDestroyed() { return this.destroyed; }
  destroy() { if (!this.destroyed) { this.destroyed = true; this.settled.clear(); this.sharedGuestJobs.clear(); this.emit('destroyed'); } }
}

interface PendingStart {
  id: string;
  startedAt: number;
  cancelled: boolean;
  sharedGuest?: boolean;
}

interface ScopeEntry {
  revision: string;
  pluginId?: string;
  owner: ProcessOwner;
  pendingStarts: Set<PendingStart>;
  assertCurrent(): void;
  unsubscribeClose?: () => void;
}

const MAX_CONCURRENT_JOBS_PER_OWNER = 10;
const MAX_SETTLED_JOBS_PER_OWNER = 100;

export class TerminalJobLimitError extends Error {
  readonly limit = MAX_CONCURRENT_JOBS_PER_OWNER;
  constructor(readonly current: number) { super('TERMINAL_JOB_LIMIT'); }
}

export class TerminalNotFoundError extends Error {
  constructor() { super('TERMINAL_NOT_FOUND'); }
}

const isWindow = (owner: PtyOwner): owner is WebContents => 'send' in owner && typeof owner.send === 'function';
const dimensions = (value: number | undefined) => value === undefined || (Number.isSafeInteger(value) && value >= 1 && value <= 1000);

export interface OwnerTerminalSink {
  emitData(payload: DataPayload): void;
  emitExit(payload: ExitPayload): void;
}

export class HostTerminalService {
  readonly manager: PtyManager<PtyOwner>;
  private readonly scopes = new Map<string, ScopeEntry>();
  private readonly activePendingStarts = new Set<PendingStart>();
  private readonly ownerSinks = new WeakMap<PtyOwner, OwnerTerminalSink>();
  private uiSink?: PtyEventSink;
  private fallback?: (owner: WebContents) => WebContents | null;

  constructor(private readonly deps: { spawn?: PtySpawnFn; assertNewWork?: () => void; trackDisposedExits?: boolean } = {}) {
    this.manager = new PtyManager<PtyOwner>({ spawn: deps.spawn,
      observeDisposedExit: deps.trackDisposedExits ?? Boolean(deps.assertNewWork),
      sink: {
        emitData: (owner, payload) => {
          if (isWindow(owner)) this.uiSink?.emitData(owner, payload);
          else this.ownerSinks.get(owner)?.emitData(payload);
        },
        emitExit: (owner, payload) => {
          if (isWindow(owner)) this.uiSink?.emitExit(owner, payload);
          else {
            if (owner instanceof ProcessOwner) {
              owner.sharedGuestJobs.delete(payload.id);
              if (payload.generation) {
                owner.settled.set(payload.id, payload.generation);
                if (owner.settled.size > MAX_SETTLED_JOBS_PER_OWNER) {
                  const [id, generation] = owner.settled.entries().next().value!;
                  owner.settled.delete(id);
                  this.manager.dispose(id, generation);
                }
              }
            }
            this.ownerSinks.get(owner)?.emitExit(payload);
          }
        },
      },
      resolveFallbackOwner: owner => isWindow(owner) ? this.fallback?.(owner) ?? null : null,
    });
  }

  bindUi(sink: PtyEventSink, fallback?: (owner: WebContents) => WebContents | null): void {
    this.uiSink = sink; this.fallback = fallback;
  }

  attachOwnerSink(owner: PtyOwner, sink: OwnerTerminalSink): void {
    this.ownerSinks.set(owner, sink);
  }

  detachOwnerSink(owner: PtyOwner): void {
    this.ownerSinks.delete(owner);
  }

  private disposeEntry(key: string, entry: ScopeEntry): void {
    if (this.scopes.get(key) !== entry) return;
    this.scopes.delete(key);
    entry.unsubscribeClose?.();
    this.ownerSinks.delete(entry.owner);
    entry.owner.destroy();
  }

  private resolve(scope: HostTerminalScope, create = false): ScopeEntry | undefined {
    let entry = this.scopes.get(scope.key);
    try { scope.assertCurrent(); } catch (error) {
      if (entry?.revision === scope.revision) this.disposeEntry(scope.key, entry);
      throw error;
    }
    if (entry) {
      let valid = entry.revision === scope.revision;
      try { if (!scope.allowHeld) entry.assertCurrent(); } catch { valid = false; }
      if (!valid) { this.disposeEntry(scope.key, entry); entry = undefined; }
    }
    if (!entry && create) {
      entry = { owner: new ProcessOwner(), pendingStarts: new Set(), revision: scope.revision, pluginId: scope.pluginId, assertCurrent: scope.assertCurrent };
      this.scopes.set(scope.key, entry);
      const captured = entry;
      entry.unsubscribeClose = scope.onClosed?.(() => this.disposeEntry(scope.key, captured));
    }
    if (entry && (scope.onData || scope.onExit)) {
      this.ownerSinks.set(entry.owner, {
        emitData: payload => scope.onData?.(payload),
        emitExit: payload => scope.onExit?.(payload),
      });
    }
    return entry;
  }

  async start(scope: HostTerminalScope, input: Partial<HostTerminalStart>, signal?: AbortSignal, admit?: () => void): Promise<PtySnapshot> {
    scope.assertCurrent(); signal?.throwIfAborted();
    const id = input.id ?? randomUUID();
    const existingEntry = scope.reattachExisting && this.manager.has(id) ? this.resolve(scope) : undefined;
    const retained = existingEntry && this.manager.list(existingEntry.owner).find(item => item.id === id);
    if (retained) {
      if (scope.sharedGuest && existingEntry && retained.status !== 'exited') existingEntry.owner.sharedGuestJobs.add(id);
      admit?.();
      return retained;
    }
    if (!dimensions(input.cols) || !dimensions(input.rows)) throw new Error('INVALID_TERMINAL_SIZE');
    const requested = input.cwd ?? scope.defaultCwd;
    if (!path.isAbsolute(requested) || requested.includes('\0')) throw new Error('INVALID_TERMINAL_CWD');
    this.deps.assertNewWork?.();
    const entry = this.resolve(scope, true)!;
    this.assertJobCapacity(entry);
    const pending: PendingStart = { id, startedAt: Date.now(), cancelled: false, ...(scope.sharedGuest ? { sharedGuest: true } : {}) };
    entry.pendingStarts.add(pending);
    this.activePendingStarts.add(pending);
    let createdGeneration: string | undefined;
    try {
      if (input.cwd === undefined && scope.createDefaultCwd) await fs.mkdir(requested, { recursive: true });
      const cwd = await fs.realpath(requested);
      if (!(await fs.stat(cwd)).isDirectory()) throw new Error('INVALID_TERMINAL_CWD');
      scope.assertCurrent(); signal?.throwIfAborted();
      if (pending.cancelled) throw new TerminalNotFoundError();
      if (this.resolve(scope) !== entry) throw new Error('TERMINAL_SCOPE_CHANGED');
      admit?.();
      const existing = this.manager.has(id);
      if (existing && !this.manager.isOwned(id, entry.owner)) throw new Error('TERMINAL_SCOPE_CHANGED');
      if (existing && scope.reattachExisting) {
        const snapshot = this.manager.list(entry.owner).find(item => item.id === id)!;
        if (scope.sharedGuest && snapshot.status !== 'exited') entry.owner.sharedGuestJobs.add(id);
        return snapshot;
      }
      const worktreeEnvironment = scope.environmentForCwd?.(requested);
      const env = worktreeEnvironment ? { ...scope.environment, ...worktreeEnvironment } : scope.environment;
      this.deps.assertNewWork?.();
      this.manager.create({ ...input, id, cwd, owner: entry.owner, inheritEnv: false, env, retainOutput: true });
      const snapshot = this.manager.list(entry.owner).find(item => item.id === id)!;
      if (!existing) createdGeneration = snapshot?.generation;
      if (scope.sharedGuest && snapshot?.status !== 'exited') entry.owner.sharedGuestJobs.add(id);
      scope.assertCurrent(); signal?.throwIfAborted();
      return snapshot;
    } catch (error) {
      if (createdGeneration !== undefined) {
        entry.owner.sharedGuestJobs.delete(id);
        this.manager.dispose(id, createdGeneration);
      }
      throw error;
    } finally {
      entry.pendingStarts.delete(pending);
      this.activePendingStarts.delete(pending);
      this.releaseEmptyScope(scope.key, entry);
    }
  }

  maintenanceActiveCount(): number | null {
    const unexited = this.manager.unexitedCount();
    if (unexited === null) return null;
    return this.activePendingStarts.size + unexited;
  }

  hasPendingSharedGuestWorkFor(pluginId: string): boolean {
    for (const [key, entry] of [...this.scopes]) {
      if (entry.pluginId !== pluginId) continue;
      try {
        entry.assertCurrent();
      } catch {
        this.disposeEntry(key, entry);
        continue;
      }
      for (const pending of entry.pendingStarts) {
        if (!pending.cancelled && pending.sharedGuest === true) return true;
      }
      if (entry.owner.sharedGuestJobs.size === 0) continue;
      for (const job of this.manager.list(entry.owner)) {
        if (job.status !== 'exited' && entry.owner.sharedGuestJobs.has(job.id)) {
          return true;
        }
      }
    }
    return false;
  }

  list(scope: HostTerminalScope): PtySnapshot[] {
    const entry = this.resolve(scope);
    return entry ? this.manager.list(entry.owner) : [];
  }

  private assertJobCapacity(entry: ScopeEntry): void {
    const active = entry.pendingStarts.size + this.manager.list(entry.owner).filter(job => job.status !== 'exited').length;
    if (active >= MAX_CONCURRENT_JOBS_PER_OWNER) throw new TerminalJobLimitError(active);
  }

  private require(scope: HostTerminalScope, id: string): ScopeEntry {
    const entry = this.resolve(scope);
    if (!entry || !this.manager.isOwned(id, entry.owner)) throw new TerminalNotFoundError();
    return entry;
  }

  read(scope: HostTerminalScope, id: string, cursor = 0, generation?: string, includeSession = false) {
    const entry = this.require(scope, id);
    if (scope.sharedGuest && this.manager.list(entry.owner).find(item => item.id === id)?.status !== 'exited') {
      entry.owner.sharedGuestJobs.add(id);
    }
    return this.manager.read(id, cursor, generation, includeSession);
  }

  write(scope: HostTerminalScope, id: string, data: string): void {
    const entry = this.require(scope, id);
    if (Buffer.byteLength(data) > 64 * 1024) throw new Error('TERMINAL_INPUT_TOO_LARGE');
    if (this.manager.list(entry.owner).find(item => item.id === id)?.status !== 'running') throw new Error('TERMINAL_NOT_RUNNING');
    if (scope.sharedGuest) entry.owner.sharedGuestJobs.add(id);
    this.manager.write(id, data);
  }

  resize(scope: HostTerminalScope, id: string, cols: number, rows: number): void {
    const entry = this.require(scope, id);
    if (!dimensions(cols) || !dimensions(rows)) throw new Error('INVALID_TERMINAL_SIZE');
    if (scope.sharedGuest && this.manager.list(entry.owner).find(item => item.id === id)?.status !== 'exited') {
      entry.owner.sharedGuestJobs.add(id);
    }
    this.manager.resize(id, cols, rows);
  }

  stop(scope: HostTerminalScope, id: string): void {
    const entry = this.resolve(scope);
    if (entry && this.cancelPending(entry, pending => pending.id === id) && !this.manager.isOwned(id, entry.owner)) return;
    this.require(scope, id);
    this.manager.stop(id);
  }

  restart(scope: HostTerminalScope, id: string): PtySnapshot {
    const entry = this.require(scope, id);
    this.deps.assertNewWork?.();
    if (this.manager.list(entry.owner).find(item => item.id === id)?.status === 'exited') this.assertJobCapacity(entry);
    this.manager.restart(id, entry.owner);
    entry.owner.settled.delete(id);
    if (scope.sharedGuest) entry.owner.sharedGuestJobs.add(id);
    return this.manager.list(entry.owner).find(item => item.id === id)!;
  }

  async stopAll(scope: HostTerminalScope, timeoutMs = 2500, before?: number): Promise<{ stopped: number; complete: boolean }> {
    const entry = this.resolve(scope);
    if (!entry) return { stopped: 0, complete: true };
    this.cancelPending(entry, pending => before === undefined || pending.startedAt <= before);
    const sessions = this.manager.list(entry.owner).filter(item => item.status !== 'exited'
      && (before === undefined || item.startedAt <= before));
    for (const session of sessions) this.manager.stop(session.id);
    const targets = new Set(sessions.map(session => session.generation));
    const complete = () => !this.manager.list(entry.owner).some(
      item => targets.has(item.generation) && item.status !== 'exited',
    );
    const deadline = Date.now() + timeoutMs;
    while (!complete() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    return { stopped: sessions.length, complete: complete() };
  }

  async dispose(scope: HostTerminalScope, id: string, timeoutMs = 2500): Promise<void> {
    const entry = this.resolve(scope);
    if (!entry) throw new TerminalNotFoundError();
    const cancelled = this.cancelPending(entry, pending => pending.id === id);
    const current = this.manager.list(entry.owner).find(item => item.id === id);
    if (!current) {
      if (cancelled) return;
      throw new TerminalNotFoundError();
    }
    if (current.status !== 'exited') this.manager.stop(id);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const next = this.manager.list(entry.owner).find(item => item.id === id);
      if (!next || next.generation !== current.generation) return;
      if (next.status === 'exited') { this.forget(scope, id); return; }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('TERMINAL_STOP_UNKNOWN');
  }

  forget(scope: HostTerminalScope, id: string): void {
    const entry = this.require(scope, id);
    if (this.manager.list(entry.owner).find(item => item.id === id)?.status !== 'exited') throw new Error('TERMINAL_STILL_RUNNING');
    entry.owner.sharedGuestJobs.delete(id);
    this.manager.dispose(id);
    entry.owner.settled.delete(id);
    this.releaseEmptyScope(scope.key, entry);
  }

  private cancelPending(entry: ScopeEntry, matches: (pending: PendingStart) => boolean): boolean {
    let cancelled = false;
    for (const pending of entry.pendingStarts) {
      if (!matches(pending)) continue;
      pending.cancelled = true;
      cancelled = true;
    }
    return cancelled;
  }

  private releaseEmptyScope(key: string, entry: ScopeEntry): void {
    if (!entry.pendingStarts.size && !this.manager.list(entry.owner).length) this.disposeEntry(key, entry);
  }

  disposePlugin(id: string): void {
    for (const [key, entry] of this.scopes) if (entry.pluginId === id) this.disposeEntry(key, entry);
  }

  disposeScoped(): void {
    for (const [key, entry] of this.scopes) this.disposeEntry(key, entry);
  }
}
