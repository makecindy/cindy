import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import { release } from 'node:os';

const execute = promisify(execFile);
const failure = () => new Error('DESKTOP_PRIVACY_UNAVAILABLE');
const expired = () => new Error('DESKTOP_LEASE_EXPIRED');
type Helper = ChildProcessByStdio<Writable, Readable, null>;

export interface SessionPrivacy {
  available(): Promise<boolean>;
  set(enabled: boolean, current: () => boolean, end: (local: boolean) => void): Promise<void>;
  stop(): Promise<void>;
}

interface Running {
  covered: boolean;
  close(): Promise<void>;
}

export class WindowsSessionPrivacy implements SessionPrivacy {
  private running?: Running;
  private pending?: Promise<boolean>;
  private stopped: Promise<void> = Promise.resolve();
  private generation = 0;
  private retryAfter = 0;

  constructor(private readonly binary: () => string | null) {}

  async available(): Promise<boolean> {
    if (this.running) return this.running.covered;
    if (Date.now() < this.retryAfter || !(Number(release().split('.')[2]) >= 19041)) return false;
    if (this.pending) return this.pending;
    const bin = this.binary();
    if (!bin) return false;
    this.pending = this.stopped.then(async () => {
      try {
        const probe = execute(bin, ['--privacy-screen-check'], {
          windowsHide: true, timeout: 3000, maxBuffer: 256,
        });
        probe.child?.stdin?.end();
        const result = await probe;
        return result.stdout.trim() === 'privacy-capable-v1';
      } catch {
        return false;
      }
    }).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  stop(): Promise<void> {
    this.generation++;
    const active = this.running;
    this.running = undefined;
    if (active) this.stopped = active.close();
    return this.stopped;
  }

  async set(enabled: boolean, current: () => boolean, end: (local: boolean) => void): Promise<void> {
    if (!enabled) return this.stop();
    if (this.running?.covered) return;
    const generation = ++this.generation;
    const supported = await this.available();
    if (!current() || generation !== this.generation) throw expired();
    const binary = this.binary();
    if (!supported || !binary) throw failure();
    let child: Helper;
    try {
      child = spawn(binary, ['--privacy-screen'], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch {
      this.retryAfter = Date.now() + 30_000;
      throw failure();
    }
    return this.watch(child, () => generation === this.generation && current(), end);
  }

  private watch(child: Helper, current: () => boolean, end: (local: boolean) => void): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let buffer = '';
      let last = performance.now();
      let retired = false;
      let ended = false;
      let finish!: () => void;
      const closed = new Promise<void>((done) => { finish = done; });
      const active: Running = {
        covered: false,
        close: () => {
          if (!retired) {
            retired = true;
            clearInterval(timer);
            if (!active.covered) reject(expired());
            child.stdin.end();
            const kill = setTimeout(() => child.kill(), 800);
            kill.unref();
            void closed.then(() => clearTimeout(kill));
          }
          return closed;
        },
      };
      this.running = active;
      const lost = (reason: 'timeout' | 'protocol' | 'closed' | 'pipe' | 'mask-lost') => {
        if (this.running !== active || retired) return;
        this.retryAfter = Date.now() + 30_000;
        reject(failure());
        const stopSession = active.covered && current();
        if (this.running !== active) return;
        void this.stop();
        if (stopSession && !ended) end(false);
        try {
          console.warn('[cindy-remote-daemon] privacy screen unavailable', { reason, stopSession });
        } catch {
        }
      };
      const ping = () => {
        if (retired) return;
        if (performance.now() - last > 3000) return lost('timeout');
        if (child.stdin.writableLength > 128 || !child.stdin.writable) return lost('pipe');
        child.stdin.write('ping\n');
      };
      const timer = setInterval(ping, 500);
      timer.unref();
      child.on('error', () => lost('pipe'));
      child.stdin.on('error', () => lost('pipe'));
      child.stdout.on('error', () => lost('pipe'));
      child.once('close', () => {
        finish();
        lost('closed');
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (data: string) => {
        if (retired) return;
        buffer += data;
        if (buffer.length > 256) return lost('protocol');
        let offset: number;
        while ((offset = buffer.indexOf('\n')) >= 0 && !retired) {
          const word = buffer.slice(0, offset).trim();
          buffer = buffer.slice(offset + 1);
          last = performance.now();
          if (!current()) {
            if (this.running === active) void this.stop();
            return;
          }
          if (word === 'mask-lost') return lost('mask-lost');
          if (!active.covered && word === 'covered') {
            active.covered = true;
            resolve();
          } else if (word === 'local-exit' && !ended) {
            ended = true;
            end(true);
          } else if (!active.covered || word !== 'alive') {
            return lost('protocol');
          }
        }
      });
      ping();
    });
  }
}
