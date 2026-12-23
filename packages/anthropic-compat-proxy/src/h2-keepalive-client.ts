import { EventEmitter } from 'node:events';
import type { IncomingHttpHeaders } from 'node:http';
import { Readable } from 'node:stream';

import type { OutboundProxyTarget } from './outbound-proxy.js';
import type { ProxyLogger } from './types.js';
import {
  copyToStandaloneUint8Array,
  DEFAULT_H2_CONNECT_TIMEOUT_MS,
  DEFAULT_H2_PING_ACK_TIMEOUT_MS,
  DEFAULT_H2_PING_INTERVAL_MS,
  DEFAULT_H2_SHUTDOWN_GRACE_MS,
  DEFAULT_H2_STREAM_INACTIVITY_TIMEOUT_MS,
  H2_KEEPALIVE_RX_WINDOW_BYTES,
  H2_KEEPALIVE_UPLOAD_CHUNK_BYTES,
  H2_KEEPALIVE_UPLOAD_WINDOW_BYTES,
  toBufferView,
  type H2KeepaliveErrorCode,
  type H2KeepaliveErrorStage,
  type H2KeepaliveProxyOptions,
  type H2KeepaliveWorkerProcess,
  type H2ParentToWorkerMessage,
  type H2PingStatsSnapshot,
  type H2PreparedMessage,
  type H2WorkerToParentMessage,
} from './h2-keepalive-protocol.js';

function ignoreCleanupError(): void {}

export class H2KeepaliveTransportError extends Error {
  readonly stage: H2KeepaliveErrorStage;
  readonly code: H2KeepaliveErrorCode;
  readonly errnoCode?: string;
  readonly rstCode?: number;
  readonly goawayCode?: number;

  constructor(params: {
    stage: H2KeepaliveErrorStage;
    code: H2KeepaliveErrorCode;
    errnoCode?: string;
    rstCode?: number;
    goawayCode?: number;
  }) {
    super(`h2 keepalive failed (${params.stage}/${params.code})`);
    this.name = 'H2KeepaliveTransportError';
    this.stage = params.stage;
    this.code = params.code;
    this.errnoCode = params.errnoCode;
    this.rstCode = params.rstCode;
    this.goawayCode = params.goawayCode;
  }
}

export interface H2IncomingResponseLike extends Readable {
  statusCode: number;
  statusMessage?: string;
  headers: IncomingHttpHeaders;
  complete: boolean;
}

export interface H2UpstreamRequestLike extends EventEmitter {
  reusedSocket: boolean;
  on(event: 'response', listener: (res: H2IncomingResponseLike) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'timeout', listener: () => void): this;
  on(event: string | symbol, listener: (...args: unknown[]) => void): this;
  destroy(error?: Error): this;
  end(body?: Buffer): this;
  hasDoneSeen(): boolean;
  completeTransport(options?: {
    doneSeen?: boolean;
    earlyClientCloseAfterDone?: boolean;
    proxyStoppedErrorBody?: boolean;
  }): void;
  completeAfterDone(): void;
  failInvalidResponse(reason: string): void;
}

export interface H2PrepareRequestInput {
  reqId: number;
  hostname: string;
  port: number;
  outboundProxy: OutboundProxyTarget | null;
  signal: AbortSignal;
}

export interface H2DispatchRequestInput {
  reqId: number;
  method: string;
  authority: string;
  path: string;
  headers: Record<string, string>;
  body: Buffer;
  proxyRecoveryRetries: number;
}

export interface H2PreparedHandle {
  readonly kind: 'h2';
  readonly alpn: 'h2';
  dispatch(input: H2DispatchRequestInput): H2UpstreamRequestLike;
  cancel(): void;
}

export interface H2FallbackResult {
  readonly kind: 'fallback';
  readonly alpn: string;
  readonly code: H2KeepaliveErrorCode;
}

export type H2PrepareResult = H2PreparedHandle | H2FallbackResult;

