import { performance } from 'node:perf_hooks';

// A trusted, explicitly selected local module only. Payloads are projected here as well
// as at the call site, so adding D5 event fields cannot silently widen observation.
const keys = ['engine', 'phase', 'callId', 'pid', 'role', 'sessionInstanceId', 'generation',
  'nativeToolUseId', 'resultBytes', 'fixtureTool', 'terminalType', 'cleanupSucceeded', 'nativeProcessesExited'];
export function projectObservationMetadata(value = {}) {
  return Object.freeze(Object.fromEntries(keys.filter(key =>
    ['string', 'number', 'boolean'].includes(typeof value[key])).map(key => [key, value[key]])));
}

export async function createObservationBridge(factory, context, options = {}) {
  const clock = options.now ?? (() => performance.now());
  const timeoutMs = options.timeoutMs ?? 30000;
  const receipt = { enabled: true, callbacks: [], failures: [], overheadWallMs: 0 };
  let observer, chain = Promise.resolve(), closed = false;
  async function invoke(stage, fn) {
    const start = clock(); let timer;
    try {
      await Promise.race([Promise.resolve().then(fn), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(Error(), { observationTimeout: true })), timeoutMs);
      })]);
      receipt.callbacks.push({ stage, status: 'completed', wallMs: clock() - start });
    } catch (error) {
      // Arbitrary exception text may contain paths/payloads/credentials.
      receipt.failures.push({ stage, reason: error?.observationTimeout ? 'timeout' : 'callback-failed' });
      receipt.callbacks.push({ stage, status: 'failed', wallMs: clock() - start });
    } finally { clearTimeout(timer); receipt.overheadWallMs += clock() - start; }
  }
  await invoke('initialize', async () => { observer = await factory(Object.freeze({ ...context })); });
  return { receipt,
    emit(stage, metadata) {
      if (closed) return Promise.resolve();
      const event = Object.freeze({ stage, atMs: clock(), atEpochMs: Date.now(),
        ...projectObservationMetadata(metadata) });
      chain = chain.then(() => invoke(stage, () => observer?.onStage?.(event)));
      return chain;
    },
    async finish(metadata) {
      if (closed) return;
      closed = true;
      await chain;
      await invoke('cleanup', () => observer?.onStage?.(Object.freeze({ stage: 'cleanup',
        atMs: clock(), atEpochMs: Date.now(), ...projectObservationMetadata(metadata) })));
      await invoke('dispose', () => observer?.dispose?.());
    },
  };
}
