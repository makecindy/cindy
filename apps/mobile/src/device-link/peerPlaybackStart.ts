type Progress = (start: number, end: number, size: number, prefix: number) => void;
const observers = new Map<string, Progress>();

export function watchPeerPlaybackStart(url: string, duration: () => number, ready: () => void) {
  let contiguous = 0;
  let began: number | undefined;
  const stop = () => { if (observers.get(url) === update) observers.delete(url); };
  const update: Progress = (start, end, size, prefix) => {
    if (start > contiguous || end + 1 === size) return stop();
    if (end < contiguous) return;
    contiguous = end + 1;
    if (contiguous < prefix) return;
    if (began === undefined) { began = performance.now(); return; }
    const seconds = duration();
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    const average = size / seconds;
    if (contiguous < average * 2 || (contiguous - prefix) * 1000 < average * 1.25 * (performance.now() - began)) return;
    stop();
    ready();
  };
  observers.set(url, update);
  return stop;
}

export function reportPeerPlaybackRange(url: string, start: number, end: number, size: number, prefix: number) {
  observers.get(url)?.(start, end, size, prefix);
}
