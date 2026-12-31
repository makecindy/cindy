import { DeviceLinkError, DeviceLinkUnsentInvokeError, type DeviceLinkClient, type InvokePayload, type InvokeResultPayload } from '@cindy/device-link';
import type { AgentNetSessionLinks } from './sessionLinks.js';

type InvokeOptions = NonNullable<Parameters<DeviceLinkClient['invoke']>[3]>;

const SESSION_REPLACEMENT_GRACE_MS = 1500;
const retryable = new Set(['LINK_NOT_OPEN', 'NOT_CONNECTED', 'DEVICE_OFFLINE', 'BACKPRESSURE', 'INVOKE_TIMEOUT', 'PEER_RESET']);
type Failure = { result?: InvokeResultPayload; error?: unknown };

interface HistoryRead {
  dst: string;
  payload: InvokePayload;
  options?: InvokeOptions;
  timeoutMs?: number;
  links: AgentNetSessionLinks;
  original: (options: InvokeOptions, budgetMs?: number) => Promise<InvokeResultPayload>;
  claim: () => boolean;
  releaseUnsent: () => void;
  current: () => boolean;
  checkAfterMs: () => number;
  silent: Map<string, string>;
}

export function readWithSessionRecovery({
  dst, payload, options, timeoutMs = 30_000, links, original, current, ackStalled, originalLink, connectionEpoch, checkAfterMs, silent, claim, releaseUnsent, free, sessionFirst,
}: HistoryRead & {
  ackStalled: (checkSingleWrite: boolean) => boolean;
  originalLink: () => boolean;
  connectionEpoch: () => number;
  free: () => boolean;
  sessionFirst: (stream: string, budgetMs: number) => Promise<InvokeResultPayload>;
}): Promise<InvokeResultPayload> {
  const initial = links.sessionStreamId(dst);
  const start = performance.now();
  const deadline = start + timeoutMs;
  return new Promise<InvokeResultPayload>((resolve, reject) => {
    let done = false;
    let reported = false;
    let written = false;
    let writtenAt = start;
    let writtenEpoch: number | undefined;
    let replacedAt: number | undefined;
    let attempted = false;
    let pending: { stream: string; controller: AbortController; admitted: boolean } | undefined;
    let retryQueued = false;
    let yieldedEpoch: number | undefined;
    let originalFailure: Failure | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let off: (() => void) | undefined;
    const stopWatching = () => { clearTimeout(timer); off?.(); off = undefined; };
    const finish = (result?: InvokeResultPayload | Promise<InvokeResultPayload>, error?: unknown) => {
      if (done) return;
      done = true;
      stopWatching();
      clearTimeout(expiry);
      options?.cancelWhileQueued?.removeEventListener('abort', cancel);
      if (pending && !pending.admitted) {
        releaseUnsent();
        pending.controller.abort();
      }
      if (result) resolve(result); else reject(error);
    };
    const cancel = () => finish(undefined, options?.cancelWhileQueued?.reason);
    const valid = () => !done && !options?.cancelWhileQueued?.aborted && current() && performance.now() < deadline;
    const report = () => {
      if (reported || done) return;
      reported = true;
      options?.onRequestWritten?.();
    };
    const available = () => {
      const stream = links.sessionStreamId(dst);
      return stream && silent.get(dst) !== stream && originalLink() && valid() ? stream : null;
    };
    const expire = () => {
      if (pending?.admitted && links.sessionStreamId(dst) === pending.stream) silent.set(dst, pending.stream);
      finish(originalFailure?.result, originalFailure?.error ?? new DeviceLinkError('INVOKE_TIMEOUT', 'history read expired'));
    };
    const schedule = (delay: number) => {
      clearTimeout(timer);
      timer = delay < deadline - performance.now() ? setTimeout(check, Math.ceil(delay)) : undefined;
    };
    const trySession = () => {
      if (done || attempted) return;
      const stream = available();
      if (!stream) return;
      const changed = written && stream !== initial;
      const reconnected = changed && connectionEpoch() !== writtenEpoch;
      if (!retryQueued && !reconnected && !ackStalled(written && !initial)) {
        if (!changed || !initial) return;
        replacedAt ??= performance.now();
        const delay = Math.max(SESSION_REPLACEMENT_GRACE_MS, checkAfterMs()) - (performance.now() - replacedAt);
        if (delay > 0) { schedule(delay); return; }
      }
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) { expire(); return; }
      if (!claim()) { stopWatching(); return; }
      const epoch = connectionEpoch();
      const job = { stream, controller: new AbortController(), admitted: false };
      pending = job;
      attempted = true;
      clearTimeout(timer);
      expiry ??= setTimeout(expire, remaining);
      const guard = () => {
        if (!valid() || pending !== job || !originalLink() || epoch !== connectionEpoch() || links.sessionStreamId(dst) !== stream) {
          throw new DeviceLinkError('LINK_NOT_OPEN', 'history recovery superseded');
        }
      };
      const fail = (error: unknown) => {
        if (done || pending !== job) return;
        pending = undefined;
        const unsent = !job.admitted && error instanceof DeviceLinkError && !error.inFlight;
        if (unsent) releaseUnsent();
        if (error instanceof DeviceLinkError && (error.code === 'ACCESS_REVOKED' || error.code === 'REMOTE_DISABLED')) {
          finish(undefined, error);
          return;
        }
        if (unsent && retryable.has(error.code) && !originalFailure && valid() && originalLink()
          && epoch === connectionEpoch() && links.sessionStreamId(dst) !== stream) {
          attempted = false;
          retryQueued = true;
          trySession();
          return;
        }
        stopWatching();
        if (error instanceof DeviceLinkError && error.code === 'INVOKE_TIMEOUT' && links.sessionStreamId(dst) === stream) {
          silent.set(dst, stream);
        }
        if (originalFailure) finish(originalFailure.result, originalFailure.error);
      };
      const admitted = () => { job.admitted = true; stopWatching(); };
      void links.invoke(dst, payload, remaining, {
        ...options, singleHistoryRead: true, noResultCache: true, cancelWhileQueued: job.controller.signal,
        onRequestWritten: () => { admitted(); report(); },
        preSend: () => { options?.preSend?.(); guard(); },
        beforeDispatch: () => { options?.beforeDispatch?.(); guard(); admitted(); },
      }).then(result => {
        if (done || pending !== job) return;
        admitted();
        if (!valid() || epoch !== connectionEpoch() || links.sessionStreamId(dst) !== stream) {
          fail(new DeviceLinkError('LINK_NOT_OPEN', 'history response superseded'));
        } else if (result.ok || (!written && !retryable.has(result.error.code)) || result.error.code === 'ACCESS_REVOKED' || result.error.code === 'REMOTE_DISABLED') {
          finish(result);
        } else fail(result.error);
      }, fail);
    };
    const check = () => {
      timer = undefined;
      if (done || attempted || !available()) return;
      const delay = checkAfterMs() - (performance.now() - writtenAt);
      if (delay <= 0) trySession();
      else schedule(delay);
    };
    const onProgress = () => {
      if (pending && !pending.admitted && links.sessionStreamId(dst) !== pending.stream) {
        pending.controller.abort(new DeviceLinkError('LINK_NOT_OPEN', 'queued history session replaced'));
        return;
      }
      trySession();
      if (!attempted && !timer) check();
    };
    if (options?.cancelWhileQueued?.aborted) { cancel(); return; }
    options?.cancelWhileQueued?.addEventListener('abort', cancel, { once: true });
    off = links.onPeerSendProgress?.(peer => { if (peer === dst) onProgress(); });
    if (initial) check();
    void original({
      ...options,
      canRerouteBeforeWrite: () => {
        if (written || attempted || !free() || !available()) return false;
        yieldedEpoch = connectionEpoch();
        stopWatching();
        return true;
      },
      preSend: () => {
        options?.preSend?.();
        if (done) throw new DeviceLinkError('LINK_NOT_OPEN', 'history read already completed');
      },
      onRequestWritten: () => {
        if (written) return;
        written = true;
        writtenEpoch = connectionEpoch();
        writtenAt = performance.now();
        report();
        if (!initial) onProgress();
      },
    }).then(result => {
      if (!result.ok && pending && retryable.has(result.error.code)) originalFailure = { result };
      else finish(result);
    }, error => {
      if (done) return;
      if (error instanceof DeviceLinkUnsentInvokeError && !written && !attempted) {
        const remaining = Math.ceil(deadline - performance.now());
        if (yieldedEpoch !== connectionEpoch()) {
          finish(undefined, new DeviceLinkError('PEER_RESET', 'history connection changed'));
        } else if (remaining <= 0 || !valid() || !originalLink()) {
          finish(undefined, error);
        } else {
          const stream = available();
          finish(stream && free() ? sessionFirst(stream, remaining)
            : original({ ...options, canRerouteBeforeWrite: undefined }, remaining));
        }
        return;
      }
      originalFailure = { error };
      if (!pending || !(error instanceof DeviceLinkError) || !retryable.has(error.code)) finish(undefined, error);
    });
  });
}