interface TrackedStream {
  readonly streamId: number;
  readonly reqId: number;
  readonly worker: H2KeepaliveWorkerProcess;
  onPrepared: ((msg: H2PreparedMessage) => void) | null;
  onPrepareFailed: ((err: H2KeepaliveTransportError) => void) | null;
  preparedDone: boolean;
  preDispatchFailure: {
    err: H2KeepaliveTransportError;
    detail: {
      closedAt: number;
      lastChunkAt: number | null;
      stats: H2PingStatsSnapshot;
    };
  } | null;
  dispatched: boolean;
  dispatchedAt: number;
  headersAt: number | null;
  lastActivityAt: number;
  lastChunkAt: number | null;
  maxSilenceMs: number;
  preHeaderSilenceMs: number | null;
  status: number | null;
  responseBytes: number;
  proxyRecoveryRetries: number;
  stats: H2PingStatsSnapshot;
  uploadBody: Buffer | null;
  uploadOffset: number;
  uploadCredit: number;
  uploadChunkBytes: number;
  uploadDone: boolean;
  rxPendingAckBytes: number;
  doneSeen: boolean;
  pendingResponseEnd: {
    closedAt: number;
    lastChunkAt: number | null;
    doneSeen: boolean;
    stats: H2PingStatsSnapshot;
  } | null;
  reqEmitter: H2UpstreamRequestLike | null;
  resReadable: H2IncomingResponseLike | null;
  terminalLogged: boolean;
  settled: boolean;
}

export class H2KeepaliveClient {
  private readonly opts: H2KeepaliveProxyOptions;
  private readonly logger: ProxyLogger;
  private worker: H2KeepaliveWorkerProcess | null = null;
  private workerExitPromise: Promise<void> | null = null;
  private nextStreamId = 1;
  private readonly activeStreams = new Map<number, TrackedStream>();
  private disposed = false;
  private transportAttemptedCount = 0;
  private transportCompletedCount = 0;
  private proxyRecoveryRetryTotal = 0;

  constructor(opts: H2KeepaliveProxyOptions, logger: ProxyLogger) {
    this.opts = opts;
    this.logger = logger;
  }

  noteProxyRecoveryRetry(): void {
    this.proxyRecoveryRetryTotal += 1;
  }

  noteTransportAttempt(): void {
    this.transportAttemptedCount += 1;
  }

  noteTransportCompleted(): void {
    this.transportCompletedCount += 1;
  }

  buildTransportSummary(fields: {
    reqId: number;
    alpn: string;
    fallbackFromH2: boolean;
    status: number | null;
    bytes: number;
    startedAt: number;
    headersAt: number | null;
    preHeaderSilenceMs: number | null;
    maxSilenceMs: number;
    lastChunkAt: number | null;
    closedAt: number;
    stats: H2PingStatsSnapshot;
    proxyRecoveryRetries: number;
  }): Record<string, unknown> {
    const referenceAt = fields.lastChunkAt ?? fields.headersAt ?? fields.startedAt;
    const tailSilenceMs = Math.max(0, fields.closedAt - referenceAt);
    const maxSilenceMs = Math.max(fields.maxSilenceMs, tailSilenceMs);
    const preHeaderSilenceMs = fields.preHeaderSilenceMs ?? Math.max(0, fields.closedAt - fields.startedAt);
    const pingAvgRttMs = fields.stats.pingAck > 0
      ? Math.round(fields.stats.pingRttSumMs / fields.stats.pingAck)
      : undefined;
    return {
      reqId: fields.reqId,
      alpn: fields.alpn,
      fallbackFromH2: fields.fallbackFromH2,
      ...(fields.fallbackFromH2 ? { fallbackProtocol: 'http/1.1' } : {}),
      ...(fields.status !== null ? { status: fields.status } : {}),
      bytes: fields.bytes,
      elapsedMs: Math.max(0, fields.closedAt - fields.startedAt),
      preHeaderSilenceMs,
      maxSilenceMs,
      tailSilenceMs,
      lastChunkAt: fields.lastChunkAt,
      closedAt: fields.closedAt,
      pingSent: fields.stats.pingSent,
      pingAck: fields.stats.pingAck,
      pingFailed: fields.stats.pingFailed,
      ...(pingAvgRttMs !== undefined ? { pingAvgRttMs } : {}),
      proxyRecoveryRetries: fields.proxyRecoveryRetries,
      proxyRecoveryRetryTotal: this.proxyRecoveryRetryTotal,
      transportCompletedCount: this.transportCompletedCount,
      transportAttemptedCount: this.transportAttemptedCount,
    };
  }

