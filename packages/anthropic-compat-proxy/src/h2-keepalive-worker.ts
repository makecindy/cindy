import http2, { type ClientHttp2Session, type ClientHttp2Stream, type OutgoingHttpHeaders } from 'node:http2';
import { isIP, type Socket } from 'node:net';
import type { Transform } from 'node:stream';
import tls, { type ConnectionOptions, type TLSSocket } from 'node:tls';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

import { connectHttpProxyTunnel, formatAuthority } from './outbound-proxy.js';
import { socks5Connect } from './socks5.js';
import {
  copyToStandaloneUint8Array,
  createChatSseDoneTracker,
  DEFAULT_H2_PARENT_WATCHDOG_MS,
  extractSafeErrnoCode,
  H2_KEEPALIVE_WORKER_ENV_KEY,
  sanitizeH2RequestHeaders,
  stripH2PseudoHeaders,
  toBufferView,
  type ChatSseDoneTracker,
  type H2DispatchMessage,
  type H2KeepaliveErrorCode,
  type H2KeepaliveErrorStage,
  type H2ParentToWorkerMessage,
  type H2PingStatsSnapshot,
  type H2PrepareMessage,
  type H2WorkerToParentMessage,
} from './h2-keepalive-protocol.js';

function ignoreCleanupError(): void {}

export interface H2WorkerPort {
  onMessage(handler: (message: unknown) => void): void;
  onClose?(handler: () => void): void;
  postMessage(message: H2WorkerToParentMessage): void;
}

interface ActiveH2StreamState {
  readonly streamId: number;
  readonly reqId: number;
  readonly hostname: string;
  readonly port: number;
  readonly connectTimeoutMs: number;
  readonly pingIntervalMs: number;
  readonly pingAckTimeoutMs: number;
  readonly streamInactivityTimeoutMs: number;
  readonly rxWindowBytes: number;
  readonly uploadWindowBytes: number;
  readonly abortController: AbortController;
  readonly stats: H2PingStatsSnapshot;
  connectTimer: ReturnType<typeof setTimeout> | null;
  preDispatchTimer: ReturnType<typeof setTimeout> | null;
  inactivityTimer: ReturnType<typeof setTimeout> | null;
  pingTimer: ReturnType<typeof setTimeout> | null;
  pingAckTimer: ReturnType<typeof setTimeout> | null;
  pingInFlight: boolean;
  nextPingDueAt: number;
  tunnelSocket: Socket | null;
  tlsSocket: TLSSocket | null;
  session: ClientHttp2Session | null;
  h2Stream: ClientHttp2Stream | null;
  prepared: boolean;
  preparedSent: boolean;
  dispatched: boolean;
  headersSent: boolean;
  status: number;
  endFired: boolean;
  streamAborted: boolean;
  uploadEnded: boolean;
  rxUnackedBytes: number;
  decompressorBackpressured: boolean;
  lastChunkAt: number | null;
  doneTracker: ChatSseDoneTracker | null;
  doneNotified: boolean;
  decompressor: Transform | null;
  decompressEnded: boolean;
  decompressFailed: boolean;
  goawayCode: number | undefined;
  sessionFailure: {
    stage: H2KeepaliveErrorStage;
    code: H2KeepaliveErrorCode;
    errnoCode?: string;
    goawayCode?: number;
  } | null;
  settled: boolean;
}

function createResponseDecompressor(
  contentEncoding: string,
  doneTracker: ChatSseDoneTracker,
  onDoneSeen: () => void,
  onFailed: () => void,
  onEnded: () => void,
  onDrain: () => void,
): Transform | null {
  const normalized = contentEncoding.trim().toLowerCase();
  if (!normalized || normalized === 'identity') return null;
  let stream: Transform;
  if (normalized === 'gzip' || normalized === 'x-gzip') {
    stream = createGunzip();
  } else if (normalized === 'br') {
    stream = createBrotliDecompress();
  } else if (normalized === 'deflate') {
    stream = createInflate();
  } else {
    onFailed();
    return null;
  }
  stream.on('data', (chunk: Buffer) => {
    doneTracker.push(chunk);
    if (doneTracker.hasCompleteDoneEvent()) onDoneSeen();
  });
  stream.on('drain', onDrain);
  stream.on('error', () => {
    onFailed();
  });
  stream.on('end', () => {
    doneTracker.finish();
    if (doneTracker.hasCompleteDoneEvent()) onDoneSeen();
    onEnded();
  });
  return stream;
}

function cloneStats(stats: H2PingStatsSnapshot): H2PingStatsSnapshot {
  return {
    pingSent: stats.pingSent,
    pingAck: stats.pingAck,
    pingFailed: stats.pingFailed,
    pingRttSumMs: stats.pingRttSumMs,
    ...(stats.pingLastRttMs !== undefined ? { pingLastRttMs: stats.pingLastRttMs } : {}),
  };
}

function isParentAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return true;
  if (process.platform !== 'win32' && process.ppid === 1 && pid !== 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === 'EPERM';
  }
}

export interface H2KeepaliveWorkerController {
  handleMessage(raw: unknown): void;
  shutdown(): void;
}

export function createH2KeepaliveWorkerController(
  port: H2WorkerPort,
  options?: {
    onShutdown?: () => void;
    initialParentPid?: number;
    parentWatchdogMs?: number;
    checkParentAlive?: (pid: number) => boolean;
  },
): H2KeepaliveWorkerController {
  const streams = new Map<number, ActiveH2StreamState>();
  let shuttingDown = false;
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;
  let watchedParentPid = options?.initialParentPid ?? process.ppid;
  const checkAlive = options?.checkParentAlive ?? isParentAlive;

  const clearTimers = (state: ActiveH2StreamState): void => {
    if (state.connectTimer) { clearTimeout(state.connectTimer); state.connectTimer = null; }
    if (state.preDispatchTimer) { clearTimeout(state.preDispatchTimer); state.preDispatchTimer = null; }
    if (state.inactivityTimer) { clearTimeout(state.inactivityTimer); state.inactivityTimer = null; }
    if (state.pingTimer) { clearTimeout(state.pingTimer); state.pingTimer = null; }
    if (state.pingAckTimer) { clearTimeout(state.pingAckTimer); state.pingAckTimer = null; }
    state.pingInFlight = false;
  };

  const destroyResources = (state: ActiveH2StreamState, cancelStream: boolean): void => {
    clearTimers(state);
    state.abortController.abort();
    if (state.decompressor) {
      try { state.decompressor.destroy(); } catch { ignoreCleanupError(); }
      state.decompressor = null;
    }
    if (state.h2Stream) {
      const h2Stream = state.h2Stream;
      state.h2Stream = null;
      try {
        if (cancelStream && !h2Stream.closed && !h2Stream.destroyed) {
          h2Stream.close(http2.constants.NGHTTP2_CANCEL);
        }
      } catch { ignoreCleanupError(); }
      try {
        if (!h2Stream.destroyed) h2Stream.destroy();
      } catch { ignoreCleanupError(); }
    }
    if (state.session) {
      const session = state.session;
      state.session = null;
      try {
        if (!session.destroyed) session.destroy();
      } catch { ignoreCleanupError(); }
    }
    if (state.tlsSocket) {
      const tlsSocket = state.tlsSocket;
      state.tlsSocket = null;
      try {
        if (!tlsSocket.destroyed) tlsSocket.destroy();
      } catch { ignoreCleanupError(); }
    }
    if (state.tunnelSocket) {
      const tunnelSocket = state.tunnelSocket;
      state.tunnelSocket = null;
      try {
        if (!tunnelSocket.destroyed) tunnelSocket.destroy();
      } catch { ignoreCleanupError(); }
    }
  };

  const failStream = (
    state: ActiveH2StreamState,
    stage: H2KeepaliveErrorStage,
    code: H2KeepaliveErrorCode,
    extra?: { errnoCode?: string; rstCode?: number; goawayCode?: number },
  ): void => {
    if (state.settled) return;
    state.settled = true;
    streams.delete(state.streamId);
    const closedAt = Date.now();
    const lastChunkAt = state.lastChunkAt;
    const doneSeen = Boolean(state.doneTracker?.hasCompleteDoneEvent() && !state.decompressFailed);
    const stats = cloneStats(state.stats);
    const alreadyPreparedSent = state.preparedSent;
    state.preparedSent = true;
    destroyResources(state, false);
    if (shuttingDown) return;
    if (!alreadyPreparedSent) {
      port.postMessage({
        type: 'prepared',
        streamId: state.streamId,
        ok: false,
        fallback: false,
        alpn: 'none',
        stage,
        code,
        ...(extra?.errnoCode ? { errnoCode: extra.errnoCode } : {}),
      });
      return;
    }
    port.postMessage({
      type: 'stream-error',
      streamId: state.streamId,
      stage,
      code,
      ...(extra?.errnoCode ? { errnoCode: extra.errnoCode } : {}),
      ...(extra?.rstCode !== undefined ? { rstCode: extra.rstCode } : {}),
      ...(extra?.goawayCode !== undefined ? { goawayCode: extra.goawayCode } : {}),
      closedAt,
      lastChunkAt,
      doneSeen,
      stats,
    });
  };

  const resetInactivityTimer = (state: ActiveH2StreamState): void => {
    if (state.settled) return;
    if (state.inactivityTimer) clearTimeout(state.inactivityTimer);
    state.inactivityTimer = setTimeout(() => {
      failStream(state, 'h2_stream', 'h2_stream_inactivity_timeout');
    }, state.streamInactivityTimeoutMs);
    state.inactivityTimer.unref?.();
  };

  const scheduleNextPing = (state: ActiveH2StreamState): void => {
    if (state.settled || !state.dispatched || !state.session || state.session.closed || state.session.destroyed) {
      return;
    }
    if (state.pingIntervalMs <= 0 || state.pingInFlight) return;
    if (state.pingTimer) clearTimeout(state.pingTimer);
    const delayMs = Math.max(0, state.nextPingDueAt - Date.now());
    state.pingTimer = setTimeout(() => {
      state.pingTimer = null;
      if (state.settled || !state.dispatched || !state.session || state.session.closed || state.session.destroyed) {
        return;
      }
      if (state.pingInFlight) return;
      state.pingInFlight = true;
      state.nextPingDueAt = Date.now() + state.pingIntervalMs;
      state.stats.pingSent += 1;
      port.postMessage({ type: 'ping-update', streamId: state.streamId, stats: cloneStats(state.stats) });
      state.pingAckTimer = setTimeout(() => {
        state.pingAckTimer = null;
        state.stats.pingFailed += 1;
        state.sessionFailure = { stage: 'ping', code: 'h2_ping_timeout' };
        failStream(state, 'ping', 'h2_ping_timeout');
      }, state.pingAckTimeoutMs);
      state.pingAckTimer.unref?.();
      try {
        const queued = state.session.ping((err, duration) => {
          state.pingInFlight = false;
          if (state.pingAckTimer) {
            clearTimeout(state.pingAckTimer);
            state.pingAckTimer = null;
          }
          if (state.settled) return;
          if (err) {
            state.stats.pingFailed += 1;
            const errnoCode = extractSafeErrnoCode(err);
            state.sessionFailure = { stage: 'ping', code: 'h2_ping_failed', ...(errnoCode ? { errnoCode } : {}) };
            failStream(state, 'ping', 'h2_ping_failed', ...(errnoCode ? [{ errnoCode }] : []));
            return;
          }
          state.stats.pingAck += 1;
          const rttMs = Math.max(0, Math.round(duration));
          state.stats.pingRttSumMs += rttMs;
          state.stats.pingLastRttMs = rttMs;
          port.postMessage({ type: 'ping-update', streamId: state.streamId, stats: cloneStats(state.stats) });
          scheduleNextPing(state);
        });
        if (!queued) {
          state.pingInFlight = false;
          if (state.pingAckTimer) {
            clearTimeout(state.pingAckTimer);
            state.pingAckTimer = null;
          }
          state.stats.pingFailed += 1;
          state.sessionFailure = { stage: 'ping', code: 'h2_ping_failed' };
          failStream(state, 'ping', 'h2_ping_failed');
        }
      } catch (err) {
        state.pingInFlight = false;
        if (state.pingAckTimer) {
          clearTimeout(state.pingAckTimer);
          state.pingAckTimer = null;
        }
        state.stats.pingFailed += 1;
        const errnoCode = extractSafeErrnoCode(err);
        state.sessionFailure = { stage: 'ping', code: 'h2_ping_failed', ...(errnoCode ? { errnoCode } : {}) };
        failStream(state, 'ping', 'h2_ping_failed', ...(errnoCode ? [{ errnoCode }] : []));
      }
    }, delayMs);
    state.pingTimer.unref?.();
  };

  const maybeResumeH2Stream = (state: ActiveH2StreamState): void => {
    if (
      !state.settled
      && state.h2Stream
      && !state.h2Stream.destroyed
      && state.rxUnackedBytes < state.rxWindowBytes
      && !state.decompressorBackpressured
    ) {
      state.h2Stream.resume();
    }
  };

  const finalizeClosedStream = (state: ActiveH2StreamState, rstCode: number, aborted: boolean): void => {
    if (state.settled) return;
    if (state.sessionFailure) {
      failStream(state, state.sessionFailure.stage, state.sessionFailure.code, {
        ...(state.sessionFailure.errnoCode ? { errnoCode: state.sessionFailure.errnoCode } : {}),
        ...(state.sessionFailure.goawayCode !== undefined ? { goawayCode: state.sessionFailure.goawayCode } : {}),
      });
      return;
    }
    if (rstCode !== http2.constants.NGHTTP2_NO_ERROR) {
      failStream(state, 'h2_stream', 'h2_rst_stream', { rstCode });
      return;
    }
    if (state.streamAborted || aborted) {
      failStream(state, 'h2_stream', 'h2_stream_aborted', { rstCode });
      return;
    }
    if (!state.endFired) {
      failStream(
        state,
        state.goawayCode !== undefined ? 'h2_session' : 'h2_stream',
        state.goawayCode !== undefined ? 'h2_goaway' : 'h2_tls_closed',
        {
          rstCode,
          ...(state.goawayCode !== undefined ? { goawayCode: state.goawayCode } : {}),
        },
      );
      return;
    }
    if (!state.headersSent || state.status < 200 || state.status > 599) {
      failStream(
        state,
        state.goawayCode !== undefined ? 'h2_session' : 'h2_stream',
        state.goawayCode !== undefined ? 'h2_goaway' : 'h2_stream_closed_before_headers',
        {
          rstCode,
          ...(state.goawayCode !== undefined ? { goawayCode: state.goawayCode } : {}),
        },
      );
      return;
    }
    if (state.status >= 200 && state.status < 300) {
      if (state.decompressor && !state.decompressEnded && !state.decompressFailed) {
        return;
      }
      const doneSeen = Boolean(state.doneTracker?.hasCompleteDoneEvent() && !state.decompressFailed);
      if (!doneSeen) {
        failStream(state, 'h2_stream', 'h2_truncated_missing_done', { rstCode });
        return;
      }
    }
    state.settled = true;
    streams.delete(state.streamId);
    const closedAt = Date.now();
    const lastChunkAt = state.lastChunkAt;
    const doneSeen = Boolean(state.doneTracker?.hasCompleteDoneEvent() && !state.decompressFailed);
    const stats = cloneStats(state.stats);
    destroyResources(state, false);
    if (shuttingDown) return;
    port.postMessage({
      type: 'response-end',
      streamId: state.streamId,
      closedAt,
      lastChunkAt,
      doneSeen,
      stats,
    });
  };

  const handlePrepare = async (msg: H2PrepareMessage): Promise<void> => {
    if (shuttingDown) return;
    const state: ActiveH2StreamState = {
      streamId: msg.streamId,
      reqId: msg.reqId,
      hostname: msg.hostname,
      port: msg.port,
      connectTimeoutMs: msg.connectTimeoutMs,
      pingIntervalMs: msg.pingIntervalMs,
      pingAckTimeoutMs: msg.pingAckTimeoutMs,
      streamInactivityTimeoutMs: msg.streamInactivityTimeoutMs,
      rxWindowBytes: msg.rxWindowBytes,
      uploadWindowBytes: msg.uploadWindowBytes,
      abortController: new AbortController(),
      stats: { pingSent: 0, pingAck: 0, pingFailed: 0, pingRttSumMs: 0 },
      connectTimer: null,
      preDispatchTimer: null,
      inactivityTimer: null,
      pingTimer: null,
      pingAckTimer: null,
      pingInFlight: false,
      nextPingDueAt: 0,
      tunnelSocket: null,
      tlsSocket: null,
      session: null,
      h2Stream: null,
      prepared: false,
      preparedSent: false,
      dispatched: false,
      headersSent: false,
      status: 0,
      endFired: false,
      streamAborted: false,
      uploadEnded: false,
      rxUnackedBytes: 0,
      decompressorBackpressured: false,
      lastChunkAt: null,
      doneTracker: null,
      doneNotified: false,
      decompressor: null,
      decompressEnded: false,
      decompressFailed: false,
      goawayCode: undefined,
      sessionFailure: null,
      settled: false,
    };
    streams.set(msg.streamId, state);

    let connectTimedOut = false;
    state.connectTimer = setTimeout(() => {
      connectTimedOut = true;
      state.abortController.abort();
      failStream(
        state,
        msg.outboundProxy ? 'proxy_connect' : 'connect',
        msg.outboundProxy ? 'proxy_connect_timeout' : 'connect_timeout',
      );
    }, msg.connectTimeoutMs);
    state.connectTimer.unref?.();

    let tunnelSocket: Socket | undefined;
    if (msg.outboundProxy) {
      try {
        tunnelSocket = msg.outboundProxy.kind === 'socks5'
          ? await socks5Connect(msg.outboundProxy, msg.hostname, msg.port, {
              timeoutMs: msg.connectTimeoutMs,
              signal: state.abortController.signal,
            })
          : await connectHttpProxyTunnel(msg.outboundProxy, msg.hostname, msg.port, {
              timeoutMs: msg.connectTimeoutMs,
              signal: state.abortController.signal,
            });
      } catch (err) {
        if (state.settled) return;
        const errnoCode = extractSafeErrnoCode(err);
        failStream(
          state,
          'proxy_connect',
          connectTimedOut ? 'proxy_connect_timeout' : 'proxy_connect_failed',
          ...(errnoCode ? [{ errnoCode }] : []),
        );
        return;
      }
      if (state.settled || state.abortController.signal.aborted) {
        tunnelSocket.destroy();
        return;
      }
      state.tunnelSocket = tunnelSocket;
    }

    let tlsSocket: TLSSocket;
    try {
      tlsSocket = await new Promise<TLSSocket>((resolve, reject) => {
        const tlsOptions: ConnectionOptions = {
          ...(tunnelSocket ? { socket: tunnelSocket } : { host: msg.hostname, port: msg.port }),
          ...(isIP(msg.hostname) ? {} : { servername: msg.hostname }),
          ALPNProtocols: ['h2', 'http/1.1'],
          ...(msg.tlsCaPem ? { ca: msg.tlsCaPem } : {}),
        };
        const sock = tls.connect(tlsOptions);
        state.tlsSocket = sock;
        let done = false;
        const onAbort = (): void => {
          if (done) return;
          done = true;
          sock.destroy();
          reject(new Error('tls_aborted'));
        };
        const cleanup = (): void => {
          state.abortController.signal.removeEventListener('abort', onAbort);
          sock.off('secureConnect', onSecureConnect);
          sock.off('error', onError);
          sock.off('close', onClose);
        };
        const onSecureConnect = (): void => {
          if (done) return;
          done = true;
          cleanup();
          resolve(sock);
        };
        const onError = (err: Error): void => {
          if (done) return;
          done = true;
          cleanup();
          reject(err);
        };
        const onClose = (): void => {
          if (done) return;
          done = true;
          cleanup();
          reject(new Error('tls_closed_during_handshake'));
        };
        state.abortController.signal.addEventListener('abort', onAbort, { once: true });
        sock.once('secureConnect', onSecureConnect);
        sock.once('error', onError);
        sock.once('close', onClose);
      });
    } catch (err) {
      if (state.settled) return;
      const errnoCode = extractSafeErrnoCode(err);
      failStream(
        state,
        'tls',
        connectTimedOut ? 'connect_timeout' : 'tls_handshake_failed',
        ...(errnoCode ? [{ errnoCode }] : []),
      );
      return;
    }

    if (state.settled || state.abortController.signal.aborted) {
      destroyResources(state, false);
      return;
    }

    const negotiatedAlpn = typeof tlsSocket.alpnProtocol === 'string' && tlsSocket.alpnProtocol.length > 0
      ? tlsSocket.alpnProtocol
      : 'none';
    if (negotiatedAlpn !== 'h2') {
      state.settled = true;
      state.preparedSent = true;
      streams.delete(state.streamId);
      destroyResources(state, false);
      if (!shuttingDown) {
        port.postMessage({
          type: 'prepared',
          streamId: state.streamId,
          ok: false,
          fallback: true,
          alpn: negotiatedAlpn,
          stage: 'tls',
          code: 'alpn_not_h2',
        });
      }
      return;
    }

    let earlyGoawayCode: number | undefined;
    let session: ClientHttp2Session;
    try {
      session = await new Promise<ClientHttp2Session>((resolve, reject) => {
        const origin = `https://${formatAuthority(msg.hostname, msg.port)}`;
        const clientSession = http2.connect(origin, {
          createConnection: () => tlsSocket,
          maxSessionMemory: 16,
        });
        state.session = clientSession;
        let done = false;
        const onEarlyGoaway = (errorCode: number): void => {
          earlyGoawayCode = errorCode;
        };
        const onAbort = (): void => {
          if (done) return;
          done = true;
          clientSession.destroy();
          reject(new Error('h2_connect_aborted'));
        };
        const cleanup = (): void => {
          state.abortController.signal.removeEventListener('abort', onAbort);
          clientSession.off('connect', onConnect);
          clientSession.off('error', onError);
          clientSession.off('close', onClose);
          clientSession.off('goaway', onEarlyGoaway);
        };
        const onConnect = (): void => {
          if (done) return;
          done = true;
          cleanup();
          resolve(clientSession);
        };
        const onError = (err: Error): void => {
          if (done) return;
          done = true;
          cleanup();
          reject(err);
        };
        const onClose = (): void => {
          if (done) return;
          done = true;
          cleanup();
          reject(new Error('h2_session_closed_before_connect'));
        };
        state.abortController.signal.addEventListener('abort', onAbort, { once: true });
        clientSession.once('goaway', onEarlyGoaway);
        clientSession.once('connect', onConnect);
        clientSession.once('error', onError);
        clientSession.once('close', onClose);
      });
    } catch (err) {
      if (state.settled) return;
      const errnoCode = extractSafeErrnoCode(err);
      failStream(
        state,
        'h2_session',
        connectTimedOut ? 'connect_timeout' : 'h2_session_error',
        ...(errnoCode ? [{ errnoCode }] : []),
      );
      return;
    }

    if (state.settled || state.abortController.signal.aborted) {
      destroyResources(state, false);
      return;
    }

    if (state.connectTimer) {
      clearTimeout(state.connectTimer);
      state.connectTimer = null;
    }

    if (earlyGoawayCode !== undefined) {
      state.goawayCode = earlyGoawayCode;
      state.sessionFailure = { stage: 'h2_session', code: 'h2_goaway', goawayCode: earlyGoawayCode };
      failStream(state, 'h2_session', 'h2_goaway', { goawayCode: earlyGoawayCode });
      return;
    }

    session.on('goaway', (errorCode: number, lastStreamID: number) => {
      if (state.settled) return;
      state.goawayCode = errorCode;
      const activeId = state.h2Stream?.id;
      const mustFailNow =
        !state.dispatched
        || errorCode !== http2.constants.NGHTTP2_NO_ERROR
        || typeof activeId !== 'number'
        || activeId > lastStreamID;
      if (mustFailNow) {
        state.sessionFailure = { stage: 'h2_session', code: 'h2_goaway', goawayCode: errorCode };
        failStream(state, 'h2_session', 'h2_goaway', { goawayCode: errorCode });
      }
    });

    session.on('error', (err: Error) => {
      if (state.settled) return;
      const errnoCode = extractSafeErrnoCode(err);
      state.sessionFailure = {
        stage: 'h2_session',
        code: 'h2_session_error',
        ...(errnoCode ? { errnoCode } : {}),
      };
      failStream(state, 'h2_session', 'h2_session_error', ...(errnoCode ? [{ errnoCode }] : []));
    });

    session.on('close', () => {
      if (state.settled) return;
      if (!state.dispatched) {
        failStream(state, 'h2_session', 'h2_session_closed');
        return;
      }
      if (state.h2Stream && !state.h2Stream.destroyed && state.h2Stream.readableLength > 0) {
        return;
      }
      if (!state.endFired) {
        failStream(
          state,
          'h2_session',
          state.goawayCode !== undefined ? 'h2_goaway' : 'h2_tls_closed',
          ...(state.goawayCode !== undefined ? [{ goawayCode: state.goawayCode }] : []),
        );
      }
    });

    tlsSocket.once('close', () => {
      if (state.settled || state.endFired) return;
      const drainingCleanly = Boolean(
        state.dispatched
        && state.h2Stream
        && state.h2Stream.closed
        && state.h2Stream.rstCode === http2.constants.NGHTTP2_NO_ERROR
        && !state.h2Stream.aborted
        && state.h2Stream.readableLength > 0,
      );
      if (drainingCleanly) return;
      if (!state.sessionFailure) {
        state.sessionFailure = { stage: 'tls', code: 'h2_tls_closed' };
      }
      if (!state.dispatched) {
        failStream(state, 'tls', 'h2_tls_closed');
      }
    });

    state.prepared = true;
    state.preparedSent = true;
    state.preDispatchTimer = setTimeout(() => {
      failStream(state, 'h2_session', 'connect_timeout');
    }, state.connectTimeoutMs);
    state.preDispatchTimer.unref?.();

    port.postMessage({
      type: 'prepared',
      streamId: state.streamId,
      ok: true,
      fallback: false,
      alpn: 'h2',
      uploadWindowBytes: state.uploadWindowBytes,
    });
  };

  const handleDispatch = (msg: H2DispatchMessage): void => {
    const state = streams.get(msg.streamId);
    if (!state) {
      if (!shuttingDown) {
        port.postMessage({
          type: 'stream-error',
          streamId: msg.streamId,
          stage: 'h2_session',
          code: 'h2_session_closed',
          closedAt: Date.now(),
          lastChunkAt: null,
          doneSeen: false,
          stats: { pingSent: 0, pingAck: 0, pingFailed: 0, pingRttSumMs: 0 },
        });
      }
      return;
    }
    if (state.settled || !state.prepared || state.dispatched || !state.session) return;
    if (state.preDispatchTimer) {
      clearTimeout(state.preDispatchTimer);
      state.preDispatchTimer = null;
    }
    if (state.session.closed || state.session.destroyed) {
      state.dispatched = true;
      failStream(state, 'h2_session', 'h2_session_closed');
      return;
    }
    state.dispatched = true;
    resetInactivityTimer(state);
    state.nextPingDueAt = Date.now() + state.pingIntervalMs;
    scheduleNextPing(state);

    const requestHeaders: OutgoingHttpHeaders = {
      ':method': msg.method,
      ':scheme': 'https',
      ':authority': msg.authority,
      ':path': msg.path,
      ...sanitizeH2RequestHeaders(msg.headers, msg.bodyLength),
    };

    let h2Stream: ClientHttp2Stream;
    try {
      h2Stream = state.session.request(requestHeaders, {
        endStream: msg.bodyLength === 0,
      });
    } catch (err) {
      const errnoCode = extractSafeErrnoCode(err);
      failStream(state, 'h2_stream', 'h2_stream_error', ...(errnoCode ? [{ errnoCode }] : []));
      return;
    }
    state.h2Stream = h2Stream;
    if (msg.bodyLength === 0) {
      state.uploadEnded = true;
    }

    let closedSnapshot: { rstCode: number; aborted: boolean } | null = null;

    const notifyDoneSeenIfReady = (): void => {
      if (state.settled || state.doneNotified || state.decompressFailed) return;
      if (state.doneTracker?.hasCompleteDoneEvent()) {
        state.doneNotified = true;
        if (!shuttingDown) {
          port.postMessage({ type: 'done-seen', streamId: state.streamId });
        }
      }
    };

    h2Stream.on('response', (rawHeaders) => {
      if (state.settled) return;
      resetInactivityTimer(state);
      const { status, headers } = stripH2PseudoHeaders(
        rawHeaders as Readonly<Record<string, string | string[] | number | undefined>>,
      );
      if (status >= 100 && status < 200) return;
      if (status < 200 || status > 599) {
        failStream(state, 'h2_stream', 'h2_invalid_response');
        return;
      }
      state.status = status;
      state.headersSent = true;
      if (status >= 200 && status < 300) {
        const tracker = createChatSseDoneTracker();
        state.doneTracker = tracker;
        const encodingHeader = headers['content-encoding'];
        const encoding = Array.isArray(encodingHeader) ? encodingHeader.join(',') : (encodingHeader ?? '');
        state.decompressor = createResponseDecompressor(
          encoding,
          tracker,
          notifyDoneSeenIfReady,
          () => {
            state.decompressFailed = true;
            state.decompressorBackpressured = false;
            if (!state.settled) {
              failStream(state, 'h2_stream', 'h2_invalid_response');
            }
          },
          () => {
            state.decompressEnded = true;
            state.decompressorBackpressured = false;
            if (closedSnapshot && !state.settled) {
              finalizeClosedStream(state, closedSnapshot.rstCode, closedSnapshot.aborted);
            }
          },
          () => {
            state.decompressorBackpressured = false;
            maybeResumeH2Stream(state);
          },
        );
        if (state.settled) return;
      } else if (status >= 400 && !state.uploadEnded && !h2Stream.writableEnded && !h2Stream.destroyed) {
        state.uploadEnded = true;
        try { h2Stream.end(); } catch { ignoreCleanupError(); }
      }
      port.postMessage({
        type: 'response-headers',
        streamId: state.streamId,
        status,
        headers,
        receivedAt: Date.now(),
      });
    });

    h2Stream.on('data', (chunk: Buffer) => {
      if (state.settled) return;
      resetInactivityTimer(state);
      const now = Date.now();
      state.lastChunkAt = now;
      if (state.doneTracker && !state.decompressFailed) {
        if (state.decompressor) {
          const decOk = state.decompressor.write(chunk);
          if (state.settled) return;
          if (!decOk) {
            state.decompressorBackpressured = true;
            h2Stream.pause();
          }
        } else {
          state.doneTracker.push(chunk);
          notifyDoneSeenIfReady();
        }
      }
      if (state.settled) return;
      state.rxUnackedBytes += chunk.byteLength;
      if (state.rxUnackedBytes >= state.rxWindowBytes) {
        h2Stream.pause();
      }
      port.postMessage({
        type: 'response-data',
        streamId: state.streamId,
        chunk: copyToStandaloneUint8Array(chunk),
        receivedAt: now,
      });
    });

    h2Stream.on('end', () => {
      if (state.settled) return;
      state.endFired = true;
      if (state.decompressor && !state.decompressFailed) {
        state.decompressor.end();
      } else if (state.doneTracker) {
        state.doneTracker.finish();
      }
      if (!state.uploadEnded && !h2Stream.writableEnded && !h2Stream.destroyed) {
        state.uploadEnded = true;
        try { h2Stream.end(); } catch { ignoreCleanupError(); }
      }
      if (h2Stream.closed) {
        closedSnapshot = { rstCode: h2Stream.rstCode, aborted: h2Stream.aborted };
        finalizeClosedStream(state, h2Stream.rstCode, h2Stream.aborted);
      }
    });

    h2Stream.on('aborted', () => {
      state.streamAborted = true;
    });

    h2Stream.on('error', (err: Error) => {
      if (state.settled) return;
      const errnoCode = extractSafeErrnoCode(err);
      const isRst = h2Stream.rstCode !== http2.constants.NGHTTP2_NO_ERROR
        || errnoCode === 'ERR_HTTP2_STREAM_CANCEL'
        || errnoCode === 'ERR_HTTP2_STREAM_ERROR';
      failStream(state, 'h2_stream', isRst ? 'h2_rst_stream' : 'h2_stream_error', {
        ...(errnoCode ? { errnoCode } : {}),
        ...(isRst ? { rstCode: h2Stream.rstCode } : {}),
      });
    });

    h2Stream.on('close', () => {
      closedSnapshot = { rstCode: h2Stream.rstCode, aborted: h2Stream.aborted };
      finalizeClosedStream(state, h2Stream.rstCode, h2Stream.aborted);
    });
  };

  const handleUploadChunk = (streamId: number, chunk: Uint8Array, end: boolean): void => {
    const state = streams.get(streamId);
    if (!state || state.settled || !state.h2Stream || state.uploadEnded) return;
    const h2Stream = state.h2Stream;
    if (h2Stream.destroyed || h2Stream.writableEnded) return;
    const buf = toBufferView(chunk);
    const bytes = buf.byteLength;
    if (end) {
      state.uploadEnded = true;
      h2Stream.end(buf);
      return;
    }
    const ok = h2Stream.write(buf);
    if (ok) {
      if (!state.settled && !shuttingDown) {
        port.postMessage({ type: 'upload-credit', streamId, bytes });
      }
      return;
    }
    h2Stream.once('drain', () => {
      if (!state.settled && !shuttingDown && !state.uploadEnded) {
        port.postMessage({ type: 'upload-credit', streamId, bytes });
      }
    });
  };

  const handleUploadEnd = (streamId: number): void => {
    const state = streams.get(streamId);
    if (!state || state.settled || !state.h2Stream || state.uploadEnded) return;
    state.uploadEnded = true;
    if (!state.h2Stream.destroyed && !state.h2Stream.writableEnded) {
      state.h2Stream.end();
    }
  };

  const handleRxAck = (streamId: number, bytes: number): void => {
    const state = streams.get(streamId);
    if (!state || state.settled || !state.h2Stream) return;
    state.rxUnackedBytes = Math.max(0, state.rxUnackedBytes - bytes);
    maybeResumeH2Stream(state);
  };

  const handleCancel = (streamId: number): void => {
    const state = streams.get(streamId);
    if (!state || state.settled) return;
    state.settled = true;
    streams.delete(streamId);
    destroyResources(state, true);
  };

  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    for (const state of Array.from(streams.values())) {
      state.settled = true;
      destroyResources(state, true);
    }
    streams.clear();
    options?.onShutdown?.();
  };

  const startWatchdog = (intervalMs: number): void => {
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
    watchdogTimer = setInterval(() => {
      if (!checkAlive(watchedParentPid)) {
        shutdown();
      }
    }, intervalMs);
    watchdogTimer.unref?.();
  };

  if (options?.parentWatchdogMs !== undefined) {
    startWatchdog(options.parentWatchdogMs);
  }

  const handleMessage = (raw: unknown): void => {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as H2ParentToWorkerMessage;
    switch (msg.type) {
      case 'configure':
        if (typeof msg.parentPid === 'number' && Number.isInteger(msg.parentPid) && msg.parentPid > 0) {
          watchedParentPid = msg.parentPid;
        }
        if (typeof msg.parentWatchdogMs === 'number') {
          startWatchdog(msg.parentWatchdogMs);
        }
        return;
      case 'prepare':
        void handlePrepare(msg);
        return;
      case 'dispatch':
        handleDispatch(msg);
        return;
      case 'upload-chunk':
        handleUploadChunk(msg.streamId, msg.chunk, msg.end);
        return;
      case 'upload-end':
        handleUploadEnd(msg.streamId);
        return;
      case 'rx-ack':
        handleRxAck(msg.streamId, msg.bytes);
        return;
      case 'cancel':
        handleCancel(msg.streamId);
        return;
      case 'shutdown':
        shutdown();
        return;
    }
  };

  port.onMessage(handleMessage);
  port.onClose?.(() => shutdown());

  return { handleMessage, shutdown };
}

