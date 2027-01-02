import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';

import type { LiziMcpLogger } from '../../types.js';

export type JsonRpcId = number | string;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export type JsonRpcRequestHandler = (params: unknown) => Promise<unknown> | unknown;
export type JsonRpcNotificationHandler = (params: unknown) => Promise<void> | void;

interface PendingRequest {
  method: string;
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const MAX_REMEMBERED_DROPS = 100;
const STDOUT_END_EXIT_GRACE_MS = 20;
const DEFAULT_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const MAX_HEADER_BYTES = 16 * 1024;
const STDERR_TAIL_CHARS = 2_000;
const HEADER_SEPARATOR = Buffer.from('\r\n\r\n', 'ascii');
const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;

function classifyStderrLine(line: string): 'debug' | 'warn' | 'error' {
  const plain = line.replace(ANSI_ESCAPE_RE, '').trim();
  if (!plain) return 'debug';
  if (/\b(warn|warning)\b/i.test(plain)) return 'warn';
  if (/\b(error|fatal|panic|exception|unhandled|aborted)\b/i.test(plain) || /^error:/i.test(plain)) {
    return 'error';
  }
  return 'debug';
}

function encodeMessage(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii');
  return Buffer.concat([header, body]);
}

function parseContentLength(header: string): number {
  let length = -1;
  for (const line of header.split('\r\n')) {
    if (!/^Content-Length:/i.test(line)) continue;
    const value = line.slice('Content-Length:'.length).trim();
    if (length !== -1 || !/^\d+$/.test(value)) return -1;
    length = Number(value);
  }
  return length;
}

export class LspJsonRpcClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private partialHeader: Buffer | null = null;
  private headerBytes = 0;
  private contentLength: number | null = null;
  private partialBody: Buffer | null = null;
  private bodyBytes = 0;
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private readonly dropped = new Set<JsonRpcId>();
  private readonly requestHandlers = new Map<string, JsonRpcRequestHandler>();
  private readonly notificationHandlers = new Map<string, JsonRpcNotificationHandler>();
  private closed = false;
  private stdoutEnded = false;
  private stdoutEndTimer: NodeJS.Timeout | null = null;
  private failure: string | null = null;
  private stderrTail = '';
  private closeHandler: (() => void) | null = null;

  constructor(
    private readonly opts: {
      command: string;
      args: string[];
      spawnOptions: SpawnOptionsWithoutStdio;
      logger: LiziMcpLogger;
      requestTimeoutMs?: number;
      maxMessageBytes?: number;
    },
  ) {}

  spawnProcess(): void {
    if (this.child) throw new Error('LSP JSON-RPC client already spawned');
    if (this.closed) throw new Error('LSP JSON-RPC client cannot spawn after close');

    this.opts.logger.info('lsp spawn', {
      command: this.opts.command,
      args: this.opts.args,
      cwd: this.opts.spawnOptions.cwd,
    });

    const child = spawn(this.opts.command, this.opts.args, {
      ...this.opts.spawnOptions,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: false,
    });
    this.child = child;

    child.on('error', (err) => {
      this.opts.logger.error('lsp child error', { message: err.message });
      this.failTransport(err);
    });
    child.on('exit', (code, signal) => {
      this.clearStdoutEndTimer();
      this.opts.logger.info('lsp child exited', { code, signal, closed: this.closed });
      if (!this.closed) {
        this.failTransport(new Error(`language server exited unexpectedly (${signal ?? code ?? 'unknown'})`));
      }
    });

    child.stdin.on('error', (err) => {
      if (this.closed) {
        this.opts.logger.debug('lsp stdin error', { message: err.message });
        return;
      }
      this.opts.logger.warn('lsp stdin error', { message: err.message });
      this.failTransport(err);
    });
    child.stdout.on('data', (chunk: Buffer) => this.handleStdout(chunk));
    child.stdout.on('error', (err) => {
      this.opts.logger.error('lsp stdout error', { message: err.message });
      if (!this.closed) {
        this.failTransport(err);
      }
    });
    child.stdout.on('end', () => {
      this.stdoutEnded = true;
      if (this.closed) return;
      if (child.exitCode !== null || child.signalCode !== null) {
        this.failTransport(
          new Error(`language server exited unexpectedly (${child.signalCode ?? child.exitCode})`),
        );
        return;
      }
      if (this.stdoutEndTimer) return;
      this.stdoutEndTimer = setTimeout(() => {
        this.stdoutEndTimer = null;
        if (this.closed) return;
        const message = child.exitCode !== null || child.signalCode !== null
          ? `language server exited unexpectedly (${child.signalCode ?? child.exitCode})`
          : 'language server stdout closed unexpectedly';
        this.failTransport(new Error(message));
      }, STDOUT_END_EXIT_GRACE_MS);
      this.stdoutEndTimer.unref?.();
    });

    child.stderr.setEncoding('utf8');
    let stderrBuffer = '';
    child.stderr.on('data', (chunk: string) => {
      stderrBuffer += chunk;
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
      const idx = stderrBuffer.lastIndexOf('\n');
      if (idx === -1) return;
      const lines = stderrBuffer.slice(0, idx).split('\n');
      stderrBuffer = stderrBuffer.slice(idx + 1);
      for (const raw of lines) {
        const line = raw.replace(/\r$/, '').trim();
        if (!line) continue;
        this.opts.logger[classifyStderrLine(line)]('lsp stderr', { line: line.slice(0, 2_000) });
      }
    });
  }