  getCounters(): {
    transportAttemptedCount: number;
    transportCompletedCount: number;
    proxyRecoveryRetryTotal: number;
  } {
    return {
      transportAttemptedCount: this.transportAttemptedCount,
      transportCompletedCount: this.transportCompletedCount,
      proxyRecoveryRetryTotal: this.proxyRecoveryRetryTotal,
    };
  }

  private sendToWorker(worker: H2KeepaliveWorkerProcess, msg: H2ParentToWorkerMessage): boolean {
    try {
      worker.postMessage(msg);
      return true;
    } catch {
      return false;
    }
  }

  private ensureWorker(): H2KeepaliveWorkerProcess {
    if (this.disposed) {
      throw new H2KeepaliveTransportError({ stage: 'worker', code: 'h2_worker_exited' });
    }
    if (this.worker) return this.worker;
    let child: H2KeepaliveWorkerProcess;
    try {
      child = this.opts.forkWorker();
    } catch {
      throw new H2KeepaliveTransportError({ stage: 'worker', code: 'h2_worker_spawn_failed' });
    }
    this.worker = child;

    let resolveExit!: () => void;
    this.workerExitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const handleWorkerMessage = (raw: unknown): void => {
      if (!raw || typeof raw !== 'object') return;
      this.onWorkerMessage(child, raw as H2WorkerToParentMessage);
    };

    const handleWorkerDown = (code: H2KeepaliveErrorCode): void => {
      if (this.worker === child) {
        this.worker = null;
      }
      resolveExit();
      const err = new H2KeepaliveTransportError({ stage: 'worker', code });
      for (const [streamId, tracked] of Array.from(this.activeStreams.entries())) {
        if (tracked.worker !== child) continue;
        this.activeStreams.delete(streamId);
        this.failTrackedStream(tracked, err, {
          closedAt: Date.now(),
          lastChunkAt: tracked.lastChunkAt,
          stats: tracked.stats,
        });
      }
    };

    child.on('message', handleWorkerMessage);
    child.on('exit', () => handleWorkerDown('h2_worker_exited'));
    child.on('error', () => handleWorkerDown('h2_worker_exited'));

    if (this.opts.parentWatchdogMs !== undefined) {
      this.sendToWorker(child, {
        type: 'configure',
        parentPid: process.pid,
        parentWatchdogMs: this.opts.parentWatchdogMs,
      });
    }
    return child;
  }

  private computeSummaryFields(
    tracked: TrackedStream,
    closedAt: number,
    lastChunkAt: number | null,
    stats: H2PingStatsSnapshot,
  ): Record<string, unknown> {
    return this.buildTransportSummary({
      reqId: tracked.reqId,
      alpn: 'h2',
      fallbackFromH2: false,
      status: tracked.status,
      bytes: tracked.responseBytes,
      startedAt: tracked.dispatchedAt,
      headersAt: tracked.headersAt,
      preHeaderSilenceMs: tracked.preHeaderSilenceMs,
      maxSilenceMs: tracked.maxSilenceMs,
      lastChunkAt: lastChunkAt ?? tracked.lastChunkAt,
      closedAt,
      stats,
      proxyRecoveryRetries: tracked.proxyRecoveryRetries,
    });
  }

  private emitDispatchedFailure(
    tracked: TrackedStream,
    err: H2KeepaliveTransportError,
    detail: {
      closedAt: number;
      lastChunkAt: number | null;
      stats: H2PingStatsSnapshot;
    },
  ): void {
    if (!tracked.terminalLogged) {
      tracked.terminalLogged = true;
      const summary = this.computeSummaryFields(tracked, detail.closedAt, detail.lastChunkAt, detail.stats);
      this.logger.error?.('h2 keepalive upstream transport failed', {
        ...summary,
        stage: err.stage,
        reason: err.code,
        ...(err.errnoCode ? { errorCode: err.errnoCode } : {}),
        ...(err.rstCode !== undefined ? { rstCode: err.rstCode } : {}),
        ...(err.goawayCode !== undefined ? { goawayCode: err.goawayCode } : {}),
      });
    }
    if (tracked.resReadable && !tracked.resReadable.destroyed) {
      tracked.resReadable.destroy(err);
    } else {
      tracked.reqEmitter?.emit('error', err);
    }
  }

