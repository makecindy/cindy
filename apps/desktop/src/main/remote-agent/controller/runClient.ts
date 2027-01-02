import { setTimeout as delayFor } from 'node:timers/promises';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

import { noteRemoteCapacityRejection } from './connectionPool.js';

import {
  noteRemoteSendFailure, observeSendDiagnostic, recordSendDiagnostic, remoteSendFailureOf, sendDiagnosticTime, type SendInvokeTimeoutStage, type RemoteSendHop,
} from '../sendDiagnostics';

import {
  DeviceLinkError,
  isLegacyRemoteChannelDenial,
  REMOTE_AGENT_CHANNEL,
  REMOTE_AGENT_INVOKE_TIMEOUT_MS,
  REMOTE_AGENT_MAX_INLINE_PAYLOAD_CHARS,
  REMOTE_AGENT_MAX_PAYLOAD_BYTES,
  REMOTE_AGENT_MAX_UPLOAD_CHUNKS,
  REMOTE_AGENT_PLUGIN_ENGINE_KIND,
  REMOTE_AGENT_UPLOAD_CHUNK_BYTES,
  parseRemoteAgentCaps,
  parseRemoteAgentStreamItem,
  shortDeviceRef,
  type RemoteAgentWalkApproval,
  type RemoteAgentCaps,
  type RemoteAgentErrorInfo,
  type RemoteAgentEngineKind,
  type RemoteAgentMethod,
  type RemoteAgentPayload,
  type RemoteAgentPushFrame,
  type RemoteAgentReply,
  type RemoteAgentReverseRequest,
  type RemoteAgentStreamItem,
  type RemoteAgentTeardownReason,
} from '@cindy/device-link';

import { readRemoteAgentErrorInfo } from '../remoteError.js';
import { LineSplitter } from '../eventLog';
import { openPayloadFieldBytes, remoteAgentStartupTiming, type StartupPayloadStats } from '../startupTiming';
import { isRetryableLinkError, RemoteAgentPoller, type PolledRun, type RemoteAgentInvoke } from './poller';
import { isDeliveryBackpressure, RemoteAgentDeliveryGate } from './deliveryPressure';
import type { PushTiming } from './pushTiming';
import { currentScheduledModelDispatch } from './scheduledModelDispatch';
import { MAX_REMOTE_READ_PARTIAL_BYTES, type RemoteRunReadPosition } from './readRecovery';

export { isRetryableLinkError, RemoteAgentPoller, type RemoteAgentInvoke } from './poller';

const gzipAsync = promisify(gzip);

const INLINE_PAYLOAD_BYTES = 64 * 1024;
const PREFERRED_UPLOAD_CHUNK_BYTES = 64 * 1024;
const UPLOAD_SLOTS_PER_PEER = 4;
const REPLY_SLOTS_PER_PEER = 6;
const UPLOAD_WINDOW_START = 2;
const UPLOAD_SLOW_CHUNK_MS = 10_000;
const UPLOAD_CHUNK_RETRIES = 2;
const UPLOAD_RETRY_BASE_MS = 500;

class PeerSlots {
  private used = 0;
  private readonly waiting = new Set<() => void>();

  constructor(private readonly limit: number) {}

  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.used < this.limit) {
      this.used += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        if (!this.waiting.delete(grant)) return;
        signal?.removeEventListener('abort', onAbort);
        reject(signal?.reason);
      };
      const grant = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      this.waiting.add(grant);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  release(): void {
    const next = this.waiting.values().next().value;
    if (next) {
      this.waiting.delete(next);
      next();
    } else {
      this.used -= 1;
    }
  }
}
const uploadSlots = new WeakMap<RemoteAgentPoller, PeerSlots>();
const replySlots = new WeakMap<RemoteAgentPoller, PeerSlots>();

const MAX_LINE_BYTES = 64 * 1024 * 1024;
const CLOSE_DRAIN_MS = 5_000;
const MAX_REPLY_DELIVER_ATTEMPTS = 30;
const MAX_PUSH_DELIVER_ATTEMPTS = 30;
const deliveryGates = new WeakMap<RemoteAgentPoller, RemoteAgentDeliveryGate>();
const bulkDeliveryGates = new WeakMap<RemoteAgentPoller, RemoteAgentDeliveryGate>();

export class RemoteAgentRemoteError extends Error {
  readonly info: RemoteAgentErrorInfo;
  readonly code?: 'UNSUPPORTED_CAPABILITY';
  readonly capability?: 'manualCompact';

  constructor(raw: RemoteAgentErrorInfo, readonly phase?: 'start') {
    const info = readRemoteAgentErrorInfo(raw);
    super(info.message || info.code);
    this.info = info;
    this.name = info.name ?? 'RemoteAgentRemoteError';
    if (info.code === 'UNSUPPORTED_CAPABILITY') this.code = info.code;
    if (info.code === 'UNSUPPORTED_CAPABILITY' && info.name === 'NotSupportedError'
      && info.message.startsWith("Capability 'manualCompact' not supported")) {
      this.capability = 'manualCompact';
    }
  }
}

