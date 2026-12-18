type Progress = (start: number, end: number, size: number, prefix: number) => void;
const observers = new Map<string, Progress>();

export function watchPeerPlaybackStart(url: string, duration: () => number, ready: () => boolean) {
  let contiguous = 0;
  let began: number | undefined;
  let total = 0;
  let initial = 0;
  let complete = false;
  const stop = () => { if (observers.get(url) === update) observers.delete(url); };
  function check() {
    if (observers.get(url) !== update || began === undefined) return;
    if (!complete) {
      if (contiguous <= initial) return;
      const seconds = duration();
      if (!Number.isFinite(seconds) || seconds <= 0) return;
      const average = total / seconds;
      if (contiguous < average * 2 || (contiguous - initial) * 1000 < average * 1.25 * (performance.now() - began)) return;
    }
    if (ready()) stop();
  }
  const update: Progress = (start, end, size, prefix) => {
    if (start > contiguous) return stop();
    if (end < contiguous) return;
    contiguous = end + 1;
    complete = contiguous >= size;
    if (!complete && contiguous < prefix) return;
    if (began === undefined) {
      began = performance.now();
      total = size;
      initial = prefix;
      if (!complete) return;
    }
    check();
  };
  observers.set(url, update);
  return { check, stop };
}

export function reportPeerPlaybackRange(url: string, start: number, end: number, size: number, prefix: number) {
  observers.get(url)?.(start, end, size, prefix);
}
