type Bytes = { loaded: number; total: number };
type Snapshot = { bytes?: Bytes; stalled: boolean };
type Listener = () => void;

const active = new Map<string, { snapshot: Snapshot; finish(): void }>();
const listeners = new Map<string, Set<Listener>>();
const REFRESH_MS = 250;
const STALL_MS = 30_000;

export function subscribeOutboxUpload(key: string, listener: Listener) {
  const group = listeners.get(key) ?? new Set<Listener>();
  group.add(listener);
  listeners.set(key, group);
  return () => {
    group.delete(listener);
    if (!group.size) listeners.delete(key);
  };
}

export function readOutboxUpload(key: string) {
  return active.get(key)?.snapshot;
}

export function beginOutboxUpload(key: string, signal?: AbortSignal) {
  let bytes: Bytes | undefined;
  let segment = 0;
  let refreshPending = false;
  let lastPublished = -Infinity;
  let lastAdvance = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const entry = { snapshot: { stalled: false } as Snapshot, finish };
  const notify = () => listeners.get(key)?.forEach(listener => listener());

  function finish() {
    if (active.get(key) !== entry) return;
    clearTimeout(timer);
    signal?.removeEventListener('abort', finish);
    active.delete(key);
    notify();
  }

  function publish() {
    if (active.get(key) !== entry) return;
    clearTimeout(timer);
    refreshPending = false;
    lastPublished = Date.now();
    const remaining = lastAdvance + STALL_MS - lastPublished;
    entry.snapshot = { bytes, stalled: remaining <= 0 };
    timer = remaining > 0 ? setTimeout(publish, remaining) : undefined;
    notify();
  }

  function reporter(attempt: number) {
    return (loaded: number, total: number) => {
      if (active.get(key) !== entry || attempt !== segment
        || !Number.isSafeInteger(total) || !Number.isSafeInteger(loaded)
        || loaded <= (bytes?.loaded ?? 0) || loaded > total || (bytes && total !== bytes.total)) return;
      bytes = { loaded, total };
      lastAdvance = Date.now();
      const delay = lastPublished + REFRESH_MS - lastAdvance;
      if (!entry.snapshot.bytes || entry.snapshot.stalled || loaded === total || delay <= 0) publish();
      else if (!refreshPending) {
        refreshPending = true;
        clearTimeout(timer);
        timer = setTimeout(publish, delay);
      }
    };
  }

  if (!signal?.aborted) {
    active.get(key)?.finish();
    active.set(key, entry);
    signal?.addEventListener('abort', finish, { once: true });
    publish();
  }
  return {
    onProgress: reporter(segment),
    restartProgress() {
      bytes = undefined;
      lastAdvance = Date.now();
      segment += 1;
      publish();
      return reporter(segment);
    },
    finish,
  };
}
