type Preview = string | null;
type Read = () => Promise<Preview>;
type Lookup = () => Preview | undefined | Promise<Preview | undefined>;

export function createFilePreviewQueue(limit: number) {
  const inflight = new Map<string, Promise<Preview>>();
  const consumers = new Map<string, number>();
  const waiting: Array<() => void> = [];
  let active = 0;

  async function run(key: string, read: Read, lookup?: Lookup): Promise<Preview> {
    await Promise.resolve();
    try {
      if (!consumers.has(key)) return null;
      if (lookup) {
        const cached = await lookup();
        if (cached !== undefined) return cached;
        if (!consumers.has(key)) return null;
      }
      if (active < limit) active++;
      else await new Promise<void>(resolve => waiting.push(resolve));
      try {
        return consumers.has(key) ? await read() : null;
      } finally {
        const next = waiting.shift();
        if (next) next();
        else active--;
      }
    } catch {
      return null;
    } finally {
      inflight.delete(key);
    }
  }

  function load(key: string, signal: AbortSignal | undefined, read: Read, lookup?: Lookup): Promise<Preview> {
    if (signal?.aborted) return Promise.resolve(null);
    consumers.set(key, (consumers.get(key) ?? 0) + 1);
    let task = inflight.get(key);
    if (!task) {
      task = run(key, read, lookup);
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