export interface RemoteAgentRunHandlers {
  onEvent(event: unknown): void;
  onState(state: Record<string, unknown>): void;
  onRequest(request: RemoteAgentReverseRequest, signal: AbortSignal): Promise<RemoteAgentReply>;
  onWs(item: Extract<RemoteAgentStreamItem, { t: 'ws' }>): void;
  onRemoteClosed?(item: Extract<RemoteAgentStreamItem, { t: 'closed' }>): void;
  onClosed(reason: string, error?: RemoteAgentErrorInfo, idleReclaimed?: boolean): void;
  holdsRemote?(): boolean;
  walkApproval?(): RemoteAgentWalkApproval | undefined;
  onSend?(): Promise<void> | undefined;
  isSendCurrent?(): boolean;
  onReadInterrupted?(position: RemoteRunReadPosition): boolean;
  onReadRestored?(): void;
  recoverAuthorization?(options?: { force?: boolean }): Promise<void>;
  canRecoverAuthorization?(): boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isUnwrittenBackpressure(error: unknown): boolean {
  const transport = error instanceof DeviceLinkError ? error : error instanceof Error ? error.cause : undefined;
  return transport instanceof DeviceLinkError && transport.code === 'BACKPRESSURE' && transport.inFlight === false;
}

const unwrittenRemoteInputs = new WeakSet<Error>();
const refusedRemoteRequests = new WeakSet<Error>();
const lostRemoteSends = new WeakSet<Error>();

export interface RemoteSendReceipt {
  written?: boolean;
  mayBeWritten?: boolean;
  answered?: boolean;
  finished?: boolean;
}

export function remoteSendErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z_]{0,63}$/.test(code) ? code : 'unknown';
}

export function isLostRemoteSend(error: unknown): boolean {
  return error instanceof Error && lostRemoteSends.has(error);
}

export function isUndispatchedRemoteInput(error: unknown): boolean {
  return error instanceof RemoteAgentRemoteError ? error.info.code === 'TURN_DISPATCH_REJECTED'
    : error instanceof Error && unwrittenRemoteInputs.has(error);
}

function isInvokeResultTimeout(error: unknown): error is Error {
  if (!(error instanceof Error) || error.name === 'AbortError') return false;
  const transport = error instanceof DeviceLinkError ? error : error.cause;
  if (transport instanceof DeviceLinkError && transport.inFlight === false) return false;
  const code = (error as { code?: unknown }).code;
  return code === 'INVOKE_TIMEOUT'
    || ((code === undefined || code === 'IPC_ERROR')
      && /^(?:\[REMOTE_AGENT_TIMEOUT\] )?\[INVOKE_TIMEOUT\]/.test(error.message));
}

async function waitForStreamResult<T>(result: Promise<T>, timeout: Error, signal?: AbortSignal): Promise<T> {
  const deadline = Promise.withResolvers<never>();
  const stopWaiting = () => deadline.reject(timeout);
  const timer = setTimeout(stopWaiting, REMOTE_AGENT_INVOKE_TIMEOUT_MS);
  if (signal?.aborted) stopWaiting();
  else signal?.addEventListener('abort', stopWaiting, { once: true });
  try {
    return await Promise.race([result, deadline.promise]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stopWaiting);
  }
}

export class RemoteAgentRunClient implements PolledRun {
  private closed = false;
  private registered = false;
  private readonly drained: Promise<void>;
  private markDrained!: () => void;
  private pushSeq = 0;
  private sendGeneration = 0;
  private modelGeneration = 0;
  private pushing = 0;
  private answering = 0;
  private readonly pendingCalls = new Map<string, {
    resolve(value: unknown): void;
    reject(error: Error): void;
    onResult(): void;
    observeResult?(ok: boolean): void;
  }>();
  private started: {
    resolve(handle: Record<string, unknown>): void;
    reject(error: Error): void;
    replied?: Map<string, AbortController>;
  } | null = null;
  private readonly splitter = new LineSplitter(MAX_LINE_BYTES);
  private readonly inflight = new Map<string, AbortController>();
  private readonly deliveryAbort = new AbortController();
  private readonly deliveryGate: RemoteAgentDeliveryGate;
  private readonly bulkDeliveryGate: RemoteAgentDeliveryGate;

  private readonly invoke: RemoteAgentInvoke;

  constructor(
    readonly runId: string,
    private readonly poller: RemoteAgentPoller,
    private readonly handlers: RemoteAgentRunHandlers,
    private readonly newId: () => string,
    private readonly log?: {
      debug?(message: string, meta?: Record<string, unknown>): void;
      warn(message: string, meta?: Record<string, unknown>): void;
    },
    private readonly sendDiagnosticHop?: RemoteSendHop,
  ) {
    this.invoke = poller.invoke;
    let gate = deliveryGates.get(poller);
    if (!gate) { gate = new RemoteAgentDeliveryGate(); deliveryGates.set(poller, gate); }
    this.deliveryGate = gate;
    let bulkGate = bulkDeliveryGates.get(poller);
    if (!bulkGate) { bulkGate = new RemoteAgentDeliveryGate(); bulkDeliveryGates.set(poller, bulkGate); }
    this.bulkDeliveryGate = bulkGate;
    this.drained = new Promise<void>((resolve) => {
      this.markDrained = resolve;
    });
  }

