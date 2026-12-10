import * as net from 'node:net';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { NDJSONDecoder, encodeMessage } from './codec.js';
import {
  METHODS,
  PROTOCOL_VERSION,
  isRpcNotification,
  isRpcRequest,
  isRpcResponse,
  makeRpcError,
  type HelloParams,
  type HelloResult,
  type RpcError,
  type RpcErrorCode,
  type RpcId,
  type RpcMessage,
  type RpcNotification,
  type RpcRequest,
  type RpcResponse,
} from './protocol.js';

export interface ManagerServerOptions {
  socketPath: string;
  managerVersion?: string;
  logger?: ManagerLogger;
}

export interface ManagerLogger {
  debug(msg: string, ctx?: Record<string, unknown>): void;
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
}

const defaultLogger: ManagerLogger = {
  debug: () => undefined,
  info: (msg, ctx) => console.error('[pi-mgr][info]', msg, ctx ?? ''),
  warn: (msg, ctx) => console.error('[pi-mgr][warn]', msg, ctx ?? ''),
  error: (msg, ctx) => console.error('[pi-mgr][error]', msg, ctx ?? ''),
};

export interface ClientCtx {
  socket: net.Socket;
  decoder: NDJSONDecoder;
  initialized: boolean;
  clientId?: string;
  inflight: number;
}

export type MethodHandler = (params: unknown, ctx: ClientCtx) => Promise<unknown> | unknown;

interface PendingServerRequest {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
  ctx: ClientCtx;
}

const CREDENTIAL_SCRUB_RE =
  /(?<![A-Za-z0-9])(sk-(?:ant|or|proj|admin|svcacct)-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|LTAI[A-Za-z0-9]{16,}|A(?:KIA|SIA)[A-Z0-9]{16}|Bearer\s+[A-Za-z0-9._~+/=-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|-----BEGIN OPENSSH PRIVATE KEY-----|[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})/g;

const SENSITIVE_KEY_RE =
  /(^|[\s,{[])("?)([A-Za-z0-9_-]*)(token|secret|api[_-]?key|authorization|password|credential|CINDY_PI_MCP_BRIDGE|CINDY_PI_REMOTE_MCP_SECRET)([A-Za-z0-9_-]*)(\s*["]?\s*[:=]\s*)([^,\s}\]]+)/gi;

function redactSensitiveText(text: string): string {
  let out = text.replace(CREDENTIAL_SCRUB_RE, '[REDACTED]');
  out = out.replace(SENSITIVE_KEY_RE, (_m, pre: string, quote: string, _k1: string, _k2: string, _k3: string, sep: string) =>
    `${pre}${quote}[REDACTED]${sep}[REDACTED]`);
  return out;
}

function isWindowsNamedPipe(socketPath: string): boolean {
  return /^\\\\[.?]\\pipe\\/.test(socketPath);
}

const MAX_CLIENTS = 16;
const MAX_INFLIGHT_PER_CLIENT = 32;

const VALID_ERROR_CODES: ReadonlySet<string> = new Set<RpcErrorCode>([
  'INVALID_PROTOCOL_VERSION',
  'UNKNOWN_METHOD',
  'INVALID_PARAMS',
  'NOT_INITIALIZED',
  'SESSION_NOT_FOUND',
  'SESSION_ALREADY_EXISTS',
  'SESSION_KILL_SURVIVED',
  'SESSION_LIMIT_EXCEEDED',
  'SERVER_BUSY',
  'INTERNAL',
]);

function isValidErrorCode(code: string): code is RpcErrorCode {
  return VALID_ERROR_CODES.has(code);
}

export function makeServerError(code: RpcErrorCode, message: string, data?: unknown): Error & {
  code: RpcErrorCode;
  data?: unknown;
} {
  const err = new Error(message) as Error & { code: RpcErrorCode; data?: unknown };
  err.code = code;
  if (data !== undefined) err.data = data;
  return err;
}

export class ManagerServer {
  private readonly server: net.Server;
  private readonly logger: ManagerLogger;
  private readonly socketPath: string;
  private readonly managerVersion?: string;
  private readonly handlers = new Map<string, MethodHandler>();
  private readonly clients = new Set<ClientCtx>();
  private readonly pendingServerRequests = new Map<RpcId, PendingServerRequest>();
  private readonly clientCloseListeners: Array<(ctx: ClientCtx) => void> = [];
  private nextServerRequestId: RpcId = -1;
  private started = false;

