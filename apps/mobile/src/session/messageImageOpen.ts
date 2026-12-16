import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { nextFileTrace } from '@/debug/fileDiagnostics';

export function startMessageImageOpen() {
  const openId = nextFileTrace();
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  let requested: number | undefined;
  let ready: number | undefined;
  let done = false;
  let preview = false;
  const details: {
    trace?: number;
    cache?: 'memory' | 'disk' | 'shared' | 'miss';
    queueMs?: number;
    resolveMs?: number;
  } = {};
  function record(stage: 'tap' | 'preview' | 'full' | 'left' | 'failed') {
    if (done || (stage === 'preview' && preview)) return;
    if (stage === 'preview') preview = true;
    if (stage === 'left' || stage === 'full') done = true;
    const elapsedMs = elapsed();
    mobileDebugLog('debug', 'files', 'message image open', {
      openId, stage, elapsedMs, requestAtMs: requested, ...details,
      ...(stage === 'full' && ready !== undefined ? { displayMs: elapsedMs - ready } : {}),
    });
  }
  record('tap');
  return {
    record,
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

export type MessageImageOpen = ReturnType<typeof startMessageImageOpen>;
