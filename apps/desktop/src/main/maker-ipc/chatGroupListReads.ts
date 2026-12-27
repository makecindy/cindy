const TAIL_GAP_MS = 400;
const MAX_WAIT_MS = 2_000;

export function createGroupListReads<T extends { ok: boolean }>(revision: () => number) {
  type Read = { revision: number; startedAt: number; settledAt?: number; promise: Promise<T>; tail?: Promise<T> };
  const reads = new Map<string, Read>();
  const waits = new Set<() => void>();
  const resting = (read: Read) => read.settledAt !== undefined && Date.now() < read.settledAt + TAIL_GAP_MS;
  const start = (key: string, load: () => Promise<T>, following = false): Promise<T> => {
    for (const [old, read] of reads) if (read.settledAt !== undefined && !read.tail && !resting(read)) reads.delete(old);
    const read: Read = { revision: revision(), startedAt: Date.now(), promise: load() };
    reads.set(key, read);
    const settle = (rest: boolean) => {
      read.settledAt = Date.now();
      if (!rest && !read.tail && reads.get(key) === read) reads.delete(key);
    };
    read.promise.then(result => settle(following && result.ok), () => settle(false));
    return read.promise;
  };
  const turn = (read: Read) => new Promise<void>(resolve => {
    const until = (at: number) => Math.max(0, Math.min(at, read.startedAt + MAX_WAIT_MS) - Date.now());
    const finish = () => {
      clearTimeout(timer);
      waits.delete(finish);
      resolve();
    };
    let timer = setTimeout(finish, until(Infinity));
    waits.add(finish);
    read.promise.then(result => {
      if (!waits.has(finish)) return;
      if (!result.ok) return finish();
      clearTimeout(timer);
      timer = setTimeout(finish, until(read.settledAt! + TAIL_GAP_MS));
    }, finish);
  });
  return {
    run(key: string, load: () => Promise<T>): Promise<T> {
      const previous = reads.get(key);
      if (!previous || (previous.settledAt !== undefined && !previous.tail && !resting(previous))) return start(key, load);
      if (previous.settledAt === undefined && previous.revision === revision()) return previous.promise;
      return previous.tail ??= turn(previous).then(() => {
        const latest = reads.get(key);
        return latest && latest !== previous && latest.settledAt === undefined && latest.revision === revision()
          ? latest.promise
          : start(key, load, true);
      });
    },
    clear() {
      reads.clear();
    },
    dispose() {
      reads.clear();
      for (const finish of [...waits]) finish();
    },
  };
}
