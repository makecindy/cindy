import { expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PluginDownloadCache } from '../downloadCache';

it('charges retained targets plus replacement growth without double charging partial files', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'download-replace-')));
  const dir = path.join(root, 'p', 'a'.repeat(64));
  const cache = new PluginDownloadCache(65536 + 200);
  try {
    await cache.reserve(root, dir, 100);
    await fs.writeFile(path.join(dir, 'artifact'), Buffer.alloc(100));
    cache.release(dir);
    await cache.reserve(root, dir, 100);
    await cache.reserve(root, dir, 100, true);
    await fs.writeFile(path.join(dir, 'artifact.part'), Buffer.alloc(60));
    await cache.reserve(root, dir, 100, true);
    await expect(cache.reserve(root, dir, 101, true)).rejects.toThrow('full');
    expect((await fs.stat(path.join(dir, 'artifact'))).size).toBe(100);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('reserves an 8 GiB question with metadata without allocating its contents', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'download-large-quota-')));
  const cache = new PluginDownloadCache();
  try {
    await cache.reserve(root, path.join(root, 'p', 'a'.repeat(64)), 8 * 1024 ** 3);
    await expect(cache.reserve(root, path.join(root, 'p', 'b'.repeat(64)), 8 * 1024 ** 3)).rejects.toThrow('full');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('shares quota across plugins, protects reserved/pinned files, and revokes evicted receipts', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'download-quota-test-')));
  const cache = new PluginDownloadCache(148000);
  const a = path.join(root, 'p', 'a'.repeat(64)),
    b = path.join(root, 'q', 'b'.repeat(64)),
    c = path.join(root, 'r', 'c'.repeat(64));
  try {
    await cache.reserve(root, a, 10000);
    await expect(cache.reserve(root, b, 10000)).rejects.toThrow('full');
    await fs.writeFile(path.join(a, 'artifact'), Buffer.alloc(10000));
    const token = await cache.issue(a, 'owner', 'p', 'approved');
    cache.release(a);
    const lease = await cache.acquire(token, 'owner', 'p', 'approved');
    await cache.reserve(root, b, 4000);
    await expect(cache.reserve(root, c, 4000)).rejects.toThrow('full');
    expect(await fs.readFile(lease.path)).toHaveLength(10000);
    cache.revokeAll();
    await expect(cache.acquire(token, 'owner', 'p', 'approved')).rejects.toThrow(
      'Invalid download receipt',
    );
    lease.release();
    const retainedToken = await cache.issue(a, 'owner', 'p', 'approved');
    cache.release(b);
    await fs.writeFile(path.join(b, 'artifact'), Buffer.alloc(80000));
    const newer = new Date(Date.now() + 60000);
    await fs.utimes(path.join(b, 'artifact'), newer, newer);
    await cache.reserve(root, c, 4000);
    await expect(fs.stat(a)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(cache.acquire(retainedToken, 'owner', 'p', 'approved')).rejects.toThrow();
    await expect(cache.acquire(token, 'owner', 'p', 'approved')).rejects.toThrow();
    cache.release(c);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('waits for all active leases including duplicate releases before removing plugin files while keeping other plugins readable', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'download-remove-leases-')));
  const pluginP = path.join(root, 'p');
  const dirP = path.join(pluginP, 'a'.repeat(64));
  const dirQ = path.join(root, 'q', 'b'.repeat(64));
  const cache = new PluginDownloadCache();
  try {
    await cache.reserve(root, dirP, 7);
    await fs.writeFile(path.join(dirP, 'artifact'), 'alpha-1');
    const tokenP = await cache.issue(dirP, 'owner', 'p', 'approved');
    cache.release(dirP);

    await cache.reserve(root, dirQ, 6);
    await fs.writeFile(path.join(dirQ, 'artifact'), 'beta-1');
    const tokenQ = await cache.issue(dirQ, 'owner', 'q', 'approved');
    cache.release(dirQ);

    const lease1 = await cache.acquire(tokenP, 'owner', 'p', 'approved');
    const lease2 = await cache.acquire(tokenP, 'owner', 'p', 'approved');

    let removed = false;
    const removal = cache.removePlugin(pluginP).then(() => {
      removed = true;
    });

    await expect(cache.acquire(tokenP, 'owner', 'p', 'approved')).rejects.toThrow(
      'Invalid download receipt',
    );
    expect(removed).toBe(false);
    expect(await fs.readFile(lease1.path, 'utf8')).toBe('alpha-1');
    expect(await fs.readFile(lease2.path, 'utf8')).toBe('alpha-1');

    const leaseQ1 = await cache.acquire(tokenQ, 'owner', 'q', 'approved');
    expect(await fs.readFile(leaseQ1.path, 'utf8')).toBe('beta-1');
    leaseQ1.release();

    lease1.release();
    lease1.release();
    const leaseQ2 = await cache.acquire(tokenQ, 'owner', 'q', 'approved');
    expect(await fs.readFile(leaseQ2.path, 'utf8')).toBe('beta-1');
    leaseQ2.release();
    expect(removed).toBe(false);
    expect(await fs.readFile(lease2.path, 'utf8')).toBe('alpha-1');

    lease2.release();
    await removal;
    expect(removed).toBe(true);
    await expect(fs.stat(pluginP)).rejects.toMatchObject({ code: 'ENOENT' });

    const leaseQ3 = await cache.acquire(tokenQ, 'owner', 'q', 'approved');
    expect(await fs.readFile(leaseQ3.path, 'utf8')).toBe('beta-1');
    leaseQ3.release();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('waits for reserved downloads to release without stalling other plugins and frees quota for reinstall', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'download-remove-reserved-')));
  const pluginP = path.join(root, 'p');
  const dirP = path.join(pluginP, 'a'.repeat(64));
  const dirQ = path.join(root, 'q', 'b'.repeat(64));
  const cache = new PluginDownloadCache(2 * (65536 + 200));
  let partHandle: fs.FileHandle | null = null;
  try {
    await cache.reserve(root, dirP, 100);
    const partPath = path.join(dirP, 'artifact.part');
    partHandle = await fs.open(partPath, 'w');
    await partHandle.write('partial');

    let removed = false;
    const removal = cache.removePlugin(pluginP).then(() => {
      removed = true;
    });

    await cache.reserve(root, dirQ, 100);
    await fs.writeFile(path.join(dirQ, 'artifact'), Buffer.alloc(100, 0x62));
    const tokenQ = await cache.issue(dirQ, 'owner', 'q', 'approved');
    cache.release(dirQ);
    const leaseQ = await cache.acquire(tokenQ, 'owner', 'q', 'approved');
    expect(await fs.readFile(leaseQ.path)).toHaveLength(100);
    leaseQ.release();

    expect(removed).toBe(false);
    expect((await fs.stat(partPath)).isFile()).toBe(true);
    await partHandle.write('-tail');
    await partHandle.close();
    partHandle = null;

    cache.release(dirP);
    await removal;
    expect(removed).toBe(true);
    await expect(fs.stat(pluginP)).rejects.toMatchObject({ code: 'ENOENT' });

    await cache.reserve(root, dirP, 100);
    expect((await fs.stat(dirP)).isDirectory()).toBe(true);
    cache.release(dirP);
  } finally {
    await partHandle?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('aborts stale removal when assertCurrent fails while waiting and lets a valid generation remove later', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'download-remove-stale-')));
  const pluginP = path.join(root, 'p');
  const dirP = path.join(pluginP, 'a'.repeat(64));
  const cache = new PluginDownloadCache();
  try {
    await cache.reserve(root, dirP, 8);
    await fs.writeFile(path.join(dirP, 'artifact'), 'gen1-old');
    const oldToken = await cache.issue(dirP, 'owner', 'p', 'v1');
    cache.release(dirP);
    const oldLease = await cache.acquire(oldToken, 'owner', 'p', 'v1');

    let gen1Current = true;
    const oldRemoval = cache.removePlugin(pluginP, () => {
      if (!gen1Current) throw new Error('stale generation');
    });
    const oldResult = oldRemoval.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    await expect(cache.acquire(oldToken, 'owner', 'p', 'v1')).rejects.toThrow(
      'Invalid download receipt',
    );

    gen1Current = false;
    await fs.writeFile(path.join(dirP, 'artifact'), 'gen2-new');
    const newToken = await cache.issue(dirP, 'owner', 'p', 'v2');
    const newLease = await cache.acquire(newToken, 'owner', 'p', 'v2');

    oldLease.release();
    const settled = await oldResult;
    expect(settled.ok).toBe(false);
    if (!settled.ok) expect((settled.error as Error).message).toBe('stale generation');

    expect(await fs.readFile(newLease.path, 'utf8')).toBe('gen2-new');
    newLease.release();

    const verifiedLease = await cache.acquire(newToken, 'owner', 'p', 'v2');
    expect(await fs.readFile(verifiedLease.path, 'utf8')).toBe('gen2-new');
    verifiedLease.release();

    await cache.removePlugin(pluginP, () => {});
    await expect(fs.stat(pluginP)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(cache.acquire(newToken, 'owner', 'p', 'v2')).rejects.toThrow(
      'Invalid download receipt',
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each(['lease', 'reservation'] as const)(
  'exits a stale removePlugin without waiting for %s release while keeping active files intact',
  async (holdKind) => {
    vi.useFakeTimers();
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'download-remove-timeout-')));
    const pluginP = path.join(root, 'p');
    const dirA = path.join(pluginP, 'a'.repeat(64));
    const dirB = path.join(pluginP, 'b'.repeat(64));
    const cache = new PluginDownloadCache();
    let heldLease: { path: string; release(): void } | null = null;
    let heldReservation = false;
    try {
      await cache.reserve(root, dirA, 8);
      if (holdKind === 'lease') {
        await fs.writeFile(path.join(dirA, 'artifact'), 'held-val');
        const token = await cache.issue(dirA, 'owner', 'p', 'v1');
        cache.release(dirA);
        heldLease = await cache.acquire(token, 'owner', 'p', 'v1');
      } else {
        await fs.writeFile(path.join(dirA, 'artifact.part'), 'partial!');
        heldReservation = true;
      }

      let gen1Current = true;
      const oldRemoval = cache.removePlugin(pluginP, () => {
        if (!gen1Current) throw new Error('stale generation');
      });
      const oldResult = oldRemoval.then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );

      await expect(cache.reserve(root, dirB, 8)).rejects.toThrow('being removed');

      let stillPending = true;
      void oldResult.then(() => {
        stillPending = false;
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(stillPending).toBe(true);

      gen1Current = false;
      await vi.advanceTimersByTimeAsync(250);
      await Promise.resolve();
      expect(stillPending).toBe(false);
      const settled = await oldResult;
      expect(settled.ok).toBe(false);
      if (!settled.ok) expect((settled.error as Error).message).toBe('stale generation');

      expect(await fs.readFile(path.join(dirA, holdKind === 'lease' ? 'artifact' : 'artifact.part'), 'utf8'))
        .toBe(holdKind === 'lease' ? 'held-val' : 'partial!');

      await cache.reserve(root, dirB, 8);
      await fs.writeFile(path.join(dirB, 'artifact'), 'gen2-ok!');
      const tokenB = await cache.issue(dirB, 'owner', 'p', 'v2');
      cache.release(dirB);
      const leaseB = await cache.acquire(tokenB, 'owner', 'p', 'v2');
      expect(await fs.readFile(leaseB.path, 'utf8')).toBe('gen2-ok!');
      leaseB.release();

      heldLease?.release();
      heldLease = null;
      if (heldReservation) {
        cache.release(dirA);
        heldReservation = false;
      }
      await cache.removePlugin(pluginP, () => {});
      await expect(fs.stat(pluginP)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      heldLease?.release();
      if (heldReservation) cache.release(dirA);
      vi.useRealTimers();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);