  private failTrackedStream(
    tracked: TrackedStream,
    err: H2KeepaliveTransportError,
    detail: {
      closedAt: number;
      lastChunkAt: number | null;
      stats: H2PingStatsSnapshot;
    },
  ): void {
    if (tracked.settled) return;
    tracked.settled = true;
    tracked.uploadBody = null;
    if (!tracked.preparedDone) {
      const rejectPrepare = tracked.onPrepareFailed;
      tracked.onPrepared = null;
      tracked.onPrepareFailed = null;
      tracked.preparedDone = true;
      rejectPrepare?.(err);
      return;
    }
    if (!tracked.dispatched) {
      tracked.preDispatchFailure = { err, detail };
      return;
    }
    this.emitDispatchedFailure(tracked, err, detail);
  }

  private pumpUpload(tracked: TrackedStream): void {
    const uploadBody = tracked.uploadBody;
    if (tracked.settled || tracked.uploadDone || !uploadBody) return;
    const total = uploadBody.length;
    while (!tracked.settled && !tracked.uploadDone && tracked.uploadCredit > 0) {
      const remaining = total - tracked.uploadOffset;
      if (remaining <= 0) {
        tracked.uploadDone = true;
        tracked.uploadBody = null;
        this.sendToWorker(tracked.worker, { type: 'upload-end', streamId: tracked.streamId });
        return;
      }
      const sendLen = Math.min(remaining, tracked.uploadChunkBytes, tracked.uploadCredit);
      const nextOffset = tracked.uploadOffset + sendLen;
      const isLast = nextOffset >= total;
      const slice = copyToStandaloneUint8Array(uploadBody.subarray(tracked.uploadOffset, nextOffset));
      tracked.uploadOffset = nextOffset;
      tracked.uploadCredit -= sendLen;
      if (isLast) {
        tracked.uploadDone = true;
        tracked.uploadBody = null;
      }
      const sent = this.sendToWorker(tracked.worker, {
        type: 'upload-chunk',
        streamId: tracked.streamId,
        chunk: slice,
        end: isLast,
      });
      if (!sent) {
        this.activeStreams.delete(tracked.streamId);
        this.failTrackedStream(
          tracked,
          new H2KeepaliveTransportError({ stage: 'worker', code: 'h2_worker_exited' }),
          {
            closedAt: Date.now(),
            lastChunkAt: tracked.lastChunkAt,
            stats: { pingSent: 0, pingAck: 0, pingFailed: 0, pingRttSumMs: 0 },
          },
        );
        return;
      }
    }
  }