  onReadInterrupted(cursor: number): boolean {
    if (this.closed || !this.handlers.onReadInterrupted) return false;
    const prefix = this.splitter.copyBufferedBytes(MAX_REMOTE_READ_PARTIAL_BYTES);
    const partialLine = prefix === null ? null : prefix.length ? prefix.toString('base64') : undefined;
    return this.handlers.onReadInterrupted({ cursor, ...(partialLine === undefined ? {} : { partialLine }) });
  }

  onReadRestored(): void {
    this.handlers.onReadRestored?.();
  }

  async recoverAuthorization(options?: { force?: boolean }): Promise<void> {
    if (!this.closed) await this.handlers.recoverAuthorization?.(options);
  }

  canRecoverAuthorization(): boolean {
    return !this.closed && (this.handlers.canRecoverAuthorization?.() ?? Boolean(this.handlers.recoverAuthorization));
  }

  static async caps(invoke: RemoteAgentInvoke): Promise<RemoteAgentCaps> {
    return parseRemoteAgentCaps(await invoke([{ op: 'caps' }]));
  }

  async payload(
    value: unknown,
    uploadId = this.newId(),
    requireActive?: () => void,
    invoke: RemoteAgentInvoke = this.invoke,
    onPrepared?: (size: { uploadBytes: number; chunks: number }) => void,
  ): Promise<RemoteAgentPayload> {
    const requireOpen = () => {
      if (this.closed) throw new Error('[REMOTE_AGENT_EXPIRED] The task has ended on this computer.');
      requireActive?.();
    };
    requireOpen();
    const text = JSON.stringify(value ?? null);
    if (text.length <= REMOTE_AGENT_MAX_INLINE_PAYLOAD_CHARS && Buffer.byteLength(text, 'utf8') <= INLINE_PAYLOAD_BYTES) {
      const json: unknown = JSON.parse(text);
      onPrepared?.({ uploadBytes: 0, chunks: 0 });
      return { json };
    }
    const gz = await gzipAsync(Buffer.from(text, 'utf8'));
    requireOpen();
    if (gz.length > REMOTE_AGENT_MAX_PAYLOAD_BYTES) throw new Error('The request is too large to send to the other computer.');
    const chunkBytes = Math.min(REMOTE_AGENT_UPLOAD_CHUNK_BYTES,
      Math.max(PREFERRED_UPLOAD_CHUNK_BYTES, Math.ceil(gz.length / REMOTE_AGENT_MAX_UPLOAD_CHUNKS)));
    const chunks = Math.max(1, Math.ceil(gz.length / chunkBytes));
    onPrepared?.({ uploadBytes: gz.length, chunks });
    await this.uploadChunks(chunks, (index) => gz.subarray(index * chunkBytes, (index + 1) * chunkBytes).toString('base64'),
      uploadId, requireOpen, invoke);
    requireOpen();
    return { uploadId, chunks, bytes: gz.length };
  }

  private async uploadChunks(chunks: number, chunk: (index: number) => string, uploadId: string,
    requireOpen: () => void, invoke: RemoteAgentInvoke): Promise<void> {
    let slots = uploadSlots.get(this.poller);
    if (!slots) { slots = new PeerSlots(UPLOAD_SLOTS_PER_PEER); uploadSlots.set(this.poller, slots); }
    let window = Math.min(UPLOAD_WINDOW_START, chunks);
    let failure: { error: unknown } | null = null;
    const running = new Set<Promise<void>>();
    const send = async (index: number): Promise<void> => {
      const data = chunk(index);
      for (let attempt = 0; ; attempt += 1) {
        const startedAt = performance.now();
        try {
          await invoke([{ op: 'upload', uploadId, index, data }]);
          window = performance.now() - startedAt > UPLOAD_SLOW_CHUNK_MS
            ? Math.max(1, Math.floor(window / 2))
            : Math.min(UPLOAD_SLOTS_PER_PEER, window + 1);
          return;
        } catch (error) {
          this.recordInvokeTimeout(error, 'upload-invoke-timeout', () => ({ uploadRef: uploadId.slice(0, 8), chunkIndex: index, attempt: attempt + 1 }));
          if (attempt >= UPLOAD_CHUNK_RETRIES || failure || this.closed || !isRetryableLinkError(error)) throw error;
          window = 1;
          await sleep(UPLOAD_RETRY_BASE_MS * 2 ** attempt);
          if (failure) throw error;
          requireOpen();
        }
      }
    };
    try {
      for (let index = 0; index < chunks && !failure; index += 1) {
        while (running.size >= window && !failure) await Promise.race(running);
        if (failure) break;
        requireOpen();
        await slots.acquire();
        if (failure) { slots.release(); break; }
        try { requireOpen(); } catch (error) { slots.release(); throw error; }
        const task = send(index)
          .catch((error) => { failure ??= { error }; })
          .finally(() => { slots!.release(); running.delete(task); });
        running.add(task);
      }
    } finally {
      await Promise.allSettled(running);
    }
    if (failure) throw (failure as { error: unknown }).error;
  }