  isUsable(): boolean {
    return !this.closed && !this.stdoutEnded && Boolean(this.child?.stdin.writable);
  }

  describeFailure(fallback: string): string {
    const stderr = this.stderrTail.replace(ANSI_ESCAPE_RE, '').trim();
    return [this.failure ?? fallback, stderr && `stderr:\n${stderr}`]
      .filter(Boolean)
      .join('\n');
  }

  request<R = unknown>(method: string, params?: unknown, timeoutMsOverride?: number, drop?: AbortSignal): Promise<R> {
    if (this.closed) {
      return Promise.reject(new Error(`LSP request ${method} after close`));
    }
    if (this.stdoutEnded) {
      return Promise.reject(new Error(`LSP request ${method}: language server stdout closed unexpectedly`));
    }
    if (!this.child?.stdin.writable) {
      return Promise.reject(new Error(`LSP request ${method}: stdin unavailable`));
    }

    const id = this.nextId++;
    const timeoutMs = timeoutMsOverride ?? this.opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const payload = encodeMessage({ jsonrpc: '2.0', id, method, params });

    return new Promise<R>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP request ${method} timeout after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      drop?.addEventListener('abort', () => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        this.dropped.add(id);
        if (this.dropped.size > MAX_REMEMBERED_DROPS) this.dropped.delete(this.dropped.values().next().value!);
        reject(new Error(`LSP request ${method} dropped`));
      }, { once: true });