  private onWorkerMessage(worker: H2KeepaliveWorkerProcess, msg: H2WorkerToParentMessage): void {
    const tracked = this.activeStreams.get(msg.streamId);
    if (!tracked || tracked.worker !== worker || tracked.settled) return;

    switch (msg.type) {
      case 'prepared': {
        if (tracked.preparedDone) {
          if (!msg.ok) {
            this.activeStreams.delete(msg.streamId);
            const err = new H2KeepaliveTransportError({
              stage: msg.stage ?? 'h2_session',
              code: msg.code ?? 'h2_session_error',
              errnoCode: msg.errnoCode,
            });
            this.failTrackedStream(tracked, err, {
              closedAt: Date.now(),
              lastChunkAt: tracked.lastChunkAt,
              stats: tracked.stats,
            });
          }
          return;
        }
        tracked.preparedDone = true;
        const handler = tracked.onPrepared;
        tracked.onPrepared = null;
        tracked.onPrepareFailed = null;
        if (!msg.ok) {
          this.activeStreams.delete(msg.streamId);
          tracked.settled = true;
        } else if (typeof msg.uploadWindowBytes === 'number' && msg.uploadWindowBytes > 0) {
          tracked.uploadCredit = msg.uploadWindowBytes;
        }
        handler?.(msg);
        return;
      }
      case 'upload-credit': {
        tracked.uploadCredit += msg.bytes;
        this.pumpUpload(tracked);
        return;
      }
      case 'ping-update': {
        tracked.stats = msg.stats;
        return;
      }
      case 'response-headers': {
        const now = msg.receivedAt;
        tracked.headersAt = now;
        tracked.preHeaderSilenceMs = Math.max(0, now - tracked.dispatchedAt);
        tracked.maxSilenceMs = Math.max(tracked.maxSilenceMs, tracked.preHeaderSilenceMs);
        tracked.lastActivityAt = now;
        tracked.status = msg.status;
        if (msg.status >= 400) {
          tracked.uploadDone = true;
          tracked.uploadBody = null;
        }
        const rxWindow = this.opts.rxWindowBytes ?? H2_KEEPALIVE_RX_WINDOW_BYTES;
        const readable = new Readable({
          highWaterMark: rxWindow,
          read: () => {
            if (tracked.rxPendingAckBytes > 0 && !tracked.settled) {
              const ack = tracked.rxPendingAckBytes;
              tracked.rxPendingAckBytes = 0;
              this.sendToWorker(tracked.worker, {
                type: 'rx-ack',
                streamId: tracked.streamId,
                bytes: ack,
              });
            }
          },
        }) as H2IncomingResponseLike;
        readable.statusCode = msg.status;
        readable.statusMessage = undefined;
        readable.headers = msg.headers;
        readable.complete = false;
        tracked.resReadable = readable;
        tracked.reqEmitter?.emit('response', readable);
        return;
      }
      case 'response-data': {
        if (!tracked.resReadable || tracked.resReadable.destroyed) return;
        const now = msg.receivedAt;
        const gap = Math.max(0, now - tracked.lastActivityAt);
        tracked.maxSilenceMs = Math.max(tracked.maxSilenceMs, gap);
        tracked.lastActivityAt = now;
        tracked.lastChunkAt = now;
        const buf = toBufferView(msg.chunk);
        tracked.responseBytes += buf.byteLength;
        const wantsMore = tracked.resReadable.push(buf);
        if (wantsMore) {
          const ack = tracked.rxPendingAckBytes + buf.byteLength;
          tracked.rxPendingAckBytes = 0;
          this.sendToWorker(tracked.worker, {
            type: 'rx-ack',
            streamId: tracked.streamId,
            bytes: ack,
          });
        } else {
          tracked.rxPendingAckBytes += buf.byteLength;
        }
        return;
      }
      case 'done-seen': {
        tracked.doneSeen = true;
        return;
      }
      case 'response-end': {
        this.activeStreams.delete(msg.streamId);
        if (!tracked.resReadable || tracked.status === null || tracked.status < 200 || tracked.status > 599) {
          this.failTrackedStream(
            tracked,
            new H2KeepaliveTransportError({
              stage: 'h2_stream',
              code: 'h2_stream_closed_before_headers',
            }),
            {
              closedAt: msg.closedAt,
              lastChunkAt: msg.lastChunkAt,
              stats: msg.stats,
            },
          );
          return;
        }
        tracked.uploadBody = null;
        tracked.pendingResponseEnd = {
          closedAt: msg.closedAt,
          lastChunkAt: msg.lastChunkAt,
          doneSeen: msg.doneSeen,
          stats: msg.stats,
        };
        if (!tracked.resReadable.destroyed) {
          tracked.resReadable.complete = true;
          tracked.resReadable.push(null);
        }
        return;
      }
      case 'stream-error': {
        this.activeStreams.delete(msg.streamId);
        const err = new H2KeepaliveTransportError({
          stage: msg.stage,
          code: msg.code,
          errnoCode: msg.errnoCode,
          rstCode: msg.rstCode,
          goawayCode: msg.goawayCode,
        });
        this.failTrackedStream(tracked, err, {
          closedAt: msg.closedAt,
          lastChunkAt: msg.lastChunkAt,
          stats: msg.stats,
        });
        return;
      }
    }
  }