  constructor(opts: ManagerServerOptions) {
    this.socketPath = opts.socketPath;
    this.managerVersion = opts.managerVersion;
    this.logger = opts.logger ?? defaultLogger;
    this.server = net.createServer((socket) => this.onConnection(socket));
    this.registerBuiltinHandlers();
  }

  setHandler(method: string, handler: MethodHandler): void {
    this.handlers.set(method, handler);
  }

  async sendRequest<R = unknown>(
    ctx: ClientCtx,
    method: string,
    params: unknown,
    opts: { timeoutMs?: number } = {},
  ): Promise<R> {
    const id = this.nextServerRequestId--;
    return await new Promise<R>((resolve, reject) => {
      const entry: PendingServerRequest = {
        resolve: resolve as (v: unknown) => void,
        reject,
        ctx,
      };
      const timeoutMs = opts.timeoutMs ?? 120_000;
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (this.pendingServerRequests.delete(id)) {
            reject(new Error(`server request ${method} timed out after ${timeoutMs}ms`));
          }
        }, timeoutMs);
      }
      this.pendingServerRequests.set(id, entry);
      const request: RpcRequest = { type: 'request', id, method, params };
      if (ctx.socket.destroyed) {
        this.pendingServerRequests.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(new Error('client socket destroyed before request could be sent'));
        return;
      }
      try {
        ctx.socket.write(encodeMessage(request));
      } catch (err) {
        this.pendingServerRequests.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(new Error(`request ${method} serialization failed: ${(err as Error).message}`));
      }
    });
  }

  onClientClose(listener: (ctx: ClientCtx) => void): void {
    this.clientCloseListeners.push(listener);
  }

  notifyAll(notification: RpcNotification): void {
    let frame: string;
    try {
      frame = encodeMessage(notification);
    } catch (err) {
      this.logger.error('notifyAll encode failed', { error: (err as Error).message });
      return;
    }
    for (const ctx of this.clients) {
      if (!ctx.socket.destroyed) {
        ctx.socket.write(frame);
      }
    }
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (!isWindowsNamedPipe(this.socketPath)) {
      await fs.mkdir(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        this.server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = (): void => {
        this.server.removeListener('error', onError);
        resolve();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(this.socketPath);
    });
    if (!isWindowsNamedPipe(this.socketPath)) {
      try {
        await fs.chmod(this.socketPath, 0o600);
      } catch {
      }
    }
    this.started = true;
    this.logger.info('pi-manager listening', { socketPath: this.socketPath });
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    for (const ctx of this.clients) {
      try {
        ctx.socket.destroy();
      } catch {
      }
    }
    this.clients.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    if (!isWindowsNamedPipe(this.socketPath)) {
      await fs.rm(this.socketPath, { force: true });
    }
    this.started = false;
    this.logger.info('pi-manager stopped');
  }

  private registerBuiltinHandlers(): void {
    this.handlers.set(METHODS.PROTOCOL_HELLO, async (params, ctx) => {
      if (ctx.initialized) {
        throw makeServerError('INVALID_PARAMS', 'protocol/hello already completed on this connection');
      }
      const p = (params ?? {}) as Partial<HelloParams>;
      if (typeof p.protocolVersion !== 'number') {
        throw makeServerError('INVALID_PARAMS', 'protocolVersion is required (number)');
      }
      if (p.protocolVersion !== PROTOCOL_VERSION) {
        throw makeServerError(
          'INVALID_PROTOCOL_VERSION',
          `client version ${p.protocolVersion} != server version ${PROTOCOL_VERSION}`,
        );
      }
      ctx.initialized = true;
      ctx.clientId = p.clientId;
      const result: HelloResult = {
        protocolVersion: PROTOCOL_VERSION,
        ...(this.managerVersion ? { managerVersion: this.managerVersion } : {}),
      };
      return result;
    });
  }

  private onConnection(socket: net.Socket): void {
    if (this.clients.size >= MAX_CLIENTS) {
      this.logger.warn('connection limit reached — rejecting', { maxClients: MAX_CLIENTS });
      socket.destroy();
      return;
    }
    const ctx: ClientCtx = {
      socket,
      decoder: new NDJSONDecoder({
        onCorruptLine: (line, err) =>
          this.logger.warn('corrupt ndjson line', {
            error: err.message,
            lineLength: line.length,
            sample: redactSensitiveText(line).slice(0, 200),
          }),
      }),
      initialized: false,
      inflight: 0,
    };
    this.clients.add(ctx);
    this.logger.debug('client connected', { totalClients: this.clients.size });

    socket.setTimeout(60_000, () => {
      this.logger.warn('client idle timeout — destroying', { totalClients: this.clients.size });
      socket.destroy();
    });

    socket.on('data', (chunk: Buffer) => {
      for (const msg of ctx.decoder.push(chunk)) {
        void this.dispatch(ctx, msg);
      }
    });
    socket.on('close', () => {
      this.clients.delete(ctx);
      this.rejectPendingForCtx(ctx);
      for (const listener of this.clientCloseListeners) {
        try { listener(ctx); } catch { }
      }
      this.logger.debug('client disconnected', { totalClients: this.clients.size });
    });
    socket.on('error', (err) => {
      this.logger.warn('client socket error', { error: err.message });
      socket.destroy();
    });
  }

  private async dispatch(ctx: ClientCtx, msg: RpcMessage): Promise<void> {
    if (isRpcResponse(msg)) {
      this.handleServerRequestResponse(ctx, msg);
      return;
    }
    if (isRpcNotification(msg)) {
      return;
    }
    const request = msg as RpcRequest;
    if (request.id < 0) {
      this.sendResponse(ctx, request.id, undefined, makeRpcError('INVALID_PARAMS', 'client request ids must be non-negative'));
      return;
    }
    if (!ctx.initialized && request.method !== METHODS.PROTOCOL_HELLO) {
      this.sendResponse(ctx, request.id, undefined, makeRpcError('NOT_INITIALIZED', 'send protocol/hello first'));
      return;
    }
    const handler = this.handlers.get(request.method);
    if (!handler) {
      this.sendResponse(ctx, request.id, undefined, makeRpcError('UNKNOWN_METHOD', `no handler for method ${request.method}`));
      return;
    }
    if (ctx.inflight >= MAX_INFLIGHT_PER_CLIENT) {
      this.sendResponse(
        ctx,
        request.id,
        undefined,
        makeRpcError('SERVER_BUSY', `too many in-flight requests (max ${MAX_INFLIGHT_PER_CLIENT})`),
      );
      return;
    }
    ctx.inflight += 1;
    try {
      const result = await handler(request.params, ctx);
      this.sendResponse(ctx, request.id, result, undefined);
    } catch (err) {
      const e = (
        err != null && typeof err === 'object' ? err : {}
      ) as { code?: RpcErrorCode; message?: string; data?: unknown };
      const code: RpcErrorCode = e.code && isValidErrorCode(e.code) ? e.code : 'INTERNAL';
      this.sendResponse(ctx, request.id, undefined, makeRpcError(code, e.message ?? 'internal error', e.data));
    } finally {
      ctx.inflight -= 1;
    }
  }

  private rejectPendingForCtx(ctx: ClientCtx): void {
    for (const [id, entry] of this.pendingServerRequests) {
      if (entry.ctx === ctx) {
        this.pendingServerRequests.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        entry.reject(new Error('client disconnected before responding'));
      }
    }
  }

  private handleServerRequestResponse(ctx: ClientCtx, msg: RpcResponse): void {
    const entry = this.pendingServerRequests.get(msg.id);
    if (!entry) return;
    if (entry.ctx !== ctx) return;
    this.pendingServerRequests.delete(msg.id);
    if (entry.timer) clearTimeout(entry.timer);
    if (msg.error) {
      const e = msg.error as Partial<RpcError>;
      const code = typeof e.code === 'string' ? e.code : 'INTERNAL';
      const message = typeof e.message === 'string' ? e.message : 'malformed error response';
      entry.reject(new Error(`${code}: ${message}`));
    } else {
      entry.resolve(msg.result);
    }
  }

  private sendResponse(ctx: ClientCtx, id: RpcId, result: unknown, error?: RpcError): void {
    if (ctx.socket.destroyed) return;
    const response: RpcResponse = error !== undefined
      ? { type: 'response', id, error }
      : { type: 'response', id, result };
    try {
      ctx.socket.write(encodeMessage(response));
    } catch (err) {
      this.logger.error('sendResponse encode failed', {
        id,
        error: (err as Error).message,
      });
      const fallback: RpcResponse = { type: 'response', id, error: { code: 'INTERNAL', message: 'response serialization failed' } };
      try {
        ctx.socket.write(encodeMessage(fallback));
      } catch {
      }
    }
  }
}
