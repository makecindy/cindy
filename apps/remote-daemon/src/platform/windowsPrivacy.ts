import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import { release } from 'node:os';

const execute = promisify(execFile);
const failure = () => new Error('DESKTOP_PRIVACY_UNAVAILABLE');
const expired = () => new Error('DESKTOP_LEASE_EXPIRED');
type Helper = ChildProcessByStdio<Writable, Readable, null>;

export function windowsPrivacyStartEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CINDY_WINDOWS_PRIVACY_SCREEN === '1';
}

export interface SessionPrivacy {
  available(): Promise<boolean>;
  set(enabled: boolean, current: () => boolean, end: (local: boolean) => void): Promise<void>;
  stop(): Promise<void>;
}

const timeout = () => new Error('DESKTOP_PRIVACY_TIMEOUT');
const deadlineMs = 3000;

interface Running {
  confirmed(): boolean;
  current: () => boolean;
  close(): Promise<void>;
}

type BinaryResolver = () => string | null | Promise<string | null>;

async function probeHelper(resolveBinary: BinaryResolver, signal: AbortSignal): Promise<string | null> {
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let kill: (() => void) | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timeout()), deadlineMs);
    signal.addEventListener('abort', () => reject(expired()), { once: true });
  });
  try {
    const binary = await Promise.race([resolveBinary(), limit]);
    if (!binary) return null;
    signal.throwIfAborted();
    const probe = execute(binary, ['--privacy-screen-check'], {
      windowsHide: true, maxBuffer: 256,
    });
    kill = () => { probe.child?.kill(); };
    const pipe = new Promise<never>((_, reject) => {
      probe.child?.stdin?.on('error', reject);
      probe.child?.stdin?.end();
    });
    const { stdout } = await Promise.race([probe, limit, pipe]);
    return stdout === 'privacy-capable-v3\n' ? binary : null;
  } catch (error) {
    try { kill?.(); } catch {}
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export class WindowsSessionPrivacy implements SessionPrivacy {
  private running?: Running;
  private pending?: { controller: AbortController; result: Promise<string | null> };
  private awaitingExit = false;
  private stopped: Promise<void> = Promise.resolve();
  private generation = 0;
  private retryAfter = 0;

  constructor(private readonly binary: BinaryResolver) {}

  private async probe(): Promise<string | null> {
    if (Date.now() < this.retryAfter || !(Number(release().split('.')[2]) >= 19041)) return null;
    if (this.pending) return this.pending.result;
    const controller = new AbortController();
    const result = this.stopped.then(() =>
      this.awaitingExit ? null : probeHelper(this.binary, controller.signal),
    ).finally(() => {
      if (this.pending?.controller === controller) this.pending = undefined;
    });
    this.pending = { controller, result };
    return result;
  }

  async available(): Promise<boolean> {
    if (this.running) return this.running.confirmed();
    try {
      return !!await this.probe();
    } catch {
      return false;
    }
  }

  stop(): Promise<void> {
    this.generation++;
    if (this.pending) {
      const probe = this.pending;
      this.pending = undefined;
      probe.controller.abort();
      this.stopped = probe.result.then(() => {}, () => {});
    }
    const active = this.running;
    this.running = undefined;
    if (active) this.stopped = active.close();
    return this.stopped;
  }

  async set(enabled: boolean, current: () => boolean, end: (local: boolean) => void): Promise<void> {
    if (!current()) throw expired();
    if (!enabled) {
      await this.stop();
      if (this.awaitingExit) throw failure();
      return;
    }
    if (this.running) {
      if (this.running.current === current && this.running.confirmed()) return;
      throw failure();
    }
    const generation = ++this.generation;
    let binary: string | null;
    try {
      binary = await this.probe();
    } catch (error) {
      if (generation !== this.generation || !current()) throw expired();
      if (error instanceof Error && error.message === 'DESKTOP_PRIVACY_TIMEOUT') throw error;
      throw failure();
    }
    if (!current() || generation !== this.generation) throw expired();
    if (!binary) throw failure();
    let child: Helper;
    try {
      child = spawn(binary, ['--privacy-screen'], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch {
      this.retryAfter = Date.now() + 30_000;
      throw failure();
    }
    await this.watch(child, current, end);
    if (!current() || generation !== this.generation) throw expired();
  }

  private watch(child: Helper, current: () => boolean, end: (local: boolean) => void): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let buffer = '';
      let sequence = 0;
      let pending = false;
      let displays = 0;
      let covered = false;
      let last = performance.now();
      let exited = false;
      let finish!: () => void;
      const closed = new Promise<void>((done) => { finish = done; });
      const active: Running = {
        current,
        confirmed: () => covered && valid() && performance.now() - last < deadlineMs &&
          child.stdin.writable && child.stdout.readable,
        close: () => {
          clearInterval(timer);
          clearTimeout(deadline);
          if (!covered) reject(expired());
          if (!exited) {
            this.awaitingExit = true;
            const kill = setTimeout(() => {
              try { child.kill(); } catch {}
            }, 800);
            const giveUp = setTimeout(() => {
              child.stdin.destroy();
              child.stdout.destroy();
              finish();
            }, 1600);
            void closed.then(() => {
              clearTimeout(kill);
              clearTimeout(giveUp);
            });
            try { child.stdin.end(); } catch { child.stdin.destroy(); }
          }
          return closed;
        },
      };
      this.running = active;
      const valid = () => {
        if (this.running !== active) return false;
        if (!current() && this.running === active) void this.stop();
        return this.running === active;
      };
      const lost = (reason: 'timeout' | 'protocol' | 'closed' | 'pipe' | 'mask-lost') => {
        if (!valid()) return;
        this.retryAfter = Date.now() + 30_000;
        reject(reason === 'timeout' ? timeout() : failure());
        const stopSession = covered;
        try {
          if (stopSession) end(false);
        } finally {
          if (this.running === active) void this.stop();
        }
        try {
          console.warn('[cindy-remote-daemon] privacy screen unavailable', { reason, stopSession });
        } catch {}
      };
      const ping = () => {
        if (!valid()) return;
        if (performance.now() - last >= deadlineMs) return lost('timeout');
        if (child.stdin.writableLength > 128 || !child.stdin.writable) return lost('pipe');
        if (pending) return;
        pending = true;
        try {
          child.stdin.write('ping ' + ++sequence + '\n', (error) => {
            if (error) lost('pipe');
          });
        } catch {
          lost('pipe');
        }
      };
      const deadline = setTimeout(() => lost('timeout'), deadlineMs);
      const timer = setInterval(ping, 500);
      timer.unref();
      const exit = () => {
        if (exited) return;
        exited = true;
        this.awaitingExit = false;
        finish();
        lost('closed');
      };
      child.on('error', () => lost('closed'));
      child.once('exit', exit);
      child.once('close', exit);
      child.stdin.on('error', () => lost('pipe'));
      child.stdin.once('close', () => lost('pipe'));
      child.stdout.on('error', () => lost('pipe'));
      child.stdout.once('end', () => lost('pipe'));
      child.stdout.once('close', () => lost('pipe'));
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (data: string) => {
        if (!valid()) return;
        if (performance.now() - last >= deadlineMs) return lost('timeout');
        if (!child.stdin.writable || !child.stdout.readable) return lost('pipe');
        buffer += data;
        if (buffer.length > 256) return lost('protocol');
        let offset: number;
        while ((offset = buffer.indexOf('\n')) >= 0) {
          const word = buffer.slice(0, offset);
          buffer = buffer.slice(offset + 1);
          if (word === 'ready' || word === 'alive') continue;
          if (word === 'mask-lost') return lost('mask-lost');
          if (word === 'local-exit') {
            reject(failure());
            try {
              end(true);
            } finally {
              if (this.running === active) void this.stop();
            }
            return;
          }
          const receipt = /^covered-v2 ([1-9]\d*) ([1-9]\d?)\/([1-9]\d?)$/.exec(word);
          if (!pending || !receipt || receipt[1] !== String(sequence) || receipt[2] !== receipt[3] ||
              Number(receipt[2]) > 32 || (displays && displays !== Number(receipt[2]))) {
            return lost('protocol');
          }
          displays = Number(receipt[2]);
          pending = false;
          last = performance.now();
          deadline.refresh();
        }
        if (displays && !buffer && !covered && valid()) {
          covered = true;
          resolve();
        }
      });
      ping();
    });
  }
}