interface ElectronParentPortLike {
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  postMessage(message: unknown): void;
}

export function startH2KeepaliveWorkerProcess(): boolean {
  const electronPort = (process as unknown as { parentPort?: ElectronParentPortLike }).parentPort;
  if (electronPort) {
    const port: H2WorkerPort = {
      onMessage(handler) {
        electronPort.on('message', (event) => handler(event.data));
      },
      onClose(handler) {
        electronPort.on('close', handler);
      },
      postMessage(message) {
        electronPort.postMessage(message);
      },
    };
    createH2KeepaliveWorkerController(port, {
      parentWatchdogMs: DEFAULT_H2_PARENT_WATCHDOG_MS,
      onShutdown: () => process.exit(0),
    });
    return true;
  }

  if (typeof process.send === 'function' && process.env[H2_KEEPALIVE_WORKER_ENV_KEY] === '1') {
    const send = process.send.bind(process);
    const port: H2WorkerPort = {
      onMessage(handler) {
        process.on('message', (data) => handler(data));
      },
      onClose(handler) {
        process.on('disconnect', handler);
      },
      postMessage(message) {
        if (process.connected) {
          send(message);
        }
      },
    };
    createH2KeepaliveWorkerController(port, {
      parentWatchdogMs: DEFAULT_H2_PARENT_WATCHDOG_MS,
      onShutdown: () => process.exit(0),
    });
    return true;
  }

  return false;
}
