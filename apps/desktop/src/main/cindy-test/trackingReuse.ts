import type { createSharedVisionRun } from './vision.js';

type Vision = ReturnType<typeof createSharedVisionRun>;
type Slot = {
  key: string;
  run: Vision;
  rounds: number;
  expires: number;
  timer?: ReturnType<typeof setTimeout>;
};

export function createTrackingReuse(onFailure: () => void) {
  let idle: Slot | undefined;
  let revision = 0;
  function discard() {
    revision++;
    const old = idle;
    idle = undefined;
    if (!old) return;
    clearTimeout(old.timer);
    return old.run.close().catch(onFailure);
  }
  async function acquire(key: string, signal: AbortSignal, current: () => boolean, create: (signal: AbortSignal) => Vision) {
    signal.throwIfAborted();
    const prior = idle;
    idle = undefined;
    clearTimeout(prior?.timer);
    const epoch = ++revision;
    let slot: Slot | undefined;
    if (prior) {
      if (prior.key === key && Date.now() < prior.expires && current() && prior.run.restartTracking()) slot = prior;
      else await prior.run.close().catch(onFailure);
    }
    signal.throwIfAborted();
    if (!current() || epoch !== revision) throw Error('SESSION_CHANGED');
    const active = slot ?? { key, run: create(new AbortController().signal), rounds: 0, expires: 0 };
    active.rounds++;
    const stop = () => { void active.run.close().catch(onFailure); };
    signal.addEventListener('abort', stop, { once: true });
    let finished = false;
    return {
      run: active.run,
      async finish(success: boolean) {
        if (finished) return;
        finished = true;
        signal.removeEventListener('abort', stop);
        if (!success || signal.aborted || !current() || epoch !== revision || active.rounds >= 4 ||
            active.run.terra?.metrics.confirmed !== 2 || active.run.terra.metrics.stale !== 0) {
          await active.run.close().catch(onFailure);
          return;
        }
        active.expires = Date.now() + 20_000;
        idle = active;
        active.timer = setTimeout(() => { if (idle === active) void discard(); }, 20_000);
        active.timer.unref();
      },
    };
  }
  return { discard, acquire };
}