interface LinkRecovery extends HistoryRead {
  stream: string;
  target: DeviceLinkClient;
  recover?: (deviceId: string, check: () => void) => Promise<void>;
}

export function readWithLinkRecovery({
  dst, payload, options, timeoutMs = 30_000, links, original, current, checkAfterMs, silent, claim, stream, target, recover, releaseUnsent,
}: LinkRecovery): Promise<InvokeResultPayload> {
  const start = performance.now();
  const deadline = start + timeoutMs;
  const generation = target.getPeerLinkGeneration(dst);
  const carrier = () => target.connectionFor?.(dst) ?? target;
  const connection = carrier();
  const epoch = connection.getConnectionEpoch?.();
  const sameConnection = () => carrier() === connection && connection.getConnectionEpoch?.() === epoch;
  const ready = () => !links.ownsOutbound(dst) && target.isLinkReady(dst) && !target.needsLinkRecovery(dst);
  return new Promise((resolve, reject) => {
    let done = false, reported = false;
    let linkState: 'waiting' | 'queued' | 'written' | 'offline' | 'failed' = 'waiting';
    let progress = 0;
    let lastResultAt = start;
    let failedAt = 0;
    let sessionFailure: Failure | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let offProgress: (() => void) | undefined;
    let offRoute: (() => void) | undefined;
    let offSession: (() => void) | undefined;
    const stopWatching = () => {
      clearTimeout(timer);
      offProgress?.();
      offRoute?.();
      offSession?.();
      offProgress = offRoute = offSession = undefined;
    };
    const finish = (result?: InvokeResultPayload, error?: unknown) => {
      if (done) return;
      done = true;
      stopWatching();
      if (linkState === 'queued') releaseUnsent();
      clearTimeout(expiry);
      options?.cancelWhileQueued?.removeEventListener('abort', cancel);
      if (result) resolve(result); else reject(error);
    };
    const cancel = () => finish(undefined, options?.cancelWhileQueued?.reason);
    const expiry = setTimeout(() => {
      if (!sessionFailure && links.sessionStreamId(dst) === stream) silent.set(dst, stream);
      finish(sessionFailure?.result, sessionFailure?.error ?? new DeviceLinkError('INVOKE_TIMEOUT', 'history read expired'));
    }, timeoutMs);
    const live = () => !done && !options?.cancelWhileQueued?.aborted && current() && sameConnection();
    const valid = () => live() && links.sessionStreamId(dst) === stream;
    const superseded = () => new DeviceLinkError('LINK_NOT_OPEN', 'history recovery superseded');
    const check = () => {
      if (!live() || performance.now() >= deadline) throw superseded();
    };
    const report = () => {
      if (reported || done) return;
      reported = true;
      options?.onRequestWritten?.();
    };
    const guarded = (guard: (before?: () => void) => void): InvokeOptions => ({
      ...options, singleHistoryRead: true, noResultCache: true, onRequestWritten: report,
      preSend: () => guard(options?.preSend),
      beforeDispatch: () => guard(options?.beforeDispatch),
    });
    const tryLink = () => {
      if (done) return;
      if (!sameConnection()) { finish(undefined, new DeviceLinkError('PEER_RESET', 'history connection changed')); return; }
      if (!live()) { finish(undefined, superseded()); return; }
      if (linkState !== 'waiting' && linkState !== 'offline') return;
      const active = links.sessionStreamId(dst);
      const now = performance.now();
      let delay = 0;
      if (sessionFailure) {
        const noBackup = linkState === 'offline' || links.knowsOutbound?.(dst);
        const waitForRoute = noBackup ? !active : active && active !== stream && !ready();
        if (waitForRoute) delay = SESSION_REPLACEMENT_GRACE_MS - (now - failedAt);
        if ((noBackup || waitForRoute) && delay <= 0) {
          finish(sessionFailure.result, sessionFailure.error);
          return;
        }
      } else if (active === stream) {
        delay = checkAfterMs() - (now - lastResultAt);
      }
      if (delay > 0) {
        if (!timer && delay < deadline - performance.now()) {
          timer = setTimeout(() => { timer = undefined; tryLink(); }, Math.ceil(delay));
        }
        return;
      }
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0 || !ready()) return;
      clearTimeout(timer);
      timer = undefined;
      if (!claim()) {
        linkState = 'failed';
        if (sessionFailure) finish(sessionFailure.result, sessionFailure.error);
        return;
      }
      linkState = 'queued';
      const linkGeneration = target.getPeerLinkGeneration(dst);
      const admission = progress;
      const stable = () => target.getPeerLinkGeneration(dst) === linkGeneration && ready();
      const fail = (error: unknown, result?: InvokeResultPayload) => {
        if (done) return;
        const code = result && !result.ok ? result.error.code : error instanceof DeviceLinkError ? error.code : undefined;
        if (linkState === 'queued' && error instanceof DeviceLinkError && !error.inFlight) {
          releaseUnsent();
          if (sessionFailure && error.code === 'DEVICE_OFFLINE' && !links.sessionStreamId(dst)) {
            linkState = 'offline';
            tryLink();
            return;
          }
          if (retryable.has(error.code) && live() && !stable()) {
            linkState = 'waiting';
            if ((sessionFailure && !ready()) || (admission !== progress && ready())) tryLink();
            return;
          }
        }
        linkState = 'failed';
        if (code === 'ACCESS_REVOKED' || code === 'REMOTE_DISABLED' || !live()) finish(result, error);
        else if (sessionFailure) finish(sessionFailure.result, sessionFailure.error);
      };
      const linkOptions = guarded(before => {
        before?.();
        check();
        if (!stable()) throw superseded();
      });
      void original({ ...linkOptions, onRequestWritten: () => { linkState = 'written'; report(); } }, remaining).then(result => {
        if (done) return;
        linkState = 'written';
        if (!result.ok) fail(result.error, result);
        else if (!live()) finish(undefined, superseded());
        else finish(result);
      }, fail);
    };
    const failed = (error: unknown, result?: InvokeResultPayload) => {
      if (done) return;
      const code = result && !result.ok ? result.error.code : error instanceof DeviceLinkError ? error.code : undefined;
      if (code === 'INVOKE_TIMEOUT' && links.sessionStreamId(dst) === stream) silent.set(dst, stream);
      if (!code || !retryable.has(code)
        || !live() || linkState === 'failed' || performance.now() >= deadline) {
        finish(result, error);
        return;
      }
      sessionFailure = { error, result };
      failedAt = performance.now();
      clearTimeout(timer);
      timer = undefined;
      tryLink();
    };
    if (options?.cancelWhileQueued?.aborted) { cancel(); return; }
    options?.cancelWhileQueued?.addEventListener('abort', cancel, { once: true });
    const onProgress = (peer: string) => {
      if (peer !== dst) return;
      progress++;
      tryLink();
    };
    offProgress = target.onPeerSendProgress?.(onProgress);
    offRoute = target.onPeerRouteStateChanged?.(change => onProgress(change.deviceId));
    offSession = links.onPeerSendProgress?.(peer => { if (sessionFailure) onProgress(peer); });
    const sessionGuard = (before?: () => void) => {
      try {
        before?.();
        check();
      } catch (error) { finish(undefined, error); throw error; }
      if (links.sessionStreamId(dst) !== stream || generation !== target.getPeerLinkGeneration(dst)) {
        const error = superseded();
        if (linkState !== 'queued' && linkState !== 'written') finish(undefined, error);
        throw error;
      }
    };
    void links.invoke(dst, payload, timeoutMs, {
      ...guarded(sessionGuard),
      onResultProgress: () => { lastResultAt = performance.now(); },
    }).then(result => {
      if (!result.ok) failed(result.error, result);
      else if (!valid()) failed(superseded());
      else finish(result);
    }, failed);
    tryLink();
    if (recover && !done && target.needsLinkRecovery(dst)) {
      void recover(dst, check).then(tryLink, error => {
        if (error instanceof DeviceLinkError && (error.code === 'ACCESS_REVOKED' || error.code === 'REMOTE_DISABLED')) {
          finish(undefined, error);
        }
      });
    }
  });
}