  async open(agentKind: RemoteAgentEngineKind, openPayload: unknown, requireActive?: () => void,
    onOpenRequest?: () => void, checkAuthorityBeforeWrite = false,
    writeGuard?: { signal: AbortSignal; assertCurrent(): void }): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error('[REMOTE_AGENT_EXPIRED] The task has ended on this computer.');
    requireActive?.();
    const sessionId =
      openPayload &&
      typeof openPayload === 'object' &&
      'sessionId' in openPayload &&
      typeof openPayload.sessionId === 'string'
        ? openPayload.sessionId
        : undefined;
    const timing = remoteAgentStartupTiming(this.log, {
      side: 'transport',
      kind: agentKind,
      sessionId,
      runId: this.runId,
    });
    let status: 'ok' | 'failed' = 'failed';
    let payloadStats: StartupPayloadStats | undefined;
    const invoke = checkAuthorityBeforeWrite && requireActive
      ? (args: unknown[]) => this.invoke(args, {
        preSend: requireActive,
        ...(writeGuard ? { cancelBeforeWrite: writeGuard.signal } : {}),
      })
      : this.invoke;
    try {
      const payload = await timing.measure('payload-upload', () =>
        this.payload(openPayload, this.newId(), requireActive, invoke, (size) => {
          payloadStats = size;
        }),
      );
      if (this.closed) throw new Error('[REMOTE_AGENT_EXPIRED] The task has ended on this computer.');
      requireActive?.();
      const started = new Promise<Record<string, unknown>>((resolve, reject) => {
        this.started = {
          resolve,
          reject,
          ...(agentKind === REMOTE_AGENT_PLUGIN_ENGINE_KIND ? { replied: new Map() } : {}),
        };
      });
      void started.catch(() => undefined);
      try {
        await timing.measure('open-request', () => {
          onOpenRequest?.();
          const args = [{ op: 'open', runId: this.runId, agentKind, payload }];
          if (!writeGuard) return invoke(args);
          let written = false;
          return this.invoke(args, {
            preSend: requireActive,
            cancelBeforeWrite: writeGuard.signal,
            beforeDispatch: () => { if (!written) writeGuard.assertCurrent(); },
            onRequestWritten: () => { written = true; },
          });
        });
      } catch (error) {
        this.started = null;
        this.recordInvokeTimeout(error, 'open-invoke-timeout');
        throw error;
      }
      if (this.closed) {
        await this.invoke([{ op: 'close', runId: this.runId, mode: 'close', reason: 'navigation' }]).catch(() => undefined);
        throw new Error('[REMOTE_AGENT_EXPIRED] The task has ended on this computer.');
      }
      this.registered = true;
      this.poller.register(this);
      const result = await timing.measure('session-ready', () => started);
      status = 'ok';
      return result;
    } finally {
      const diagnostics = this.log?.debug
        ? { ...payloadStats, fieldBytes: openPayloadFieldBytes(openPayload) }
        : undefined;
      timing.finish(status, undefined, diagnostics);
    }
  }

  call(method: RemoteAgentMethod, args: unknown[], assertScheduledModelCurrent?: () => void): Promise<unknown> {
    return this.callWithId(this.newId(), method, args, undefined, undefined, assertScheduledModelCurrent);
  }

  async callWithId(callId: string, method: RemoteAgentMethod, args: unknown[], signal?: AbortSignal,
    onDispatch?: () => void, assertScheduledModelCurrent?: () => void, cancelBeforeWrite = false,
    onRequestWritten?: () => void, authorizeDispatch?: () => Promise<void>, tracked?: RemoteSendReceipt): Promise<unknown> {
    if (this.closed) throw new Error('[REMOTE_AGENT_EXPIRED] The task has ended on the other computer.');
    if (method === 'abort' || method === 'requestGracefulStop') this.sendGeneration += 1;
    if (method === 'setModel') this.modelGeneration += 1;
    const modelGeneration = this.modelGeneration;
    const generation = this.sendGeneration;
    const requireActive = () => {
      if (this.closed) throw new Error('[REMOTE_AGENT_EXPIRED] The task has ended on this computer.');
      if (signal?.aborted || ((method === 'send' || method === 'steer') && generation !== this.sendGeneration)) {
        throw new DOMException('The message was cancelled before delivery to the other computer.', 'AbortError');
      }
      if (method === 'setModel' && assertScheduledModelCurrent) {
        if (generation !== this.sendGeneration || modelGeneration !== this.modelGeneration) {
          throw new DOMException('Model selection superseded', 'AbortError');
        }
        assertScheduledModelCurrent();
      }
    };
    const sendMethod = method === 'send' || method === 'steer' ? method : undefined;
    const hop = sendMethod ? this.sendDiagnosticHop : undefined;
    const startedAt = hop ? sendDiagnosticTime() : undefined;
    const receipt = tracked ?? {};
    let requestWritten = false;
    let receiptMissing = false;
    let resultArrived = false;
    let receivedResult: boolean | undefined;
    const recordResult = (ok: boolean) => {
      if (!hop) return;
      recordSendDiagnostic('result received without invoke receipt', hop, () => ({
        hop, runRef: this.runId.slice(0, 8), callRef: callId.slice(0, 8), outcome: ok ? 'ok' : 'error',
        elapsedMs: startedAt === undefined ? undefined : Math.round(performance.now() - startedAt),
      }));
    };
    const result = new Promise<unknown>((resolve, reject) => {
      this.pendingCalls.set(callId, { resolve, reject, onResult: () => {
        resultArrived = true;
        receipt.answered = true;
      }, ...(hop && {
        observeResult: (ok: boolean) => {
          receivedResult = ok;
          if (receiptMissing) recordResult(ok);
        },
      }) });
    });
    void result.catch(() => undefined);
    try {
      const payload = await this.payload(args, this.newId(), requireActive);
      if (authorizeDispatch) await authorizeDispatch();
      requireActive();
      const schedule = method === 'setModel' ? currentScheduledModelDispatch() : undefined;
      const retrySignal = schedule?.signal && signal
        ? AbortSignal.any([schedule.signal, signal])
        : schedule?.signal ?? signal;
      const compactPreSend = method === 'compactSession' && onDispatch ? () => {
        requireActive();
        onDispatch();
      } : undefined;
      const dispatch = (retry: boolean) => this.invoke([{ op: 'call', runId: this.runId, callId, method, payload }], {
        ...(sendMethod || onRequestWritten ? { onRequestWritten: () => {
          requestWritten = true;
          receipt.written = true;
          onRequestWritten?.();
        } } : {}),
        ...(tracked && { onWriteUncertain: (uncertain: boolean) => { receipt.mayBeWritten = uncertain; } }),
        ...(compactPreSend && { preSend: compactPreSend }),
        ...((retry || cancelBeforeWrite) && retrySignal ? { cancelBeforeWrite: retrySignal } : {}),
        ...(assertScheduledModelCurrent && method === 'setModel' ? {
          assertScheduledModelCurrent: requireActive,
          ...(schedule ? { skipScheduledModelRetry: true as const } : {}),
        } : {}),
        beforeDispatch: () => {
          requireActive();
          if (method === 'send' && this.handlers.isSendCurrent?.() === false) {
            throw new DOMException('The remote task connection changed before delivery.', 'AbortError');
          }
          schedule?.signal?.throwIfAborted();
          schedule?.assertCurrent?.();
          if (retry && generation !== this.sendGeneration) {
            throw new DOMException('The scheduled model selection was stopped.', 'AbortError');
          }
          onDispatch?.();
        },
      });
      const delivery = async () => {
        try {
          await dispatch(false);
        } catch (error) {
          if (!schedule || !retrySignal || !isUnwrittenBackpressure(error)) throw error;
          await delayFor(500, undefined, { signal: retrySignal });
          requireActive();
          await dispatch(true);
        }
      };
      if (method === 'send') {
        const authorization = this.handlers.onSend?.();
        if (authorization) {
          const timeout = new AbortController();
          const waitSignal = AbortSignal.any([
            timeout.signal, this.deliveryAbort.signal, ...(signal ? [signal] : []),
          ]);
          try {
            await Promise.race([authorization.catch(() => undefined), delayFor(350, undefined, { signal: waitSignal })]);
          } catch (error) {
            if (!waitSignal.aborted) throw error;
          } finally {
            timeout.abort();
          }
        }
        requireActive();
        if (this.handlers.isSendCurrent?.() === false) {
          throw new DOMException('The remote task connection changed before delivery.', 'AbortError');
        }
      }
      const delivered = delivery();
      try {
        await delivered;
      } catch (error) {
        if (!isInvokeResultTimeout(error)) {
          if (!tracked || !resultArrived || signal?.aborted) throw error;
          this.log?.warn('remote agent: request failed after its result arrived', {
            runRef: this.runId.slice(0, 8), code: remoteSendErrorCode(error),
          });
          return await result;
        }
        receiptMissing = true;
        const outcome = waitForStreamResult(result, error, signal);
        if (hop) {
          this.recordInvokeTimeout(error, sendMethod === 'steer' ? 'steer-invoke-timeout' : 'send-invoke-timeout', () => ({
            callRef: callId.slice(0, 8),
          }));
          if (receivedResult !== undefined) recordResult(receivedResult);
        }
        return await outcome;
      }
      requestWritten = true;
      receipt.written = true;
      return await result;
    } catch (error) {
      if (sendMethod && error instanceof Error) {
        if (requestWritten || receiptMissing) unwrittenRemoteInputs.delete(error);
        else unwrittenRemoteInputs.add(error);
        if (refusedRemoteRequests.has(error)) receipt.answered = true;
        if (method === 'send' && (receipt.written || receipt.mayBeWritten) && !receipt.answered) lostRemoteSends.add(error);
      }
      throw error;
    } finally {
      this.pendingCalls.delete(callId);
    }
  }

  private recordInvokeTimeout(error: unknown, stage: SendInvokeTimeoutStage,
    info?: () => { callRef?: string; uploadRef?: string; requestRef?: string; chunkIndex?: number; attempt?: number; pushSeq?: number },
  ): void {
    observeSendDiagnostic(() => {
      const hop = this.sendDiagnosticHop;
      if (!hop || !isInvokeResultTimeout(error)) return;
      const fields = {
        ...info?.(), hop, stage, runRef: this.runId.slice(0, 8),
        firstWrite: error.message.includes('after first socket write') ? 'observed' : 'unknown',
      } as const;
      noteRemoteSendFailure(error, fields);
      recordSendDiagnostic('invoke timeout', `${hop}:${stage}`, () => fields);
    });
  }

  async push(frames: RemoteAgentPushFrame[], timing?: PushTiming): Promise<void> {
    if (this.closed || frames.length === 0) return;
    this.pushSeq += 1;
    const seq = this.pushSeq;
    let delay = 500;
    this.pushing += 1;
    try {
      for (let attempt = 1; ; attempt += 1) {
        if (this.closed) return;
        try {
          const observation = timing?.beginAttempt();
          try {
            await this.deliveryGate.invoke(() => {
              const args = [{ op: 'push', runId: this.runId, seq, frames, ...(this.holdsRemote() ? { hold: true } : {}) }];
              return observation ? this.invoke(args, observation.enter()) : this.invoke(args);
            }, this.deliveryAbort.signal);
          } finally {
            observation?.finish();
          }
          return;
        } catch (error) {
          this.recordInvokeTimeout(error, 'push-invoke-timeout', () => ({ pushSeq: seq, attempt }));
          if (this.closed) return;
          const retryable = isRetryableLinkError(error) && attempt < MAX_PUSH_DELIVER_ATTEMPTS;
          this.log?.warn(retryable ? 'remote agent: push failed; retrying' : 'remote agent: push failed', {
            runId: this.runId,
            seq,
            attempt,
            error: String(error),
          });
          if (!retryable) throw error;
          if (!isDeliveryBackpressure(error)) await sleep(delay);
          delay = Math.min(delay * 2, 5_000);
        }
      }
    } finally {
      this.pushing -= 1;
    }
  }

  async close(mode: 'close' | 'detach', reason: RemoteAgentTeardownReason): Promise<void> {
    if (this.closed) return;
    this.modelGeneration += 1;
    let delivered = false;
    try {
      await this.invoke([{ op: 'close', runId: this.runId, mode, reason }]);
      delivered = true;
    } finally {
      if (this.registered && delivered) await Promise.race([this.drained, sleep(CLOSE_DRAIN_MS)]);
      this.finish('closed');
    }
  }

  abandon(reason: string): void {
    this.finish(reason);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  walkApproval(): RemoteAgentWalkApproval | undefined {
    return this.closed ? undefined : this.handlers.walkApproval?.();
  }

  holdsRemote(): boolean {
    return !this.closed && this.handlers.holdsRemote?.() === true;
  }

  get awaitingStart(): boolean {
    return this.started !== null;
  }

  get hasPendingWork(): boolean {
    return this.pendingCalls.size > 0 || this.answering > 0 || this.pushing > 0 || this.started !== null;
  }

  private finish(reason: string, error?: RemoteAgentErrorInfo, idleReclaimed = false): void {
    if (this.closed) return;
    this.closed = true;
    this.deliveryAbort.abort();
    this.poller.unregister(this.runId);
    this.markDrained();
    const failure = new Error(error?.message ?? `[REMOTE_AGENT_EXPIRED] The task ended on the other computer (${reason}).`);
    this.started?.reject(error ? new RemoteAgentRemoteError(error) : failure);
    this.started = null;
    for (const abort of this.inflight.values()) abort.abort();
    this.inflight.clear();
    for (const pending of this.pendingCalls.values()) pending.reject(failure);
    this.pendingCalls.clear();
    this.handlers.onClosed(reason, error, idleReclaimed);
  }

  onData(data: Buffer, done: boolean): void {
    if (this.closed) return;
    if (data.length) {
      let lines: string[];
      try {
        lines = this.splitter.push(data);
      } catch {
        this.finish('invalid-stream', { code: 'REMOTE_AGENT_INVALID', message: 'The other computer sent an invalid event stream.' });
        return;
      }
      for (const line of lines) {
        if (!line) continue;
        let item: RemoteAgentStreamItem | null;
        try {
          item = parseRemoteAgentStreamItem(line);
        } catch {
          this.log?.warn('remote agent: dropped invalid stream item', { runId: this.runId });
          continue;
        }
        if (item) this.dispatch(item);
        if (this.closed) return;
      }
    }
    if (done) this.finish('ended');
  }

  onLost(reason: string, error: RemoteAgentErrorInfo): void {
    this.finish(reason, error);
  }

  private dispatch(item: RemoteAgentStreamItem): void {
    switch (item.t) {
      case 'started':
        this.started?.resolve(item.handle);
        this.started = null;
        return;
      case 'start-failed':
        this.started?.reject(new RemoteAgentRemoteError(item.error, 'start'));
        this.started = null;
        return;
      case 'event':
        this.handlers.onEvent(item.event);
        return;
      case 'state':
        this.handlers.onState(item.state);
        return;
      case 'result': {
        const pending = this.pendingCalls.get(item.callId);
        if (!pending) return;
        this.pendingCalls.delete(item.callId);
        pending.onResult();
        if (item.ok) pending.resolve(item.value);
        else {
          const error = new RemoteAgentRemoteError(item.error);
          pending.reject(error);
          observeSendDiagnostic(() => {
            if (pending.observeResult && this.sendDiagnosticHop) {
              noteRemoteSendFailure(error, {
                hop: this.sendDiagnosticHop, stage: 'peer-result',
                runRef: this.runId.slice(0, 8), callRef: item.callId.slice(0, 8),
              });
            }
          });
        }
        observeSendDiagnostic(() => pending.observeResult?.(item.ok));
        return;
      }
      case 'request':
        void this.answer(item.requestId, item.request);
        return;
      case 'cancel':
        (this.inflight.get(item.requestId) ?? this.started?.replied?.get(item.requestId))?.abort();
        this.inflight.delete(item.requestId);
        this.started?.replied?.delete(item.requestId);
        return;
      case 'ws':
        this.handlers.onWs(item);
        return;
      case 'closed':
        this.handlers.onRemoteClosed?.(item);
        this.finish(item.reason, item.error, item.idleReclaimed === true);
        return;
    }
  }

  private async answer(requestId: string, request: RemoteAgentReverseRequest): Promise<void> {
    const abort = new AbortController();
    this.inflight.set(requestId, abort);
    this.answering += 1;
    try {
      let reply: RemoteAgentReply;
      try {
        reply = await this.handlers.onRequest(request, abort.signal);
      } catch (error) {
        reply = { type: 'error', error: { code: 'CONTROLLER_ERROR', message: error instanceof Error ? error.message : String(error) } };
      }
      if (this.closed || abort.signal.aborted) return;
      await this.deliverReply(requestId, reply, abort.signal);
    } finally {
      if (this.inflight.get(requestId) === abort) {
        this.inflight.delete(requestId);
        if (!abort.signal.aborted) this.started?.replied?.set(requestId, abort);
      }
      this.answering -= 1;
    }
  }

  private async deliverReply(requestId: string, reply: RemoteAgentReply, signal: AbortSignal): Promise<void> {
    const uploadId = this.newId();
    let payload: RemoteAgentPayload | undefined;
    let delay = 500;
    for (let attempt = 1; ; attempt += 1) {
      if (this.closed || signal.aborted) return;
      try {
        const requireActive = () => { if (signal.aborted) throw signal.reason; };
        const uploadInvoke: RemoteAgentInvoke = args => this.bulkDeliveryGate.invoke(() => this.invoke(args), signal);
        payload ??= await this.payload(reply, uploadId, requireActive, uploadInvoke);
        requireActive();
        const bulkReply = reply.type === 'http' || 'uploadId' in payload;
        const replyInvoke: RemoteAgentInvoke = args => (bulkReply ? this.bulkDeliveryGate : this.deliveryGate)
          .invoke(() => this.invoke(args), signal);
        if (bulkReply) {
          let slots = replySlots.get(this.poller);
          if (!slots) { slots = new PeerSlots(REPLY_SLOTS_PER_PEER); replySlots.set(this.poller, slots); }
          await slots.acquire(signal);
          try {
            requireActive();
            await replyInvoke([{ op: 'reply', runId: this.runId, requestId, payload }]);
          } finally {
            slots.release();
          }
        } else {
          await replyInvoke([{ op: 'reply', runId: this.runId, requestId, payload }]);
        }
        return;
      } catch (error) {
        if (payload) this.recordInvokeTimeout(error, 'reply-invoke-timeout', () => ({ requestRef: requestId.slice(0, 8), attempt }));
        if (this.closed || signal.aborted) return;
        const retryable = isRetryableLinkError(error) && attempt < MAX_REPLY_DELIVER_ATTEMPTS;
        this.log?.warn(retryable ? 'remote agent: reply failed; retrying' : 'remote agent: reply failed', {
          runId: this.runId,
          requestId,
          attempt,
          error: String(error),
        });
        if (!retryable) {
          this.inflight.get(requestId)?.abort();
          return;
        }
        if (!isDeliveryBackpressure(error)) await sleep(delay);
        delay = Math.min(delay * 2, 5_000);
      }
    }
  }
}

