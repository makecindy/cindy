type Progress = (start: number, end: number, size: number, prefix: number) => void;
const observers = new Map<string, Progress>();

export function watchPeerPlaybackStart(url: string, duration: () => number, ready: () => boolean) {
  let contiguous = 0;
  let began: number | undefined;
  let total = 0;
  let initial = 0;
  let complete = false;
  let idle = 0;
  let idleBytes = 0;
  let pausedAt: number | undefined;
  const stop = () => { if (observers.get(url) === update) observers.delete(url); };
  function check() {
    if (observers.get(url) !== update || began === undefined) return;
    if (!complete) {
      const received = contiguous - initial - idleBytes;
      if (received <= 0) return;
      const seconds = duration();
      if (!Number.isFinite(seconds) || seconds <= 0) return;
      const average = total / seconds;
      if (contiguous < average * 2 || received * 1000 < average * 1.25 * ((pausedAt ?? performance.now()) - began - idle)) return;
    }
    if (ready()) stop();
  }
  const update: Progress = (start, end, size, prefix) => {
    if (start > contiguous) return stop();
    if (end < contiguous) return;
    if (began !== undefined && pausedAt !== undefined) idleBytes += end + 1 - contiguous;
    contiguous = end + 1;
    complete = contiguous >= size;
    if (!complete && contiguous < prefix) return;
    if (began === undefined) {
      began = performance.now();
      idle = 0;
      idleBytes = 0;
      if (pausedAt !== undefined) {
        pausedAt = began;
        idleBytes = contiguous - prefix;
      }
      total = size;
      initial = prefix;
      if (!complete) return;
    }
    check();
  };
  observers.set(url, update);
  function sync(active: boolean) {
    const now = performance.now();
    if (!active) pausedAt ??= now;
    else if (pausedAt !== undefined) {
      idle += now - pausedAt;
      pausedAt = undefined;
    }
  }
  return { check, stop, sync };
}

export function reportPeerPlaybackRange(url: string, start: number, end: number, size: number, prefix: number) {
  observers.get(url)?.(start, end, size, prefix);
}
