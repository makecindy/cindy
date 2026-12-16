type Preview = string | null;
type Read = (wanted: () => boolean) => Promise<Preview>;

export function createFilePreviewQueue(limit: number) {
  const inflight = new Map<string, Promise<Preview>>();
  const consumers = new Map<string, number>();
  const waiting: Array<() => void> = [];
  let active = 0;

  function schedule(key: string, read: Read): Promise<Preview> {
    const wanted = () => consumers.has(key);
    return new Promise<Preview>((resolve) => {
      const start = () => {
        active++;
        void Promise.resolve().then(() => wanted() ? read(wanted) : null)
          .catch(() => null)
          .then(result => {
            inflight.delete(key);
            active--;
            resolve(result);
            waiting.shift()?.();
          });
      };
      if (active < limit) start();
      else waiting.push(start);
    });
  }

  function load(key: string, signal: AbortSignal | undefined, read: Read): Promise<Preview> {
    if (signal?.aborted) return Promise.resolve(null);
    consumers.set(key, (consumers.get(key) ?? 0) + 1);
    let task = inflight.get(key);
    if (!task) {
      task = schedule(key, read);
      inflight.set(key, task);
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      signal?.removeEventListener('abort', release);
      const left = (consumers.get(key) ?? 1) - 1;
      if (left) consumers.set(key, left);
      else consumers.delete(key);
    };
    signal?.addEventListener('abort', release, { once: true });
    return task.finally(release);
  }

  return { load, inflight };
}