export function remoteAgentLinkError(error: { code?: string; message?: string } | unknown, target?: string): Error {
  const code = (error as { code?: unknown })?.code;
  const message = error instanceof Error
    ? error.message
    : typeof (error as { message?: unknown })?.message === 'string'
      ? (error as { message: string }).message
      : 'remote agent request failed';
  if (code === 'CHANNEL_NOT_ALLOWED' && isLegacyRemoteChannelDenial(code, message)) {
    const tooOld = Object.assign(
      new Error("[REMOTE_AGENT_PEER_TOO_OLD] Cindy on the other computer is too old to run agents for this computer."),
      { code: 'REMOTE_AGENT_PEER_TOO_OLD' },
    );
    refusedRemoteRequests.add(tooOld);
    return tooOld;
  }
  const envelopeCode = /^\[([A-Z_]+)\]/.exec(message)?.[1];
  const causeCode = typeof code === 'string' && code !== 'IPC_ERROR' ? code : envelopeCode;
  const displayCode = remoteAgentLinkGuidanceCode(causeCode);
  const diagnostic = displayCode && causeCode && envelopeCode !== causeCode ? `[${causeCode}] ${message}` : message;
  const keepRemoteError = (displayCode !== undefined && envelopeCode === displayCode)
    || ((code === 'ACCESS_REVOKED' || code === 'REMOTE_DISABLED')
      && envelopeCode?.startsWith('REMOTE_AGENT_SHARE_') === true)
    || (!displayCode && /^\[REMOTE_[A-Z_]+\]/.test(message));
  const context = target ? `\nrequestedTarget=${shortDeviceRef(target)}; channel=${REMOTE_AGENT_CHANNEL}` : '';
  const wrapped = new Error(
    keepRemoteError ? message : `[${displayCode ?? 'REMOTE_AGENT_UNAVAILABLE'}] ${diagnostic}${context}`,
    error instanceof DeviceLinkError && error.inFlight === false ? { cause: error } : undefined,
  );
  if (!(error instanceof Error) || code === 'PAYLOAD_TOO_LARGE') refusedRemoteRequests.add(wrapped);
  const failure = remoteSendFailureOf(error);
  if (failure) noteRemoteSendFailure(wrapped, failure);
  const preservedCode = typeof code === 'string'
    ? code
    : causeCode && !displayCode && !causeCode.startsWith('REMOTE_AGENT_')
      ? causeCode
      : undefined;
  return preservedCode ? Object.assign(wrapped, { code: preservedCode }) : wrapped;
}

