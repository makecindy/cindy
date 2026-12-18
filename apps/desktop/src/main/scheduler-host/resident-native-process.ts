import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:net';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import type { ResidentProcessFactory } from './resident-process.js';
import type { ResidentScopeIdentity } from './resident-scope-owner.js';

export class NativeResidentOwner {
  readonly child: ChildProcessWithoutNullStreams;
  private pending: { type: string; resolve(value: Record<string, unknown>): void; reject(error: Error): void; timer: NodeJS.Timeout } | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private failure: Error | null = null;
  private released = false;
  private listeners = new Set<(error: Error) => void>();
  private authorizeStart: (() => { allowed: boolean; deadline: number | null }) | null = null;

  constructor(executable: string, readonly identity: ResidentScopeIdentity, readonly receiptPath: string) {
    if (process.platform !== 'win32') throw new Error('Native resident owner requires Windows');
    this.child = spawn(executable, [], { detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdin.on('error', error => this.fail(error));
    this.child.stderr.resume();
    this.child.on('error', error => this.fail(error));
    const output = createInterface({ input: this.child.stdout });
    output.on('line', line => this.receive(line));
    output.on('close', () => { if (!this.released) this.fail(new Error('Native resident owner exited without release confirmation')); });
  }

  onFailure(listener: (error: Error) => void): void {
    this.listeners.add(listener);
    if (this.failure) queueMicrotask(() => listener(this.failure!));
  }

  private fail(error: Error): void {
    if (this.failure || this.released) return;
    this.failure = error;
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(error);
      this.pending = null;
    }
    for (const listener of this.listeners) listener(error);
  }

  private receive(line: string): void {
    try {
      const message = JSON.parse(line) as Record<string, unknown>;
      if (message.type === 'authorize' && this.pending?.type === 'started') {
        const identity = message.identity as Partial<ResidentScopeIdentity> | undefined;
        if (!identity || identity.scheduleId !== this.identity.scheduleId || identity.generation !== this.identity.generation ||
            identity.bootIdentity !== this.identity.bootIdentity || identity.scopeNonce !== this.identity.scopeNonce) throw new Error('Native resident owner identity mismatch');
        const authorization = this.authorizeStart?.() ?? { allowed: false, deadline: null };
        this.child.stdin.write(`${JSON.stringify({ type: 'authorization', identity: this.identity, ...authorization })}\n`, error => { if (error) this.fail(error); });
        return;
      }
      if (!this.pending || message.type !== this.pending.type) throw new Error('Unexpected native resident owner response');
      if (message.type === 'ready' || message.type === 'committed' || message.type === 'released') {
        const identity = message.identity as Partial<ResidentScopeIdentity> | undefined;
        if (!identity || identity.scheduleId !== this.identity.scheduleId || identity.generation !== this.identity.generation ||
            identity.bootIdentity !== this.identity.bootIdentity || identity.scopeNonce !== this.identity.scopeNonce) {
          throw new Error('Native resident owner identity mismatch');
        }
      }
      if (message.type === 'ready' && message.startAuthorization !== 1) throw new Error('Native resident owner lacks start authorization');
      if (message.type === 'released') this.released = true;
      const pending = this.pending;
      this.pending = null;
      clearTimeout(pending.timer);
      pending.resolve(message);
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
      this.child.kill();
    }
  }

  request(frame: Record<string, unknown>, expected: string): Promise<Record<string, unknown>> {
    const run = () => new Promise<Record<string, unknown>>((resolveRequest, reject) => {
      if (this.failure) return reject(this.failure);
      if (this.released) return reject(new Error('Native resident owner already released'));
      const timer = setTimeout(() => {
        this.fail(new Error(`Native resident owner ${expected} timed out`));
        this.child.kill();
      }, 10_000);
      this.pending = { type: expected, resolve: resolveRequest, reject, timer };
      this.child.stdin.write(`${JSON.stringify(frame)}\n`, error => { if (error) this.fail(error); });
    });
    const result = this.queue.then(run);
    this.queue = result.catch(() => {});
    return result;
  }

  setStartAuthorization(authorize: () => { allowed: boolean; deadline: number | null }): void {
    this.authorizeStart = authorize;
  }

  async prepare(): Promise<void> {
    await this.request({ type: 'prepare', identity: this.identity, receiptPath: this.receiptPath }, 'ready');
  }

  async commit(): Promise<void> {
    await this.request({ type: 'commit' }, 'committed');
  }

  async release(): Promise<Record<string, unknown>> {
    return this.request({ type: 'release' }, 'released');
  }
}

export function nativeResidentProcessFactory(owner: NativeResidentOwner, authorizeStart: () => { allowed: boolean; deadline: number | null }): ResidentProcessFactory {
  owner.setStartAuthorization(authorizeStart);
  let used = false;
  return (command, cwd, env) => {
    if (used) throw new Error('Native resident owner cannot start twice');
    used = true;
    const [stdin, stdout, stderr] = [new PassThrough(), new PassThrough(), new PassThrough()];
    const child = Object.assign(new EventEmitter(), { pid: undefined as number | undefined, stdin, stdout, stderr });
    const servers: Server[] = [];
    let notify: ((error: Error) => void) | undefined;
    let stopping = false;
    let rootExited = false;
    let closedOutputs = 0;
    let pollTimer: NodeJS.Timeout | undefined;
    let releaseJob: Promise<void> | undefined;
    const cleanup = () => { for (const server of servers) server.close(); };
    const fail = (error: Error) => {
      clearTimeout(pollTimer);
      cleanup();
      if (child.pid === undefined && child.listenerCount('error')) child.emit('error', error);
      notify?.(error);
    };
    owner.onFailure(fail);
    for (const output of [stdout, stderr]) {
      let closed = false;
      const finish = () => {
        if (closed) return;
        closed = true;
        if (++closedOutputs === 2 && rootExited) child.emit('close', null, null);
      };
      output.once('end', finish);
      output.once('close', finish);
    }
    let paths: string[];
    try {
      paths = [stdin, stdout, stderr].map((stream, index) => {
        const path = `\\\\.\\pipe\\cindy-resident-${randomUUID()}`;
        const server = createServer(socket => {
          server.close();
          if (stream.destroyed) { socket.destroy(); return; }
          socket.on('error', () => stream.destroy());
          socket.once('close', () => { if (index === 0) stream.destroy(); else stream.end(); });
          stream.once('close', () => socket.destroy());
          if (index === 0) stdin.pipe(socket); else socket.pipe(stream);
        });
        server.on('error', error => fail(error));
        stream.once('close', () => server.close());
        servers.push(server);
        server.listen(path);
        if (!server.listening) throw new Error('Resident script pipe failed to listen');
        return path;
      });
    } catch (error) {
      paths = [];
      queueMicrotask(() => fail(error instanceof Error ? error : new Error(String(error))));
    }
    const poll = () => {
      if (stopping || rootExited) return;
      void owner.request({ type: 'status' }, 'status').then(status => {
        if (typeof status.exitCode === 'number') {
          rootExited = true;
          child.emit('exit', status.exitCode, null);
          if (closedOutputs === 2) child.emit('close', status.exitCode, null);
        } else if (!stopping) {
          pollTimer = setTimeout(poll, 100);
        }
      }).catch(fail);
    };
    if (paths.length === 3) {
      const application = process.env.ComSpec || resolve(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
      void owner.request({ type: 'start', options: {
        application, commandLine: `"${application}" /d /s /c "${command}"`, cwd,
        env: Object.entries(env).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${value}`),
        stdinPath: paths[0], stdoutPath: paths[1], stderrPath: paths[2],
      } }, 'started').then(message => {
        if (message.denied === true) throw new Error('Native resident start denied');
        if (typeof message.pid !== 'number' || !Number.isSafeInteger(message.pid) || message.pid < 1) throw new Error('Invalid native resident pid');
        child.pid = message.pid;
        poll();
      }).catch(error => {
        fail(error instanceof Error ? error : new Error(String(error)));
        if (child.pid === undefined) {
          releaseJob ??= owner.release().then(() => {}).finally(cleanup);
          void releaseJob.catch(() => {});
        }
      });
    }
    return {
      child,
      spawnFailureConfirmsRelease: false,
      onUnconfirmedTermination(listener) { notify = listener; },
      terminate(settled) {
        stopping = true;
        clearTimeout(pollTimer);
        releaseJob ??= owner.release().then(message => {
          if (child.pid !== undefined && !rootExited) {
            if (typeof message.exitCode !== 'number') throw new Error('Native resident root exit unconfirmed');
            rootExited = true;
            child.emit('exit', message.exitCode, null);
            if (closedOutputs === 2) child.emit('close', message.exitCode, null);
          }
        }).finally(cleanup);
        void releaseJob.then(() => settled(true), () => settled(false));
      },
    };
  };
}
