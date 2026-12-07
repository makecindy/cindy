import { Duplex } from 'node:stream';

import { NDJSONDecoder, encodeMessage } from './codec.js';
import {
  PROTOCOL_VERSION,
  isRpcNotification,
  isRpcResponse,
  type HelloParams,
  type HelloResult,
  type MethodName,
  type NotificationName,
  type RpcError,
  type RpcId,
  type RpcMessage,
  type RpcNotification,
} from './protocol.js';

export interface RpcClientOptions {
  clientId?: string;
  requestTimeoutMs?: number;
}

export class RpcClient {
  private nextId: RpcId = 1;
  private readonly pending = new Map<
    RpcId,
    { resolve: (value: unknown) => void; reject: (err: Error) => void; timer?: NodeJS.Timeout }
  >();
  private readonly notificationHandlers = new Map<
    NotificationName | string,
    (method: string, params: unknown) => void
  >();
  private readonly closeHandlers: Array<() => void> = [];
  private readonly decoder = new NDJSONDecoder({
    onCorruptLine: (line, err) =>
      this.options.logger?.warn?.('corrupt ndjson line from daemon', {
        error: err.message,
        line: line.slice(0, 200),
      }),
  });
  private readonly options: RpcClientOptions & { logger?: Pick<Console, 'warn' | 'debug'> };
  private helloDone = false;

  constructor(
    private readonly stream: Duplex,
    opts: RpcClientOptions & { logger?: Pick<Console, 'warn' | 'debug'> } = {},
  ) {
    this.options = opts;
    stream.on('data', (chunk: Buffer) => {
      for (const msg of this.decoder.push(chunk)) {
        this.handleMessage(msg);
      }
    });
    stream.on('close', () => {
      this.rejectAllPending(new Error('pi-manager stream closed'));
    });
    stream.on('end', () => {
      this.rejectAllPending(new Error('pi-manager stream ended (remote closed)'));
      this.stream.destroy();
    });
    stream.on('error', (err) => {
      this.options.logger?.warn?.('pi-manager stream error', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  async hello(opts: { timeoutMs?: number } = {}): Promise<HelloResult> {
    const params: HelloParams = {
      protocolVersion: PROTOCOL_VERSION,
      ...(this.options.clientId ? { clientId: this.options.clientId } : {}),
    };
    const result = await this.request<HelloResult>('protocol/hello' as MethodName, params, opts);
    this.helloDone = true;
    return result;
  }

  request<R = unknown>(
    method: MethodName,
    params: unknown,
    opts: { timeoutMs?: number } = {},
  ): Promise<R> {
    if (this.stream.destroyed) {
      const err = new Error('pi-manager client stream is destroyed') as Error & { code?: string };
      err.code = 'STREAM_DESTROYED';
      return Promise.reject(err);
    }
    if (!this.helloDone && method !== 'protocol/hello') {
      return Promise.reject(new Error('must call hello() before other requests'));
    }
    const id = this.nextId;
    this.nextId = this.nextId >= Number.MAX_SAFE_INTEGER ? 1 : this.nextId + 1;
    return new Promise<R>((resolve, reject) => {
      const timeoutMs = opts.timeoutMs ?? this.options.requestTimeoutMs ?? 30_000;
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this.pending.delete(id);
            const err = new Error(`request ${method} timed out after ${timeoutMs}ms`) as Error & { code?: string };
            err.code = 'TIMEOUT';
            reject(err);
          }, timeoutMs)
        : undefined;
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      const request: RpcMessage = { type: 'request', id, method, params };
      try {
        this.stream.write(encodeMessage(request));
      } catch (err) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(new Error(`request ${method} serialization failed: ${(err as Error).message}`));
      }
    });
  }

  notify(method: NotificationName | MethodName, params: unknown): void {
    if (this.stream.destroyed) return;
    const notification: RpcNotification = { type: 'notification', method, params };
    this.stream.write(encodeMessage(notification));
  }

  subscribe(handler: (method: string, params: unknown) => void): () => void {
    const key = Symbol('handler');
    this.notificationHandlers.set(key as unknown as string, handler);
    return () => this.notificationHandlers.delete(key as unknown as string);
  }

  subscribeClose(handler: () => void): () => void {
    this.closeHandlers.push(handler);
    return () => {
      const idx = this.closeHandlers.indexOf(handler);
      if (idx >= 0) this.closeHandlers.splice(idx, 1);
    };
  }

  dispose(): void {
    this.stream.destroy();
  }

  private rejectAllPending(error: Error): void {
    const err = error as Error & { code?: string };
    err.code = err.code ?? 'STREAM_CLOSED';
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
    for (const handler of [...this.closeHandlers]) {
      try { handler(); } catch { }
    }
  }

  private handleMessage(msg: RpcMessage): void {
    if (isRpcResponse(msg)) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new RpcClientError(msg.error));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    if (isRpcNotification(msg)) {
      for (const handler of this.notificationHandlers.values()) {
        try { handler(msg.method, msg.params); } catch (err) {
          this.options.logger?.warn?.('notification handler threw', {
            method: msg.method,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return;
    }
    this.options.logger?.warn?.('unexpected server request', { method: (msg as { method?: string }).method });
  }
}

export class RpcClientError extends Error {
  readonly code: string;
  readonly data?: unknown;

  constructor(error: RpcError) {
    super(`${error.code}: ${error.message}`);
    this.code = error.code;
    this.data = error.data;
  }
}
