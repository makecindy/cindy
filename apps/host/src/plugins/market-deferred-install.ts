import { copyFile, mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export class MarketEngineBusy extends Error {}

interface DeferredInstall {
  check(): void;
  busy(): boolean;
  apply(file: string, check: () => void): Promise<unknown>;
  failed(): void;
}

export function createMarketDeferredInstalls(watch: (tick: () => void) => () => void) {
  type Entry = DeferredInstall & { file?: string; running?: Promise<void> };
  const items = new Map<string, Entry>();
  const pending = new Set<Promise<void>>();
  let unsubscribe: (() => void) | undefined;

  function track(promise: Promise<void>) {
    pending.add(promise);
    void promise.then(() => pending.delete(promise), () => pending.delete(promise));
    return promise;
  }

  function remove(key: string, entry: Entry) {
    if (items.get(key) === entry) items.delete(key);
    if (!items.size) { unsubscribe?.(); unsubscribe = undefined; }
  }

  async function release(entry: Entry) {
    const file = entry.file;
    entry.file = undefined;
    if (file) {
      await rm(file, { force: true });
      await rmdir(dirname(file));
    }
  }

  function cancel(key: string) {
    const entry = items.get(key);
    if (!entry) return;
    remove(key, entry);
    if (!entry.running) track(release(entry));
  }

  function check(key: string, entry: Entry) {
    if (items.get(key) !== entry) throw new Error('Deferred install superseded');
    entry.check();
  }

  async function apply(key: string, entry: Entry) {
    try {
      check(key, entry);
      if (entry.busy()) return;
      await entry.apply(entry.file!, () => check(key, entry));
    } catch (error) {
      if (error instanceof MarketEngineBusy && items.get(key) === entry) return;
      if (items.get(key) === entry) entry.failed();
    } finally {
      entry.running = undefined;
      if (items.get(key) !== entry) await release(entry);
    }
    remove(key, entry);
    await release(entry);
  }

  function tick() {
    for (const [key, entry] of items) {
      if (entry.file && !entry.running) {
        entry.running = track(Promise.resolve().then(() => apply(key, entry)));
      }
    }
  }

  return {
    cancel,
    activeCount: () => pending.size,
    async enqueue(key: string, source: string, job: DeferredInstall) {
      job.check();
      cancel(key);
      const entry: Entry = { ...job };
      items.set(key, entry);
      const stage = async () => {
        const dir = await mkdtemp(join(tmpdir(), 'cindy-market-deferred-'));
        const file = join(dir, 'package.cindy');
        try {
          check(key, entry);
          await copyFile(source, file);
          check(key, entry);
          entry.file = file;
          unsubscribe ??= watch(tick);
        } catch (error) {
          remove(key, entry);
          await rm(file, { force: true });
          await rmdir(dir);
          throw error;
        }
      };
      try { await track(stage()); }
      catch (error) { remove(key, entry); throw error; }
    },
    async clear() {
      for (const key of items.keys()) cancel(key);
      await Promise.allSettled([...pending]);
    },
    async drain() { tick(); await Promise.all([...pending]); },
  };
}
