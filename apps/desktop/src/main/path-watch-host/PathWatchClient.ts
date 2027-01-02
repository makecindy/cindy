import { AsyncResource } from 'node:async_hooks';
import { EventEmitter } from 'node:events';

import type { PathWatchListener, PathWatchOptions, PathWatcher } from '../pathWatch.js';
import type { PathWatchMessage, PathWatchRequest } from './protocol.js';

export interface PathWatchChild {
  postMessage(message: PathWatchRequest): void;
  onMessage(listener: (message: PathWatchMessage) => void): void;
  onExit(listener: (code: number) => void): void;
  kill(): void;
}

export interface PathWatchClientDeps {
  ready: Promise<void>;
  assertReadable(target: string): void;
  createProbeDir(): string;
  removeProbeDir(directory: string): void;
  fork(probeDir: string): PathWatchChild;
  log: { info(message: string, fields?: object): void; warn(message: string, fields?: object): void };
}

export const PROOF_TIMEOUT_MS = 75_000;
export const START_TIMEOUT_MS = 180_000;
const RESTART_BASE_MS = 500;
const RESTART_MAX_MS = 30_000;

interface Entry {
  path: string;
  recursive: boolean;
  listener: PathWatchListener;
  watcher: RemotePathWatcher;
  mounted: boolean;
}

class RemotePathWatcher extends EventEmitter implements PathWatcher {
  live = false;

  constructor(private readonly release: () => boolean) { super(); }

  close(): void {
    if (this.release()) process.nextTick(() => this.emit('close'));
  }
}

export class PathWatchClient {
  private readonly entries = new Map<number, Entry>();
  private nextId = 1;
  private generation = 0;
  private child: PathWatchChild | null = null;
  private probeDir: string | null = null;
  private proofTimer: ReturnType<typeof setTimeout> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private answering = true;
  private isReady = false;
  private disposed = false;

  constructor(private readonly deps: PathWatchClientDeps) {
    void deps.ready.then(() => {
      this.isReady = true;
      this.startIfNeeded();
    });
  }

  readonly watch = (target: string, options: PathWatchOptions, listener: PathWatchListener): PathWatcher => {
    const id = this.nextId++;
    const watcher = new RemotePathWatcher(() => this.release(id));
    if (this.disposed) return watcher;
    this.deps.assertReadable(target);
    const entry = { path: target, recursive: options.recursive === true, listener: AsyncResource.bind(listener), watcher, mounted: false };
    this.entries.set(id, entry);
    if (this.child) this.register(this.child, id, entry);
    else this.startIfNeeded();
    return watcher;
  };

  dispose(): void {
    this.disposed = true;
    this.entries.clear();
    this.stopChild();
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }

  private release(id: number): boolean {
    if (!this.entries.delete(id)) return false;
    this.child?.postMessage({ op: 'close', id });
    return true;
  }

  private register(child: PathWatchChild, id: number, entry: Entry): void {
    child.postMessage({ op: 'watch', id, path: entry.path, recursive: entry.recursive });
  }

  private startIfNeeded(): void {
    if (this.disposed || !this.isReady || this.child || this.restartTimer || this.entries.size === 0) return;
    const generation = ++this.generation;
    const current = () => generation === this.generation;
    let child: PathWatchChild;
    try {
      this.probeDir = this.deps.createProbeDir();
      child = this.deps.fork(this.probeDir);
    } catch (error) {
      this.replace('fork-failed', { code: (error as NodeJS.ErrnoException).code ?? 'unknown' });
      return;
    }
    this.child = child;
    child.onMessage(message => { if (current()) this.receive(message); });
    child.onExit(code => { if (current()) this.replace('exited', { code }); });
    this.armProofTimer(START_TIMEOUT_MS);
    for (const [id, entry] of this.entries) this.register(child, id, entry);
  }

  private stopChild(): void {
    this.generation++;
    if (this.proofTimer) clearTimeout(this.proofTimer);
    this.proofTimer = null;
    const child = this.child;
    const probeDir = this.probeDir;
    this.child = null;
    this.probeDir = null;
    this.answering = true;
    for (const entry of this.entries.values()) entry.mounted = false;
    this.refreshLive();
    child?.kill();
    if (probeDir) this.deps.removeProbeDir(probeDir);
  }

  private replace(reason: string, fields: object = {}): void {
    this.stopChild();
    const delayMs = Math.min(RESTART_BASE_MS * 2 ** this.failures, RESTART_MAX_MS);
    this.failures++;
    this.deps.log.warn('path watch process replaced', { reason, delayMs, watches: this.entries.size, ...fields });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.startIfNeeded();
    }, delayMs);
    this.restartTimer.unref?.();
  }

  private armProofTimer(timeoutMs: number): void {
    if (this.proofTimer) clearTimeout(this.proofTimer);
    this.proofTimer = setTimeout(() => this.replace('no-proof', { timeoutMs }), timeoutMs);
    this.proofTimer.unref?.();
  }

  private receive(message: PathWatchMessage): void {
    switch (message.type) {
      case 'events':
        for (const { id, event, name } of message.events) this.notify(id, event, name);
        return;
      case 'covered':
        for (const id of message.ids) this.cover(id);
        return;
      case 'alive':
        if (message.heartbeat) this.failures = 0;
        this.armProofTimer(PROOF_TIMEOUT_MS);
        if (!message.gap) return;
        this.answering = true;
        this.refreshLive();
        for (const id of [...this.entries.keys()]) this.notify(id, 'rename', null);
        return;
      case 'unanswered':
        this.answering = false;
        this.refreshLive();
        return;
      case 'path-error':
        this.deps.log.warn('path watch will be retried', { code: message.code });
        return;
      case 'stream-failed':
        this.replace('stream-failed', { code: message.code });
    }
  }

  private notify(id: number, event: string, name: string | null): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    try {
      entry.listener(event, name);
    } catch (error) {
      this.deps.log.warn('path watch listener failed', { code: (error as NodeJS.ErrnoException).code ?? 'unknown' });
    }
  }

  private refreshLive(): void {
    for (const { watcher, mounted } of this.entries.values()) watcher.live = mounted && this.answering;
  }

  private cover(id: number): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.mounted = true;
    this.refreshLive();
    this.notify(id, 'rename', null);
  }
}
