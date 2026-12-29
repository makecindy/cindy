import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { nextFileTrace } from '@/debug/fileDiagnostics';

export function startMessageMediaOpen(kind: 'image' | 'video', prefetch = false) {
  const openId = nextFileTrace();
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  let requested: number | undefined;
  let ready: number | undefined;
  let done = false;
  let preview = false;
  let firstFrame = false;
  let tap: number | undefined;
  let played = false, left = false;
  const details: {
    trace?: number;
    cache?: 'memory' | 'disk' | 'shared' | 'miss';
    queueMs?: number;
    resolveMs?: number;
  } = {};
  function record(stage: 'tap' | 'preview' | 'full' | 'left' | 'failed' | 'prefetch' | 'firstFrame') {
    const abandoned = stage === 'left' && kind === 'video' && tap !== undefined && !played && !left;
    if (stage === 'left') left = true;
    if ((done && !abandoned) || (stage === 'preview' && preview) || (stage === 'tap' && tap !== undefined)
      || (stage === 'firstFrame' && firstFrame)) return;
    const elapsedMs = elapsed();
    if (stage === 'tap') tap = elapsedMs;
    if (stage === 'firstFrame') firstFrame = true;
    if (stage === 'preview') preview = true;
    if (stage === 'left' || stage === 'full' || (firstFrame && tap !== undefined)) done = true;
    mobileDebugLog('debug', 'files', kind === 'video' ? 'message video open' : 'message image open', {
      openId, stage, elapsedMs, requestAtMs: requested, ...details,
      ...(stage === 'tap' && firstFrame ? { frameBeforeTap: true } : {}),
      ...(stage === 'firstFrame' && tap !== undefined ? { tapToFrameMs: elapsedMs - tap } : {}),
      ...((stage === 'full' || stage === 'firstFrame') && ready !== undefined ? { displayMs: elapsedMs - ready } : {}),
    });
  }
  record(prefetch ? 'prefetch' : 'tap');
  return {
    openId,
    record,
    playing() {
      if (kind !== 'video' || played || left || tap === undefined) return;
      played = true;
      const elapsedMs = elapsed();
      mobileDebugLog('debug', 'files', 'message video open', {
        openId, stage: 'playing', elapsedMs, tapToPlayingMs: elapsedMs - tap, ...details,
      });
    },
    request() {
      requested = elapsed();
      ready = undefined;
      details.trace = details.cache = details.queueMs = details.resolveMs = undefined;
    },
    dequeued() {
      if (requested !== undefined) details.queueMs = elapsed() - requested;
    },
    ready() {
      ready = elapsed();
      if (requested !== undefined) details.resolveMs = ready - requested;
    },
    details,
  };
}

export type MessageImageOpen = ReturnType<typeof startMessageMediaOpen>;
