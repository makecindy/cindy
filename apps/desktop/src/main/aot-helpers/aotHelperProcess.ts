import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { decodeAotMessage, encodeAotMessage } from './jsonlProtocol.js';

export interface AotHelperChild {
  readonly pid?: number;
  postMessage(message: unknown): void;
  on(event: string, listener: (...args: any[]) => void): unknown;
  once(event: string, listener: (...args: any[]) => void): unknown;
  removeListener(event: string, listener: (...args: any[]) => void): unknown;
  kill(): boolean;
  readonly stderr?: NodeJS.ReadableStream | null;
  closed?: Promise<void>;
}

export interface CreateAotHelperProcessOptions {
  captureStderr?: boolean;
  fallback?: () => AotHelperChild;
}

export interface SpawnAotHelperProcessOptions extends CreateAotHelperProcessOptions {
  binary: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

class AotHelperProcess extends EventEmitter implements AotHelperChild {
  private readonly closeHandle = Promise.withResolvers<void>();
  readonly closed = this.closeHandle.promise;
  private readonly fallbackFactory: (() => AotHelperChild) | undefined;
  private readonly stderrSink: PassThrough | null;
  private process: ChildProcess | undefined;
  private fallbackChild: AotHelperChild | undefined;
  private buffer = '';
  private pending: unknown[] = [];
  private receivedMessage = false;
  private fallbackAttempted = false;
  private killRequested = false;
  private closedResolved = false;

  constructor(child: ChildProcess, options: CreateAotHelperProcessOptions = {}) {
    super();
    this.fallbackFactory = options.fallback;
    this.stderrSink = options.captureStderr ? new PassThrough() : null;
    this.attachProcess(child);
  }

  get pid() {
    return this.process?.pid ?? this.fallbackChild?.pid;
  }

  get stderr() {
    return this.stderrSink;
  }

  postMessage(data: unknown) {
    if (this.fallbackChild) {
      this.fallbackChild.postMessage(data);
      return;
    }
    const stdin = this.process?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) throw new Error('AOT helper process is unavailable');
    if (!this.receivedMessage) this.pending.push(data);
    stdin.write(`${encodeAotMessage(data)}\n`);
  }

  kill() {
    this.killRequested = true;
    if (this.fallbackChild) {
      try {
        return Boolean(this.fallbackChild.kill());
      } catch {
        return false;
      }
    }
    if (!this.process) return false;
    try {
      return Boolean(this.process.kill());
    } catch {
      return false;
    }
  }

  private attachProcess(child: ChildProcess) {
    this.process = child;
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (this.process !== child) return;
      this.buffer += chunk;
      this.drainBuffer();
    });
    child.stdout?.on('end', () => {
      if (this.process !== child) return;
      const pending = this.buffer.trim();
      this.buffer = '';
      if (pending) this.emitLine(pending);
    });
    if (this.stderrSink && child.stderr) child.stderr.pipe(this.stderrSink, { end: false });
    child.stdin?.on('error', (error: Error) => {
      if (this.process !== child) return;
      this.onFailure(error);
    });
    child.once('error', (error: Error) => {
      if (this.process !== child) return;
      this.onFailure(error);
    });
    child.once('exit', (code, signal) => {
      if (this.process !== child) return;
      this.onExit(code, signal);
    });
    child.once('close', () => {
      if (this.process !== child) return;
      this.finishClosed();
    });
  }

  private markMessageReceived() {
    this.receivedMessage = true;
    this.pending = [];
  }

  private drainBuffer() {
    for (let newline = this.buffer.indexOf('\n'); newline >= 0; newline = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newline + 1);
      this.emitLine(line);
    }
  }

  private emitLine(line: string) {
    if (!line.trim()) return;
    let value: unknown;
    try {
      value = decodeAotMessage(line);
    } catch {
      return;
    }
    this.markMessageReceived();
    this.emit('message', value);
  }

  private onFailure(error: Error) {
    if (!this.receivedMessage && !this.killRequested && this.switchToFallback()) return;
    this.emitFailure(error);
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null) {
    if (!this.receivedMessage && !this.killRequested && this.switchToFallback()) return;
    this.emit('exit', code, signal);
  }

  private emitFailure(error: Error) {
    if (this.listenerCount('error') > 0) this.emit('error', error);
    this.finishClosed();
  }

  private switchToFallback(): boolean {
    if (this.fallbackAttempted || !this.fallbackFactory) return false;
    this.fallbackAttempted = true;
    const previous = this.process;
    this.process = undefined;
    if (previous) {
      previous.removeAllListeners();
      previous.stdout?.removeAllListeners();
      previous.stdin?.removeAllListeners();
      previous.stderr?.removeAllListeners();
      previous.on('error', () => {});
      previous.stdout?.resume();
      previous.stderr?.resume();
      try {
        previous.kill();
      } catch {}
    }
    this.buffer = '';
    let fallback: AotHelperChild;
    try {
      fallback = this.fallbackFactory();
    } catch (error) {
      this.emitFailure(error instanceof Error ? error : new Error(String(error)));
      return true;
    }
    this.fallbackChild = fallback;
    if (this.stderrSink && fallback.stderr) {
      fallback.stderr.on('data', (chunk: Buffer | string) => this.stderrSink?.write(chunk));
    }
    fallback.on('message', (value: unknown) => {
      if (this.fallbackChild !== fallback) return;
      this.markMessageReceived();
      this.emit('message', value);
    });
    fallback.on('error', (...args: unknown[]) => {
      if (this.fallbackChild !== fallback) return;
      const [first] = args;
      this.emitFailure(first instanceof Error ? first : new Error(typeof first === 'string' ? first : 'AOT helper fallback failed'));
    });
    fallback.on('exit', (...args: unknown[]) => {
      if (this.fallbackChild !== fallback) return;
      this.emit('exit', ...args);
      this.finishClosed();
    });
    const replay = this.pending;
    this.pending = [];
    try {
      for (const message of replay) fallback.postMessage(message);
    } catch (error) {
      this.emitFailure(error instanceof Error ? error : new Error(String(error)));
    }
    return true;
  }

  private finishClosed() {
    if (this.closedResolved) return;
    this.closedResolved = true;
    this.closeHandle.resolve();
  }
}

export function createAotHelperProcess(
  child: ChildProcess,
  options: CreateAotHelperProcessOptions = {},
): AotHelperChild {
  return new AotHelperProcess(child, options);
}

export function spawnAotHelperProcess(options: SpawnAotHelperProcessOptions): AotHelperChild {
  const args = options.args ?? ['--stdio'];
  let child: ChildProcess;
  try {
    child = spawn(options.binary, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', options.captureStderr ? 'pipe' : 'ignore'],
      windowsHide: true,
    });
  } catch (error) {
    if (options.fallback) return options.fallback();
    throw error;
  }
  if (!child.pid) {
    child.once('error', () => {});
    child.stdin?.on('error', () => {});
    child.stdout?.resume();
    child.stderr?.resume();
    if (options.fallback) return options.fallback();
    throw new Error('AOT helper process could not be spawned');
  }
  return new AotHelperProcess(child, {
    fallback: options.fallback,
    captureStderr: options.captureStderr,
  });
}
