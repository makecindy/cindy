import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

interface Receipt {
  dir: string;
  scope: string;
  plugin: string;
  approval: string;
  size: number;
  ino: number;
  mtimeMs: number;
}

const REMOVAL_RECHECK_MS = 250;

interface PendingRemoval {
  assertCurrent?: () => void;
  onInvalidated?: (error: unknown) => void;
}

export class PluginDownloadCache {
  private tail: Promise<unknown> = Promise.resolve();
  private reserved = new Map<string, number>();
  private pins = new Map<string, number>();
  private receipts = new Map<string, Receipt>();
  private pendingRemovals = new Map<string, Set<PendingRemoval>>();
  private releaseWaiters = new Map<string, Set<() => void>>();
  constructor(private limit = 16 * 1024 ** 3) {}
  revokeAll() {
    this.receipts.clear();
  }
  revokePlugin(scope: string, plugin: string) {
    for (const [token, receipt] of this.receipts)
      if (receipt.scope === scope && receipt.plugin === plugin) this.receipts.delete(token);
  }

  private async locked<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.catch(() => {});
    return result;
  }
  private belongsToPlugin(dir: string, pluginRoot: string): boolean {
    return path.dirname(path.resolve(dir)) === pluginRoot;
  }
  private hasActiveUse(pluginRoot: string): boolean {
    for (const dir of this.pins.keys())
      if (this.belongsToPlugin(dir, pluginRoot)) return true;
    for (const dir of this.reserved.keys())
      if (this.belongsToPlugin(dir, pluginRoot)) return true;
    return false;
  }
  private hasCurrentRemoval(pluginRoot: string): boolean {
    const removals = this.pendingRemovals.get(pluginRoot);
    if (!removals) return false;
    for (const removal of removals) {
      if (!removal.assertCurrent) return true;
      try {
        removal.assertCurrent();
        return true;
      } catch (error) {
        removal.onInvalidated?.(error);
        continue;
      }
    }
    return false;
  }
  private revokeRootReceipts(pluginRoot: string) {
    for (const [token, receipt] of this.receipts)
      if (this.belongsToPlugin(receipt.dir, pluginRoot)) this.receipts.delete(token);
  }
  private waitForRelease(pluginRoot: string, removal: PendingRemoval): Promise<void> {
    const promise = new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setInterval> | undefined;
      const cleanup = () => {
        if (timer !== undefined) {
          clearInterval(timer);
          timer = undefined;
        }
        const set = this.releaseWaiters.get(pluginRoot);
        if (set) {
          set.delete(onRelease);
          if (set.size === 0) this.releaseWaiters.delete(pluginRoot);
        }
        if (removal.onInvalidated === onInvalidated) removal.onInvalidated = undefined;
      };
      const onRelease = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onInvalidated = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      let waiters = this.releaseWaiters.get(pluginRoot);
      if (!waiters) {
        waiters = new Set();
        this.releaseWaiters.set(pluginRoot, waiters);
      }
      waiters.add(onRelease);
      if (removal.assertCurrent) {
        removal.onInvalidated = onInvalidated;
        timer = setInterval(() => {
          try {
            removal.assertCurrent?.();
          } catch (error) {
            onInvalidated(error);
          }
        }, REMOVAL_RECHECK_MS);
        timer.unref?.();
      }
    });
    promise.catch(() => {});
    return promise;
  }
  private notifyRelease(pluginRoot: string) {
    const waiters = this.releaseWaiters.get(pluginRoot);
    if (!waiters) return;
    this.releaseWaiters.delete(pluginRoot);
    for (const resolve of waiters) resolve();
  }
  private forget(dir: string) {
    for (const [token, receipt] of this.receipts)
      if (receipt.dir === dir) this.receipts.delete(token);
  }
  async reserve(root: string, dir: string, bytes: number, replacing = false): Promise<void> {
    return this.locked(async () => {
      const pluginRoot = path.dirname(path.resolve(dir));
      if (this.hasCurrentRemoval(pluginRoot)) throw Error('Plugin cache is being removed');
      await fs.mkdir(root, { recursive: true });
      if ((await fs.realpath(root)) !== path.resolve(root)) throw Error('Unsafe cache root');
      const entries: Array<{ dir: string; bytes: number; time: number }> = [];
      let replacementBytes = bytes + 65536;
      for (const plugin of await fs.readdir(root, { withFileTypes: true })) {
        if (!plugin.isDirectory()) throw Error('Unsafe download cache');
        const pluginRoot = path.join(root, plugin.name);
        for (const artifact of await fs.readdir(pluginRoot, { withFileTypes: true })) {
          if (!artifact.isDirectory() || !/^[a-f0-9]{64}$/.test(artifact.name))
            throw Error('Unsafe download cache');
          const entryDir = path.join(pluginRoot, artifact.name);
          let size = 0,
            time = 0,
            partialSize = 0;
          for (const name of await fs.readdir(entryDir)) {
            const stat = await fs.lstat(path.join(entryDir, name));
            if (!stat.isFile()) throw Error('Unsafe download cache');
            size += stat.size;
            if (name === 'artifact.part') partialSize = stat.size;
            time = Math.max(time, stat.mtimeMs);
          }
          if (entryDir === dir)
            replacementBytes = size - partialSize + Math.max(bytes, partialSize) + 65536;
          entries.push({
            dir: entryDir,
            bytes: Math.max(size + 65536, this.reserved.get(entryDir) ?? 0),
            time,
          });
        }
      }
      const planned = Math.max(
        replacing ? replacementBytes : bytes + 65536,
        entries.find((e) => e.dir === dir)?.bytes ?? 0,
      );
      let total = entries.filter((e) => e.dir !== dir).reduce((sum, e) => sum + e.bytes, planned);
      for (const entry of entries.sort((a, b) => a.time - b.time)) {
        if (total <= this.limit) break;
        if (entry.dir === dir || this.reserved.has(entry.dir) || this.pins.has(entry.dir)) continue;
        await fs.rm(entry.dir, { recursive: true, force: true });
        this.forget(entry.dir);
        total -= entry.bytes;
      }
      if (total > this.limit) throw Error('Download cache is full');
      await fs.mkdir(dir, { recursive: true });
      if ((await fs.realpath(dir)) !== path.resolve(dir)) throw Error('Unsafe cache directory');
      if (this.hasCurrentRemoval(pluginRoot)) throw Error('Plugin cache is being removed');
      this.reserved.set(dir, planned);
    });
  }
  release(dir: string) {
    if (this.reserved.delete(dir)) this.notifyRelease(path.dirname(path.resolve(dir)));
  }
  async issue(dir: string, scope: string, plugin: string, approval: string): Promise<string> {
    return this.locked(async () => {
      const pluginRoot = path.dirname(path.resolve(dir));
      if (this.hasCurrentRemoval(pluginRoot)) throw Error('Plugin cache is being removed');
      const file = path.join(dir, 'artifact');
      const now = new Date();
      await fs.utimes(file, now, now);
      const stat = await fs.lstat(file);
      if (!stat.isFile() || (await fs.realpath(file)) !== file) throw Error('Unsafe artifact');
      if (this.hasCurrentRemoval(pluginRoot)) throw Error('Plugin cache is being removed');
      for (const [token, receipt] of this.receipts) {
        if (
          receipt.dir === dir &&
          receipt.scope === scope &&
          receipt.plugin === plugin &&
          receipt.approval === approval
        ) {
          Object.assign(receipt, { size: stat.size, ino: stat.ino, mtimeMs: stat.mtimeMs });
          return token;
        }
      }
      this.forget(dir);
      const token = randomUUID();
      this.receipts.set(token, {
        dir,
        scope,
        plugin,
        approval,
        size: stat.size,
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
      });
      return token;
    });
  }
  async acquire(token: string, scope: string, plugin: string, approval: string) {
    return this.locked(async () => {
      const receipt = this.receipts.get(token);
      if (
        !receipt ||
        receipt.scope !== scope ||
        receipt.plugin !== plugin ||
        receipt.approval !== approval
      )
        throw Error('Invalid download receipt');
      const pluginRoot = path.dirname(path.resolve(receipt.dir));
      if (this.hasCurrentRemoval(pluginRoot)) throw Error('Invalid download receipt');
      const file = path.join(receipt.dir, 'artifact');
      const stat = await fs.lstat(file);
      if (
        !stat.isFile() ||
        stat.size !== receipt.size ||
        stat.ino !== receipt.ino ||
        stat.mtimeMs !== receipt.mtimeMs ||
        (await fs.realpath(file)) !== file
      )
        throw Error('Artifact changed');
      const now = new Date();
      await fs.utimes(file, now, now);
      receipt.mtimeMs = (await fs.stat(file)).mtimeMs;
      if (this.receipts.get(token) !== receipt || this.hasCurrentRemoval(pluginRoot))
        throw Error('Download receipt revoked');
      this.pins.set(receipt.dir, (this.pins.get(receipt.dir) ?? 0) + 1);
      let released = false;
      return {
        path: file,
        release: () => {
          if (released) return;
          released = true;
          const count = (this.pins.get(receipt.dir) ?? 1) - 1;
          if (count) this.pins.set(receipt.dir, count);
          else this.pins.delete(receipt.dir);
          this.notifyRelease(pluginRoot);
        },
      };
    });
  }
  async removePlugin(root: string, assertCurrent?: () => void): Promise<void> {
    assertCurrent?.();
    const pluginRoot = path.resolve(root);
    const removal: PendingRemoval = { assertCurrent };
    let removals = this.pendingRemovals.get(pluginRoot);
    if (!removals) {
      removals = new Set();
      this.pendingRemovals.set(pluginRoot, removals);
    }
    removals.add(removal);
    try {
      let revoked = false;
      for (;;) {
        let wait: Promise<void> | undefined;
        const done = await this.locked(async () => {
          assertCurrent?.();
          if (!revoked) {
            this.revokeRootReceipts(pluginRoot);
            revoked = true;
          }
          if (this.hasActiveUse(pluginRoot)) {
            wait = this.waitForRelease(pluginRoot, removal);
            return false;
          }
          this.revokeRootReceipts(pluginRoot);
          await fs.rm(pluginRoot, { recursive: true, force: true });
          return true;
        });
        if (done) return;
        await wait;
        assertCurrent?.();
        while (this.hasActiveUse(pluginRoot)) {
          await this.waitForRelease(pluginRoot, removal);
          assertCurrent?.();
        }
      }
    } finally {
      removals.delete(removal);
      if (removals.size === 0) this.pendingRemovals.delete(pluginRoot);
    }
  }
}