      this.child!.stdin.write(payload, (err) => {
        if (!err) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
        if (!this.closed) {
          this.failTransport(err);
        }
      });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed || this.stdoutEnded || !this.child?.stdin.writable) return;
    this.child.stdin.write(encodeMessage({ jsonrpc: '2.0', method, params }), (err) => {
      if (!err) return;
      this.opts.logger.warn('LSP notification write failed', { method, message: err.message });
      if (!this.closed) {
        this.failTransport(err);
      }
    });
  }

  onRequest(method: string, handler: JsonRpcRequestHandler): void {
    this.requestHandlers.set(method, handler);
  }

  onNotification(method: string, handler: JsonRpcNotificationHandler): void {
    this.notificationHandlers.set(method, handler);
  }

  onClose(handler: () => void): void {
    this.closeHandler = handler;
  }

  async close(reason = 'LspJsonRpcClient.close()'): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closeHandler?.();
    this.clearStdoutEndTimer();
    this.partialHeader = null;
    this.partialBody = null;

    const err = new Error(`LSP client closed: ${reason}`);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();

    const child = this.child;
    this.child = null;
    if (!child) return;

    try {
      child.stdin.end();
    } catch (e) {
      this.opts.logger.debug('lsp stdin.end failed', { message: e instanceof Error ? e.message : String(e) });
    }

    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch (e) {
        this.opts.logger.debug('lsp SIGTERM failed', { message: e instanceof Error ? e.message : String(e) });
      }
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill();
          } catch {
          }
        }
        resolve();
      }, 1_000);
      timer.unref?.();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private readHeader(chunk: Buffer, offset: number): { header: string; next: number } | null {
    if (!this.partialHeader) {
      const limit = offset + MAX_HEADER_BYTES;
      const input = chunk.length > limit ? chunk.subarray(0, limit) : chunk;
      const end = input.indexOf(HEADER_SEPARATOR, offset);
      if (end >= 0) {
        return { header: chunk.toString('latin1', offset, end), next: end + HEADER_SEPARATOR.length };
      }
      if (chunk.length >= limit) {
        this.failTransport(new Error('LSP frame header exceeds max size'));
        return null;
      }
      this.partialHeader = Buffer.allocUnsafe(MAX_HEADER_BYTES);
      this.headerBytes = chunk.copy(this.partialHeader, 0, offset);
      return null;
    }

    while (offset < chunk.length) {
      const byte = chunk[offset++];
      this.partialHeader[this.headerBytes++] = byte;
      const end = this.headerBytes - HEADER_SEPARATOR.length;
      if (end >= 0 && this.partialHeader.readUInt32BE(end) === HEADER_SEPARATOR.readUInt32BE(0)) {
        const header = this.partialHeader.toString('latin1', 0, end);
        this.partialHeader = null;
        this.headerBytes = 0;
        return { header, next: offset };
      }
      if (this.headerBytes === MAX_HEADER_BYTES) {
        this.failTransport(new Error('LSP frame header exceeds max size'));
        return null;
      }
    }
    return null;
  }

  private handleStdout(chunk: Buffer): void {
    let offset = 0;
    while (!this.closed && offset < chunk.length) {
      if (this.contentLength === null) {
        const parsed = this.readHeader(chunk, offset);
        if (!parsed) return;
        const length = parseContentLength(parsed.header);
        const maxBytes = this.opts.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
        if (!Number.isSafeInteger(length) || length < 0) {
          this.failTransport(new Error('LSP frame missing or invalid Content-Length header'));
          return;
        }
        if (length > maxBytes) {
          this.failTransport(new Error(`LSP frame exceeds max size (${length} > ${maxBytes})`));
          return;
        }
        this.contentLength = length;
        offset = parsed.next;
      }

      if (!this.partialBody && chunk.length - offset >= this.contentLength) {
        const end = offset + this.contentLength;
        this.contentLength = null;
        this.handleMessage(chunk.toString('utf8', offset, end));
        offset = end;
        continue;
      }
      if (offset === chunk.length) return;
      this.partialBody ??= Buffer.allocUnsafe(this.contentLength);
      const copied = chunk.copy(this.partialBody, this.bodyBytes, offset);
      offset += copied;
      this.bodyBytes += copied;
      if (this.bodyBytes < this.contentLength) return;

      const body = this.partialBody;
      this.partialBody = null;
      this.bodyBytes = 0;
      this.contentLength = null;
      this.handleMessage(body.toString('utf8'));
    }
  }

  private handleMessage(body: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(body);
    } catch (err) {
      this.opts.logger.warn('invalid LSP JSON message', {
        message: err instanceof Error ? err.message : String(err),
        preview: body.slice(0, 200),
      });
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    const record = msg as Record<string, unknown>;
    if ('id' in record && ('result' in record || 'error' in record)) {
      this.handleResponse(record);
      return;
    }
    if ('id' in record && typeof record.method === 'string') {
      void this.handleServerRequest(record as { id: JsonRpcId; method: string; params?: unknown });
      return;
    }
    if (typeof record.method === 'string') {
      void this.handleNotification(record.method, record.params);
    }
  }

  private handleResponse(msg: Record<string, unknown>): void {
    const id = msg.id as JsonRpcId;
    const pending = this.pending.get(id);
    if (!pending) {
      if (this.dropped.delete(id)) return;
      this.opts.logger.warn('LSP response for unknown id', { id });
      return;
    }
    this.pending.delete(id);
    clearTimeout(pending.timer);

    const error = msg.error as JsonRpcErrorObject | undefined;
    if (error) {
      const err = new Error(`LSP ${pending.method} error ${error.code}: ${error.message}`);
      Object.assign(err, { code: error.code, data: error.data });
      pending.reject(err);
      return;
    }
    pending.resolve(msg.result);
  }

  private async handleServerRequest(msg: { id: JsonRpcId; method: string; params?: unknown }): Promise<void> {
    const handler = this.requestHandlers.get(msg.method);
    try {
      const result = handler ? await handler(msg.params) : null;
      this.writeRaw({ jsonrpc: '2.0', id: msg.id, result });
    } catch (err) {
      this.writeRaw({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }

  private async handleNotification(method: string, params: unknown): Promise<void> {
    const handler = this.notificationHandlers.get(method);
    if (!handler) {
      this.opts.logger.debug('unhandled LSP notification', { method });
      return;
    }
    try {
      await handler(params);
    } catch (err) {
      this.opts.logger.warn('LSP notification handler failed', {
        method,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private writeRaw(payload: unknown): void {
    if (this.closed || this.stdoutEnded || !this.child?.stdin.writable) return;
    this.child.stdin.write(encodeMessage(payload), (err) => {
      if (!err) return;
      this.opts.logger.warn('LSP response write failed', { message: err.message });
      if (!this.closed) {
        this.failTransport(err);
      }
    });
  }

  private clearStdoutEndTimer(): void {
    if (!this.stdoutEndTimer) return;
    clearTimeout(this.stdoutEndTimer);
    this.stdoutEndTimer = null;
  }

  private failTransport(err: Error): void {
    this.clearStdoutEndTimer();
    if (this.closed) return;
    this.failure ??= err.message;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
    void this.close(`transport failure: ${err.message}`);
  }
}