  async prepare(input: H2PrepareRequestInput): Promise<H2PrepareResult> {
    if (input.signal.aborted) {
      throw new H2KeepaliveTransportError({ stage: 'connect', code: 'h2_cancelled' });
    }
    const worker = this.ensureWorker();
    const streamId = this.nextStreamId++;
    const uploadWindowBytes = this.opts.uploadWindowBytes ?? H2_KEEPALIVE_UPLOAD_WINDOW_BYTES;
    const uploadChunkBytes = this.opts.uploadChunkBytes ?? H2_KEEPALIVE_UPLOAD_CHUNK_BYTES;
    const rxWindowBytes = this.opts.rxWindowBytes ?? H2_KEEPALIVE_RX_WINDOW_BYTES;

    const tracked: TrackedStream = {
      streamId,
      reqId: input.reqId,
      worker,
      onPrepared: null,
      onPrepareFailed: null,
      preparedDone: false,
      preDispatchFailure: null,
      dispatched: false,
      dispatchedAt: 0,
      headersAt: null,
      lastActivityAt: 0,
      lastChunkAt: null,
      maxSilenceMs: 0,
      preHeaderSilenceMs: null,
      status: null,
      responseBytes: 0,
      proxyRecoveryRetries: 0,
      stats: { pingSent: 0, pingAck: 0, pingFailed: 0, pingRttSumMs: 0 },
      uploadBody: null,
      uploadOffset: 0,
      uploadCredit: uploadWindowBytes,
      uploadChunkBytes,
      uploadDone: false,
      rxPendingAckBytes: 0,
      doneSeen: false,
      pendingResponseEnd: null,
      reqEmitter: null,
      resReadable: null,
      terminalLogged: false,
      settled: false,
    };
    this.activeStreams.set(streamId, tracked);

    const connectTimeoutMs = this.opts.connectTimeoutMs ?? DEFAULT_H2_CONNECT_TIMEOUT_MS;
    const parentPrepareTimeoutMs = connectTimeoutMs + Math.min(2000, Math.max(100, Math.round(connectTimeoutMs * 0.5)));

    const prepared = await new Promise<H2PreparedMessage>((resolve, reject) => {
      let prepareTimer: ReturnType<typeof setTimeout> | null = null;
      const clearPrepareHooks = (): void => {
        if (prepareTimer) {
          clearTimeout(prepareTimer);
          prepareTimer = null;
        }
        input.signal.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        if (tracked.settled || tracked.preparedDone) return;
        tracked.settled = true;
        tracked.preparedDone = true;
        tracked.onPrepared = null;
        tracked.onPrepareFailed = null;
        clearPrepareHooks();
        this.activeStreams.delete(streamId);
        this.sendToWorker(worker, { type: 'cancel', streamId });
        reject(new H2KeepaliveTransportError({ stage: 'connect', code: 'h2_cancelled' }));
      };
      input.signal.addEventListener('abort', onAbort, { once: true });

      prepareTimer = setTimeout(() => {
        if (tracked.settled || tracked.preparedDone) return;
        tracked.settled = true;
        tracked.preparedDone = true;
        tracked.onPrepared = null;
        tracked.onPrepareFailed = null;
        clearPrepareHooks();
        this.activeStreams.delete(streamId);
        this.sendToWorker(worker, { type: 'cancel', streamId });
        reject(new H2KeepaliveTransportError({ stage: 'worker', code: 'connect_timeout' }));
      }, parentPrepareTimeoutMs);
      prepareTimer.unref?.();

      tracked.onPrepared = (msg) => {
        clearPrepareHooks();
        resolve(msg);
      };
      tracked.onPrepareFailed = (err) => {
        clearPrepareHooks();
        reject(err);
      };

      const sent = this.sendToWorker(worker, {
        type: 'prepare',
        streamId,
        reqId: input.reqId,
        hostname: input.hostname,
        port: input.port,
        outboundProxy: input.outboundProxy,
        connectTimeoutMs,
        pingIntervalMs: this.opts.pingIntervalMs ?? DEFAULT_H2_PING_INTERVAL_MS,
        pingAckTimeoutMs: this.opts.pingAckTimeoutMs ?? DEFAULT_H2_PING_ACK_TIMEOUT_MS,
        streamInactivityTimeoutMs:
          this.opts.streamInactivityTimeoutMs ?? DEFAULT_H2_STREAM_INACTIVITY_TIMEOUT_MS,
        rxWindowBytes,
        uploadWindowBytes,
        ...(this.opts.tlsCaPemForTest ? { tlsCaPem: this.opts.tlsCaPemForTest } : {}),
      });
      if (!sent) {
        clearPrepareHooks();
        this.activeStreams.delete(streamId);
        tracked.settled = true;
        tracked.preparedDone = true;
        reject(new H2KeepaliveTransportError({ stage: 'worker', code: 'h2_worker_exited' }));
      }
    });

    if (!prepared.ok) {
      if (prepared.fallback) {
        return {
          kind: 'fallback',
          alpn: prepared.alpn,
          code: prepared.code ?? 'alpn_not_h2',
        };
      }
      throw new H2KeepaliveTransportError({
        stage: prepared.stage ?? 'connect',
        code: prepared.code ?? 'h2_session_error',
        errnoCode: prepared.errnoCode,
      });
    }

    const cancel = (): void => {
      tracked.preDispatchFailure = null;
      if (tracked.settled) return;
      tracked.settled = true;
      tracked.uploadBody = null;
      this.activeStreams.delete(streamId);
      this.sendToWorker(worker, { type: 'cancel', streamId });
    };

    return {
      kind: 'h2',
      alpn: 'h2',
      cancel,
      dispatch: (dispatchInput: H2DispatchRequestInput): H2UpstreamRequestLike => {
        const { method, authority, path, headers, proxyRecoveryRetries } = dispatchInput;
        let initialBody: Buffer | null = dispatchInput.body;
        const emitter = new EventEmitter() as H2UpstreamRequestLike;
        emitter.reusedSocket = false;
        emitter.hasDoneSeen = () => tracked.doneSeen;
        emitter.completeTransport = (options) => {
          initialBody = null;
          tracked.preDispatchFailure = null;
          const ended = tracked.pendingResponseEnd;
          if (!tracked.settled) {
            const wasDispatched = tracked.dispatched;
            tracked.settled = true;
            tracked.uploadBody = null;
            this.activeStreams.delete(streamId);
            if (!ended) {
              this.sendToWorker(worker, { type: 'cancel', streamId });
            }
            if (wasDispatched && tracked.status !== null && tracked.status >= 200 && tracked.status < 300) {
              this.transportCompletedCount += 1;
            }
            if (wasDispatched && !tracked.terminalLogged) {
              tracked.terminalLogged = true;
              const closedAt = ended ? ended.closedAt : Date.now();
              const lastChunkAt = ended ? ended.lastChunkAt : tracked.lastChunkAt;
              const stats = ended ? ended.stats : tracked.stats;
              const doneSeen = options?.doneSeen ?? (ended ? ended.doneSeen : tracked.doneSeen);
              const summary = this.computeSummaryFields(tracked, closedAt, lastChunkAt, stats);
              this.logger.info?.('h2 keepalive upstream transport completed', {
                ...summary,
                doneSeen,
                ...(options?.earlyClientCloseAfterDone ? { earlyClientCloseAfterDone: true } : {}),
                ...(!ended && options?.proxyStoppedErrorBody ? { proxyStoppedErrorBody: true } : {}),
              });
            }
          }
          if (!ended && tracked.resReadable && !tracked.resReadable.destroyed) {
            tracked.resReadable.destroy();
          }
        };
        emitter.completeAfterDone = () => {
          emitter.completeTransport({ doneSeen: true, earlyClientCloseAfterDone: true });
        };
        emitter.failInvalidResponse = (reason: string) => {
          initialBody = null;
          tracked.preDispatchFailure = null;
          const ended = tracked.pendingResponseEnd;
          if (!tracked.settled) {
            const wasDispatched = tracked.dispatched;
            tracked.settled = true;
            tracked.uploadBody = null;
            this.activeStreams.delete(streamId);
            if (!ended) {
              this.sendToWorker(worker, { type: 'cancel', streamId });
            }
            if (wasDispatched && !tracked.terminalLogged) {
              tracked.terminalLogged = true;
              const closedAt = ended ? ended.closedAt : Date.now();
              const lastChunkAt = ended ? ended.lastChunkAt : tracked.lastChunkAt;
              const stats = ended ? ended.stats : tracked.stats;
              const summary = this.computeSummaryFields(tracked, closedAt, lastChunkAt, stats);
              this.logger.error?.('h2 keepalive upstream transport failed', {
                ...summary,
                stage: 'h2_stream',
                reason,
              });
            }
          }
          if (tracked.resReadable && !tracked.resReadable.destroyed) {
            tracked.resReadable.destroy();
          }
        };
        emitter.destroy = (err?: Error) => {
          initialBody = null;
          tracked.preDispatchFailure = null;
          const ended = tracked.pendingResponseEnd;
          if (!tracked.settled) {
            const wasDispatched = tracked.dispatched;
            tracked.settled = true;
            tracked.uploadBody = null;
            this.activeStreams.delete(streamId);
            if (!ended) {
              this.sendToWorker(worker, { type: 'cancel', streamId });
            }
            if (wasDispatched && !tracked.terminalLogged) {
              tracked.terminalLogged = true;
              const closedAt = ended ? ended.closedAt : Date.now();
              const lastChunkAt = ended ? ended.lastChunkAt : tracked.lastChunkAt;
              const stats = ended ? ended.stats : tracked.stats;
              const summary = this.computeSummaryFields(tracked, closedAt, lastChunkAt, stats);
              this.logger.info?.('h2 keepalive upstream transport cancelled', {
                ...summary,
                reason: 'client_cancelled',
              });
            }
          }
          if (tracked.resReadable && !tracked.resReadable.destroyed) {
            tracked.resReadable.destroy(err);
          }
          return emitter;
        };
        emitter.end = (body?: Buffer) => {
          const payload = body ?? initialBody ?? Buffer.alloc(0);
          initialBody = null;
          if (tracked.preDispatchFailure) {
            const preFailure = tracked.preDispatchFailure;
            tracked.preDispatchFailure = null;
            tracked.dispatched = true;
            tracked.dispatchedAt = Date.now();
            tracked.lastActivityAt = tracked.dispatchedAt;
            tracked.proxyRecoveryRetries = proxyRecoveryRetries;
            this.transportAttemptedCount += 1;
            queueMicrotask(() => {
              this.emitDispatchedFailure(tracked, preFailure.err, preFailure.detail);
            });
            return emitter;
          }
          if (tracked.settled) return emitter;
          tracked.dispatched = true;
          tracked.dispatchedAt = Date.now();
          tracked.lastActivityAt = tracked.dispatchedAt;
          tracked.proxyRecoveryRetries = proxyRecoveryRetries;
          this.transportAttemptedCount += 1;

          const sent = this.sendToWorker(worker, {
            type: 'dispatch',
            streamId,
            method,
            authority,
            path,
            headers,
            bodyLength: payload.length,
          });
          if (!sent) {
            this.activeStreams.delete(streamId);
            queueMicrotask(() => {
              this.failTrackedStream(
                tracked,
                new H2KeepaliveTransportError({ stage: 'worker', code: 'h2_worker_exited' }),
                {
                  closedAt: Date.now(),
                  lastChunkAt: null,
                  stats: { pingSent: 0, pingAck: 0, pingFailed: 0, pingRttSumMs: 0 },
                },
              );
            });
            return emitter;
          }

          if (payload.length === 0) {
            tracked.uploadDone = true;
          } else {
            tracked.uploadBody = payload;
            this.pumpUpload(tracked);
          }
          return emitter;
        };

        tracked.reqEmitter = emitter;
        return emitter;
      },
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const worker = this.worker;
    const exitPromise = this.workerExitPromise;
    this.worker = null;
    this.workerExitPromise = null;

    const err = new H2KeepaliveTransportError({ stage: 'worker', code: 'h2_worker_exited' });
    for (const [streamId, tracked] of Array.from(this.activeStreams.entries())) {
      this.activeStreams.delete(streamId);
      this.failTrackedStream(tracked, err, {
        closedAt: Date.now(),
        lastChunkAt: tracked.lastChunkAt,
        stats: { pingSent: 0, pingAck: 0, pingFailed: 0, pingRttSumMs: 0 },
      });
    }

    if (!worker) return;
    this.sendToWorker(worker, { type: 'shutdown' });
    const graceMs = this.opts.shutdownGraceMs ?? DEFAULT_H2_SHUTDOWN_GRACE_MS;
    if (exitPromise) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        exitPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            try { worker.kill(); } catch { ignoreCleanupError(); }
            resolve();
          }, graceMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    } else {
      try { worker.kill(); } catch { ignoreCleanupError(); }
    }
  }
}
