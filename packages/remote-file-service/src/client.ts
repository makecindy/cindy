import { NdjsonLineDecoder, encodeNdjsonFrame } from './codec.js';
import {
  FILE_SERVICE_SCHEMA_VERSION,
  SLACK_UPLOAD_TIMEOUT_MS,
  isFsRpcEvent,
  isFsRpcResponse,
  type FsRpcEvent,
  type FsRpcMethods,
} from './protocol.js';

export interface FileServiceStream {
  write(data: string | Buffer): void;
  onStdout(cb: (chunk: string) => void): () => void;
  onStdoutBytes?(cb: (chunk: Buffer) => void): () => void;
  onStderr(cb: (chunk: string) => void): () => void;
  onClose(cb: (info: { code: number | null; signal: string | null }) => void): () => void;
  onError(cb: (err: Error) => void): () => void;
  kill(signal?: string): void;
}

export interface FileServiceClientLogger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export interface FileServiceClientOptions {
  stream: FileServiceStream;
  logger?: FileServiceClientLogger;
  requestTimeoutMs?: number;
}

export class FileServiceRpcError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'FileServiceRpcError';
    this.code = code;
  }
}

interface Pending {
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

export class FileServiceClient {
  private readonly stream: FileServiceStream;
  private readonly log?: FileServiceClientLogger;
  private readonly requestTimeoutMs: number;
  private readonly pending = new Map<number, Pending>();
  private readonly eventListeners = new Set<(evt: FsRpcEvent) => void>();
  private readonly disposers: Array<() => void> = [];
  private nextId = 1;
  private dead: Error | null = null;

  constructor(opts: FileServiceClientOptions) {
    this.stream = opts.stream;
    this.log = opts.logger;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 15_000;

    const decoder = new NdjsonLineDecoder({
      onCorruptLine: (line, err) =>
        this.log?.warn('file-service corrupt frame', err.message, line.slice(0, 120)),
    });

    const consumeChunk = (chunk: string | Buffer): void => {
      for (const frame of decoder.push(chunk)) this.consume(frame);
    };
    this.disposers.push(
      this.stream.onStdoutBytes
        ? this.stream.onStdoutBytes(consumeChunk)
        : this.stream.onStdout(consumeChunk),
      this.stream.onStderr((chunk) => {
        const text = chunk.trim();
        if (text) this.log?.debug('file-service stderr', text.slice(0, 500));
      }),
      this.stream.onClose(({ code, signal }) => {
        this.markDead(new FileServiceRpcError('CHANNEL_CLOSED', `file-service exited (code=${code} signal=${signal})`));
      }),
      this.stream.onError((err) => {
        this.markDead(new FileServiceRpcError('CHANNEL_ERROR', String(err.message ?? err)));
      }),
    );
  }

  get isDead(): boolean {
    return this.dead !== null;
  }

  async connect(): Promise<FsRpcMethods['handshake']['result']> {
    const info = await this.request('handshake', {
      clientSchemaVersion: FILE_SERVICE_SCHEMA_VERSION,
    });
    if (info.schemaVersion !== FILE_SERVICE_SCHEMA_VERSION) {
      throw new FileServiceRpcError(
        'SCHEMA_MISMATCH',
        `daemon schema=${info.schemaVersion} client schema=${FILE_SERVICE_SCHEMA_VERSION}`,
      );
    }
    return info;
  }

  request<M extends keyof FsRpcMethods>(
    method: M,
    params: FsRpcMethods[M]['params'],
  ): Promise<FsRpcMethods[M]['result']> {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.nextId++;
    const timeoutMs = method === 'postSlackFile' ? Math.max(this.requestTimeoutMs, SLACK_UPLOAD_TIMEOUT_MS + 5_000) : this.requestTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new FileServiceRpcError('TIMEOUT', `${String(method)} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      try {
        this.stream.write(encodeNdjsonFrame({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  onEvent(cb: (evt: FsRpcEvent) => void): () => void {
    this.eventListeners.add(cb);
    return () => this.eventListeners.delete(cb);
  }

  dispose(): void {
    this.markDead(new FileServiceRpcError('DISPOSED', 'client disposed'));
    try {
      this.stream.kill();
    } catch {
    }
  }

  private consume(frame: unknown): void {
    if (isFsRpcResponse(frame)) {
      const entry = this.pending.get(frame.id);
      if (!entry) return;
      this.pending.delete(frame.id);
      clearTimeout(entry.timer);
      if (frame.ok) entry.resolve(frame.result);
      else entry.reject(new FileServiceRpcError(frame.error.code, frame.error.message));
      return;
    }
    if (isFsRpcEvent(frame)) {
      for (const cb of this.eventListeners) cb(frame);
      return;
    }
    this.log?.warn('file-service unexpected frame', JSON.stringify(frame).slice(0, 120));
  }

  private markDead(err: Error): void {
    if (this.dead) return;
    this.dead = err;
    for (const d of this.disposers.splice(0)) d();
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
    this.eventListeners.clear();
  }
}
