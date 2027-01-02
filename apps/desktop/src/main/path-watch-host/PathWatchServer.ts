import fs from 'node:fs';
import path from 'node:path';

import type { PathWatchEvent, PathWatchMessage, PathWatchRequest } from './protocol.js';

export const PROBE_INTERVAL_MS = 30_000;
const HEARTBEAT_ANSWER_MS = 25_000;
const CHANGE_ANSWER_MS = 2_000;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code ?? 'unknown';

type WatchRequest = Extract<PathWatchRequest, { op: 'watch' }>;

export class PathWatchServer {
  private readonly watchers = new Map<number, fs.FSWatcher>();
  private readonly failed = new Map<number, WatchRequest>();
  private requests: PathWatchRequest[] = [];
  private events: PathWatchEvent[] = [];
  private heartbeatDue = false;
  private mayHaveMissedChanges = false;
  private draining = false;
  private probeSeq = 0;
  private answerProbe: ((answered: boolean) => void) | null = null;

  constructor(private readonly probeDir: string, private readonly post: (message: PathWatchMessage) => void) {}

  start(): void {
    const watcher = fs.watch(this.probeDir, (_event, name) => {
      if (name === String(this.probeSeq)) this.answerProbe?.(true);
    });
    watcher.on('error', error => this.post({ type: 'stream-failed', code: codeOf(error) }));
    this.waitForStream();
    setInterval(() => {
      this.heartbeatDue = true;
      void this.drain();
    }, PROBE_INTERVAL_MS);
  }

  receive(request: PathWatchRequest): void {
    this.requests.push(request);
    void this.drain();
  }

  private waitForStream(): void {
    fs.watch(this.probeDir, () => undefined).close();
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.requests.length > 0 || this.heartbeatDue) {
        const heartbeat = this.heartbeatDue;
        this.heartbeatDue = false;
        const answered = await this.probe(heartbeat ? HEARTBEAT_ANSWER_MS : CHANGE_ANSWER_MS);
        if (answered) {
          const gap = heartbeat && this.mayHaveMissedChanges;
          if (gap) this.mayHaveMissedChanges = false;
          this.post({ type: 'alive', heartbeat, gap });
        } else {
          this.mayHaveMissedChanges = true;
          this.post({ type: 'unanswered' });
        }
        if (heartbeat) this.requests.unshift(...this.failed.values());
        if (this.requests.length > 0) this.apply();
      }
    } finally {
      this.draining = false;
    }
  }

  private probe(timeoutMs: number): Promise<boolean> {
    const previous = path.join(this.probeDir, String(this.probeSeq));
    const current = path.join(this.probeDir, String(++this.probeSeq));
    return new Promise(resolve => {
      const finish = (answered: boolean) => {
        clearTimeout(timer);
        this.answerProbe = null;
        resolve(answered);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.answerProbe = finish;
      try {
        fs.writeFileSync(current, '');
        fs.rmSync(previous, { force: true });
      } catch (error) {
        this.post({ type: 'stream-failed', code: codeOf(error) });
        finish(false);
      }
    });
  }

  private apply(): void {
    const requests = this.requests;
    this.requests = [];
    const older = [...this.watchers.keys()];
    const opened: number[] = [];
    let rebuilt = false;
    for (const request of requests) {
      if (request.op === 'watch') {
        if (!this.open(request)) continue;
        opened.push(request.id);
        rebuilt = true;
      } else {
        this.watchers.get(request.id)?.close();
        this.failed.delete(request.id);
        if (this.watchers.delete(request.id)) rebuilt = true;
      }
    }
    if (!rebuilt) return;
    if (older.some(id => this.watchers.has(id))) this.mayHaveMissedChanges = true;
    this.waitForStream();
    this.flushEvents();
    const ids = opened.filter(id => this.watchers.has(id));
    if (ids.length > 0) this.post({ type: 'covered', ids });
  }

  private open(request: WatchRequest): boolean {
    const { id, path: target, recursive } = request;
    try {
      const watcher = fs.watch(target, { recursive }, (event, name) => {
        if (this.events.length === 0) setImmediate(() => this.flushEvents());
        this.events.push({ id, event, name });
      });
      watcher.on('error', error => this.post({ type: 'stream-failed', code: codeOf(error) }));
      this.watchers.set(id, watcher);
      this.failed.delete(id);
      return true;
    } catch (error) {
      if (!this.failed.has(id)) this.post({ type: 'path-error', id, code: codeOf(error) });
      this.failed.set(id, request);
      return false;
    }
  }

  private flushEvents(): void {
    if (this.events.length === 0) return;
    const events = this.events;
    this.events = [];
    this.post({ type: 'events', events });
  }
}