export function remoteAgentLinkGuidanceCode(code: string | undefined): string | undefined {
  switch (code) {
    case 'TIMEOUT': case 'INVOKE_TIMEOUT': case 'DEVICE_LINK_TIMEOUT': return 'REMOTE_AGENT_TIMEOUT';
    case 'BACKPRESSURE': case 'DEVICE_LINK_BUSY': return 'REMOTE_AGENT_LINK_BUSY';
    case 'DEVICE_UNRESPONSIVE': case 'DEVICE_LINK_DEVICE_UNRESPONSIVE': return 'REMOTE_AGENT_UNRESPONSIVE';
    case 'DEVICE_OFFLINE': case 'DEVICE_LINK_DEVICE_OFFLINE': return 'REMOTE_AGENT_OFFLINE';
    case 'ACCESS_REVOKED': case 'REMOTE_DISABLED':
    case 'DEVICE_LINK_ACCESS_REVOKED': case 'DEVICE_LINK_REMOTE_DISABLED': return 'REMOTE_AGENT_ACCESS_DENIED';
    default: return undefined;
  }
}

export function remoteAgentInvoker(
  deviceId: string,
  invoke: (deviceId: string, channel: string, args: unknown[], options?: Parameters<RemoteAgentInvoke>[1]) => Promise<{ ok: boolean; result?: unknown; error?: { code?: string; message?: string } }>,
): RemoteAgentInvoke {
  return async (args, options) => {
    let result: Awaited<ReturnType<typeof invoke>>;
    try {
      result = options ? await invoke(deviceId, REMOTE_AGENT_CHANNEL, args, options)
        : await invoke(deviceId, REMOTE_AGENT_CHANNEL, args);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw error;
      const request = args[0];
      if (request && typeof request === 'object' && 'op' in request && request.op === 'worker-archive' && error instanceof Error) {
        if (error.message === '[PRECONDITION_FAILED] Worker account changed'
          || (error instanceof DeviceLinkError && error.code === 'NOT_CONNECTED' && error.message === 'remote read account changed')) {
          throw new Error('[REMOTE_AGENT_ACCOUNT_CHANGED] Worker account changed', { cause: error });
        }
        if ('code' in error && error.code === 'WORKER_STATE_CHANGED') throw error;
      }
      throw remoteAgentLinkError(error, deviceId);
    }
    if (result.ok) return result.result;
    const error = remoteAgentLinkError(result.error ?? {}, deviceId);
    const request = args[0];
    if (result.error?.code === 'IPC_ERROR' && request && typeof request === 'object' && 'op' in request && request.op === 'open') {
      noteRemoteCapacityRejection(error);
    }
    throw error;
  };
}
