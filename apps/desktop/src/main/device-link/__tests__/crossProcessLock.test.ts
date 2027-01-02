import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

vi.mock('../../logger', () => ({
  createLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));

import {
  __testing,
  withCrossProcessLock as withAdvisoryCrossProcessLock,
  withSecurityBoundaryLock as withCrossProcessLock,
} from '../crossProcessLock';

let dir: string;

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cross-process-lock-'));
});

afterEach(() => {
  __testing.setProcessIdentityProbeOverride(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

async function writeStaleLock(lock: string): Promise<void> {
  await fsp.writeFile(lock, JSON.stringify({ pid: 424_242, startedAt: 1 }), 'utf8');
  const old = new Date(Date.now() - 60_000);
  await fsp.utimes(lock, old, old);
}

async function writeStaleStrictLock(lock: string): Promise<void> {
  __testing.setProcessIdentityProbeOverride(async () => ({ status: 'missing' }));
  await fsp.writeFile(
    lock,
    JSON.stringify({
      pid: 424_242,
      startedAt: 1,
      nonce: '00000000-0000-4000-8000-000000000001',
      processStartIdentity: 'start-ms:1',
      state: 'held',
    }),
    'utf8',
  );
  const old = new Date(Date.now() - 60_000);
  await fsp.utimes(lock, old, old);
}

async function writeStaleReclaimGate(lock: string): Promise<void> {
  __testing.setProcessIdentityProbeOverride(async () => ({ status: 'missing' }));
  const gate = `${lock}.reclaim`;
  await fsp.writeFile(
    gate,
    JSON.stringify({ pid: 424_242, startedAt: 1, nonce: 'stale-gate' }),
    'utf8',
  );
  const old = new Date(Date.now() - 60_000);
  await fsp.utimes(gate, old, old);
}

describe('advisory lock cancellation', () => {
  it('does not publish a lock or enter the task when already cancelled', async () => {
    const lock = path.join(dir, 'cancelled-lock');
    const controller = new AbortController();
    controller.abort();
    const task = vi.fn(async () => undefined);

    await expect(withAdvisoryCrossProcessLock(lock, { label: 'cancelled' }, task, controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(task).not.toHaveBeenCalled();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it.each(['acquired', 'busy'] as const)('cancels at the %s boundary without leaking or removing another owner', async (state) => {
    const lock = path.join(dir, 'cancelled-lock');
    const ownerRecord = JSON.stringify({ pid: process.pid, nonce: 'existing-owner' });
    if (state === 'busy') await fsp.writeFile(lock, ownerRecord);
    const controller = new AbortController();
    const task = vi.fn(async () => undefined);
    const originalOpen = fsp.open;
    const openSpy = vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
      try {
        return await originalOpen(...args);
      } finally {
        if (args[0] === lock) controller.abort();
      }
    });
    try {
      await expect(withAdvisoryCrossProcessLock(lock, { label: 'cancelled', waitMs: 0 }, task, controller.signal))
        .rejects.toMatchObject({ name: 'AbortError' });
      expect(task).not.toHaveBeenCalled();
      if (state === 'busy') {
        expect(await fsp.readFile(lock, 'utf8')).toBe(ownerRecord);
        await fsp.rm(lock);
      } else {
        await expect(fsp.stat(lock)).rejects.toMatchObject({ code: 'ENOENT' });
      }
    } finally {
      openSpy.mockRestore();
    }
    await expect(withAdvisoryCrossProcessLock(lock, { label: 'next' }, async (status) => status))
      .resolves.toEqual({ held: true });
  });
});

describe('接管陈旧锁', () => {
  it.each([
    ['advisory', 'directory', withAdvisoryCrossProcessLock],
    ['advisory', 'record', withAdvisoryCrossProcessLock],
    ['strict', 'directory', withCrossProcessLock],
    ['strict', 'record', withCrossProcessLock],
  ] as const)('retries a transient reclaim %s %s failure', async (_tier, phase, withLock) => {
    const lock = path.join(dir, 'lock');
    const gateDir = `${lock}.reclaim.d`;
    const originalMkdir = fsp.mkdir;
    const originalOpen = fsp.open;
    let gatePublicationAttempts = 0;
    const mkdirSpy = vi.spyOn(fsp, 'mkdir').mockImplementation((async (
      target: unknown,
      options?: unknown,
    ) => {
      if (phase === 'directory' && target === gateDir) {
        gatePublicationAttempts += 1;
        if (gatePublicationAttempts === 1) {
          throw Object.assign(new Error('reclaim directory disappeared'), { code: 'ENOENT' });
        }
      }
      return (originalMkdir as (...args: unknown[]) => Promise<unknown>)(target, options);
    }) as typeof fsp.mkdir);
    const openSpy = vi.spyOn(fsp, 'open').mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
      const target = args[0];
      if (
        phase === 'record'
        && typeof target === 'string'
        && path.dirname(target) === gateDir
        && args[1] === 'wx'
      ) {
        gatePublicationAttempts += 1;
        if (gatePublicationAttempts === 1) {
          throw Object.assign(new Error('reclaim directory disappeared'), { code: 'ENOENT' });
        }
      }
      return originalOpen(...args);
    }) as typeof fsp.open);

    try {
      await expect(
        withLock(lock, { label: 'transient-reclaim-dir' }, async (status) => status),
      ).resolves.toEqual({ held: true });
      expect(gatePublicationAttempts).toBe(2);
      expect(fs.existsSync(lock)).toBe(false);
    } finally {
      mkdirSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it('删得掉 → 接管成功,task 拿到 held=true', async () => {
    const lock = path.join(dir, 'lock');
    await writeStaleLock(lock);

    const status = await withAdvisoryCrossProcessLock(
      lock,
      { label: 'test', waitMs: 200 },
      async (s) => s,
    );

    expect(status).toEqual({ held: true });
  });

  it('锁文件删不掉 → 立刻降级返回,不空转到超时(更不无限循环)', async () => {
    const lock = path.join(dir, 'lock');
    await writeStaleLock(lock);
    const originalRename = fsp.rename;
    let renameAttempts = 0;
    const spy = vi.spyOn(fsp, 'rename').mockImplementation((async (
      from: unknown,
      to: unknown,
    ) => {
      if (from === lock && typeof to === 'string' && to.startsWith(`${lock}.stale-`)) {
        renameAttempts += 1;
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }
      return (originalRename as (...args: unknown[]) => Promise<unknown>)(from, to);
    }) as typeof fsp.rename);
    try {
      const started = performance.now();
      const status = await withAdvisoryCrossProcessLock(
        lock,
        { label: 'test', waitMs: 5_000 },
        async (s) => s,
      );
      const elapsed = performance.now() - started;

      expect(status).toEqual({ held: false, reason: 'busy' });
      expect(elapsed).toBeLessThan(2_000);
      expect(renameAttempts).toBe(1);
      expect(fs.existsSync(lock)).toBe(true);
      expect(fs.existsSync(`${lock}.reclaim`)).toBe(false);
    } finally {
      spy.mockRestore();
    }

    expect(fs.existsSync(lock)).toBe(true);
  });

  it('advisory release leaves no strict recovery artifacts and permits reacquisition', async () => {
    const lock = path.join(dir, 'advisory-lock');
    const gateDir = `${lock}.reclaim.d`;
    const originalRm = fsp.rm;
    let blockedGateDeletes = 0;
    let blockedGateFile: string | null = null;
    let allowBlockedGateDelete = false;
    const rmSpy = vi.spyOn(fsp, 'rm').mockImplementation((async (
      target: unknown,
      options?: unknown,
    ) => {
      if (
        typeof target === 'string'
        && path.dirname(target) === gateDir
        && path.basename(target).startsWith('gate-')
        && path.basename(target).endsWith('.json')
      ) {
        blockedGateFile ??= target;
        if (target === blockedGateFile && !allowBlockedGateDelete) {
          blockedGateDeletes += 1;
          throw Object.assign(new Error('gate temporarily busy'), { code: 'EBUSY' });
        }
      }
      return (originalRm as (...args: unknown[]) => Promise<unknown>)(target, options);
    }) as typeof fsp.rm);

    try {
      await expect(
        withAdvisoryCrossProcessLock(lock, { label: 'first' }, async (s) => s),
      ).resolves.toEqual({ held: true });
      expect(blockedGateDeletes).toBe(3);
      expect(fs.readdirSync(gateDir)).toEqual(expect.arrayContaining([
        expect.stringMatching(/^gate-.*\.json$/),
        expect.stringMatching(/^gate-.*\.json\.released$/),
      ]));
      await expect(
        withAdvisoryCrossProcessLock(lock, { label: 'second' }, async (s) => s),
      ).resolves.toEqual({ held: true });
      expect(blockedGateDeletes).toBeGreaterThan(3);
      expect(fs.readdirSync(gateDir)).toEqual(expect.arrayContaining([
        expect.stringMatching(/^gate-.*\.json$/),
        expect.stringMatching(/^gate-.*\.json\.released$/),
      ]));
      allowBlockedGateDelete = true;
      await expect(
        withAdvisoryCrossProcessLock(lock, { label: 'third' }, async (s) => s),
      ).resolves.toEqual({ held: true });
    } finally {
      rmSpy.mockRestore();
    }

    const artifacts = fs.readdirSync(dir).flatMap((entry) => {
      const candidate = path.join(dir, entry);
      return fs.statSync(candidate).isDirectory()
        ? fs.readdirSync(candidate).map((child) => path.join(entry, child))
        : [entry];
    });
    expect(artifacts).toEqual([]);
  });

  it('keeps the advisory canonical lock as a legacy-readable file', async () => {
    const lock = path.join(dir, 'advisory-lock');

    await withAdvisoryCrossProcessLock(lock, { label: 'shape' }, async (status) => {
      expect(status).toEqual({ held: true });
      expect((await fsp.lstat(lock)).isFile()).toBe(true);
      expect(JSON.parse(await fsp.readFile(lock, 'utf8'))).toMatchObject({
        pid: process.pid,
        nonce: expect.any(String),
      });
    });
  });

  it('does not use strict hard-link publication on the advisory hot path', async () => {
    const lock = path.join(dir, 'advisory-lock');
    const linkSpy = vi.spyOn(fsp, 'link');
    try {
      await expect(
        withAdvisoryCrossProcessLock(lock, { label: 'lightweight' }, async (status) => status),
      ).resolves.toEqual({ held: true });
      expect(linkSpy).not.toHaveBeenCalled();
    } finally {
      linkSpy.mockRestore();
    }
  });

  it('advisory release does not remove a successor with a different nonce', async () => {
    const lock = path.join(dir, 'advisory-lock');
    const successor = {
      pid: process.pid,
      startedAt: Date.now(),
      nonce: '00000000-0000-4000-8000-000000000002',
    };

    await withAdvisoryCrossProcessLock(lock, { label: 'predecessor' }, async (status) => {
      expect(status).toEqual({ held: true });
      await fsp.writeFile(lock, JSON.stringify(successor), 'utf8');
    });

    expect(JSON.parse(await fsp.readFile(lock, 'utf8'))).toEqual(successor);
  });

  it('does not reclaim a stale advisory lock while its owner pid is still alive', async () => {
    const lock = path.join(dir, 'advisory-lock');
    await fsp.writeFile(
      lock,
      JSON.stringify({
        pid: process.pid,
        startedAt: 1,
        nonce: '00000000-0000-4000-8000-000000000003',
      }),
      'utf8',
    );
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(lock, old, old);

    await expect(
      withAdvisoryCrossProcessLock(
        lock,
        { label: 'live-owner', waitMs: 100 },
        async (status) => status,
      ),
    ).resolves.toEqual({ held: false, reason: 'busy' });
    expect(fs.existsSync(lock)).toBe(true);
  });

  it('recovers a same-process advisory record after release rename fails', async () => {
    const lock = path.join(dir, 'advisory-lock');
    const originalRename = fsp.rename;
    let failedRelease = false;
    const spy = vi.spyOn(fsp, 'rename').mockImplementation((async (
      from: unknown,
      to: unknown,
    ) => {
      if (
        !failedRelease
        && from === lock
        && typeof to === 'string'
        && to.startsWith(`${lock}.release-`)
      ) {
        failedRelease = true;
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }
      return (originalRename as (...args: unknown[]) => Promise<unknown>)(from, to);
    }) as typeof fsp.rename);
    try {
      await expect(
        withAdvisoryCrossProcessLock(lock, { label: 'first' }, async (status) => status),
      ).resolves.toEqual({ held: true });
      expect(fs.existsSync(lock)).toBe(true);

      await expect(
        withAdvisoryCrossProcessLock(lock, { label: 'second' }, async (status) => status),
      ).resolves.toEqual({ held: true });
    } finally {
      spy.mockRestore();
    }

    expect(fs.existsSync(lock)).toBe(false);
  });

  it('advisory release gate prevents a successor replacement race', async () => {
    const lock = path.join(dir, 'advisory-lock');
    const releaseFirstTask = deferred();
    const firstTaskStarted = deferred();
    const releaseRenameStarted = deferred();
    const allowReleaseRename = deferred();
    const originalRename = fsp.rename;
    let blockedRelease = false;
    const spy = vi.spyOn(fsp, 'rename').mockImplementation((async (
      from: unknown,
      to: unknown,
    ) => {
      if (
        !blockedRelease
        && from === lock
        && typeof to === 'string'
        && to.startsWith(`${lock}.release-`)
      ) {
        blockedRelease = true;
        releaseRenameStarted.resolve();
        await allowReleaseRename.promise;
      }
      return (originalRename as (...args: unknown[]) => Promise<unknown>)(from, to);
    }) as typeof fsp.rename);

    try {
      const first = withAdvisoryCrossProcessLock(
        lock,
        { label: 'first', waitMs: 500 },
        async (status) => {
          expect(status).toEqual({ held: true });
          firstTaskStarted.resolve();
          await releaseFirstTask.promise;
          return status;
        },
      );
      await firstTaskStarted.promise;
      releaseFirstTask.resolve();
      await releaseRenameStarted.promise;

      await fsp.rm(lock, { force: true });
      await fsp.writeFile(
        lock,
        JSON.stringify({
          pid: process.pid,
          startedAt: Date.now(),
          nonce: '00000000-0000-4000-8000-000000000004',
        }),
        'utf8',
      );

      await expect(
        withAdvisoryCrossProcessLock(
          lock,
          { label: 'third', waitMs: 100 },
          async (status) => status,
        ),
      ).resolves.toEqual({ held: false, reason: 'busy' });

      allowReleaseRename.resolve();
      await expect(first).resolves.toEqual({ held: true });
      expect(JSON.parse(await fsp.readFile(lock, 'utf8'))).toMatchObject({
        nonce: '00000000-0000-4000-8000-000000000004',
      });
    } finally {
      allowReleaseRename.resolve();
      releaseFirstTask.resolve();
      spy.mockRestore();
    }
  });

  it('reclaims a crashed reclaim gate before taking over the stale lock', async () => {
    const lock = path.join(dir, 'lock');
    await writeStaleStrictLock(lock);
    await writeStaleReclaimGate(lock);

    const status = await withCrossProcessLock(lock, { label: 'test', waitMs: 500 }, async (s) => s);

    expect(status).toEqual({ held: true });
    expect(fs.existsSync(`${lock}.reclaim`)).toBe(false);
  });

  it.each(['', '{not-json'])('keeps a stale legacy malformed lock fail-closed: %j', async (content) => {
    const lock = path.join(dir, 'lock');
    await fsp.writeFile(lock, content, 'utf8');
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(lock, old, old);

    await expect(
      withCrossProcessLock(
        lock,
        { label: 'test', waitMs: 100 },
        async (s) => s,
      ),
    ).resolves.toEqual({ held: false, reason: 'busy' });
  });

  it('keeps a stale legacy lock when its pid started before the lock file', async () => {
    const lock = path.join(dir, 'lock');
    await fsp.writeFile(lock, JSON.stringify({ pid: process.pid, startedAt: 1 }), 'utf8');
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(lock, old, old);

    await expect(
      withCrossProcessLock(lock, { label: 'test', waitMs: 100 }, async (s) => s),
    ).resolves.toEqual({ held: false, reason: 'busy' });
  });

  it('reclaims a lock when the recorded process identity no longer matches the live pid', async () => {
    const lock = path.join(dir, 'lock');
    await fsp.writeFile(lock, '{}', 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 2_100));
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      if (!child.pid) throw new Error('child pid missing');
      __testing.setProcessIdentityProbeOverride(async (pid) => ({
        status: 'found',
        identity: { key: `start-ms:${pid + 10_000}`, startedAtMs: pid + 10_000 },
      }));
      await fsp.writeFile(
        lock,
        JSON.stringify({
          pid: child.pid,
          startedAt: 1,
          processStartIdentity: 'start-ms:1',
          nonce: '00000000-0000-4000-8000-000000000001',
          state: 'held',
        }),
        'utf8',
      );
      const old = new Date(Date.now() - 60_000);
      await fsp.utimes(lock, old, old);

      await expect(
        withCrossProcessLock(lock, { label: 'test', waitMs: 1_000 }, async (s) => s),
      ).resolves.toEqual({ held: true });
    } finally {
      child.kill();
    }
  }, 15_000);

  it('reclaims a self-pid lock whose recorded identity was from a reused pid', async () => {
    const lock = path.join(dir, 'lock');
    __testing.setProcessIdentityProbeOverride(async () => ({
      status: 'found',
      identity: { key: 'start-ms:10000', startedAtMs: 10_000 },
    }));
    await fsp.writeFile(
      lock,
      JSON.stringify({
        pid: process.pid,
        startedAt: 1,
        processStartIdentity: 'start-ms:1',
        nonce: '00000000-0000-4000-8000-000000000001',
        state: 'held',
      }),
      'utf8',
    );
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(lock, old, old);

    await expect(
      withCrossProcessLock(lock, { label: 'test', waitMs: 1_000 }, async (s) => s),
    ).resolves.toEqual({ held: true });
  }, 15_000);

  it('retries a transient release deletion failure', async () => {
    const lock = path.join(dir, 'lock');
    const originalRm = fsp.rm;
    let failed = false;
    const spy = vi.spyOn(fsp, 'rm').mockImplementation((async (target: unknown, options?: unknown) => {
      if (target === lock && !failed) {
        failed = true;
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }
      return (originalRm as (...args: unknown[]) => Promise<unknown>)(target, options);
    }) as typeof fsp.rm);
    try {
      await expect(
        withCrossProcessLock(lock, { label: 'test', waitMs: 500 }, async (s) => s),
      ).resolves.toEqual({ held: true });
    } finally {
      spy.mockRestore();
    }
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('recovers a released record after deletion stays unavailable', async () => {
    const lock = path.join(dir, 'lock');
    const originalRename = fsp.rename;
    const spy = vi.spyOn(fsp, 'rename').mockImplementation((async (
      from: unknown,
      to: unknown,
    ) => {
      if (from === lock && typeof to === 'string' && to.startsWith(`${lock}.release-`)) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      }
      return (originalRename as (...args: unknown[]) => Promise<unknown>)(from, to);
    }) as typeof fsp.rename);
    try {
      await expect(
        withCrossProcessLock(lock, { label: 'test', waitMs: 500 }, async (s) => s),
      ).resolves.toEqual({ held: true });
    } finally {
      spy.mockRestore();
    }
    expect(fs.existsSync(lock)).toBe(true);

    await expect(
      withCrossProcessLock(lock, { label: 'test', waitMs: 500 }, async (s) => s),
    ).resolves.toEqual({ held: true });
  });

  it.each([
    { takeoverMs: 100, expected: { held: true } },
    { takeoverMs: 1_001, expected: { held: false, reason: 'busy' } },
  ])('retries when a released lock disappears during stale takeover ($takeoverMs ms)', async ({ takeoverMs, expected }) => {
    const lock = path.join(dir, 'lock');
    await fsp.writeFile(
      lock,
      JSON.stringify({
        pid: process.pid,
        startedAt: 1,
        nonce: '00000000-0000-4000-8000-000000000001',
        processStartIdentity: 'start-ms:1',
        state: 'released',
      }),
      'utf8',
    );
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(lock, old, old);

    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const originalRename = fsp.rename;

    let removedByRacingOwner = false;
    const race = vi.spyOn(fsp, 'rename').mockImplementation((async (
      from: unknown,
      to: unknown,
    ) => {
      if (
        !removedByRacingOwner
        && from === lock
        && typeof to === 'string'
        && to.startsWith(`${lock}.reclaim-`)
      ) {
        removedByRacingOwner = true;
        await fsp.rm(lock, { force: true });
        now += takeoverMs;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return (originalRename as (...args: unknown[]) => Promise<unknown>)(from, to);
    }) as typeof fsp.rename);
    try {
      await expect(
        withCrossProcessLock(lock, { label: 'waiter', waitMs: 1_000 }, async (s) => s),
      ).resolves.toEqual(expected);
    } finally {
      race.mockRestore();
      clock.mockRestore();
    }
    expect(removedByRacingOwner).toBe(true);
  });

  it('keeps a stale lock when process liveness cannot be proven', async () => {
    const lock = path.join(dir, 'lock');
    const identity = await __testing.getProcessIdentity(process.pid);
    if (!identity) throw new Error('current process identity unavailable in test');
    await fsp.writeFile(
      lock,
      JSON.stringify({
        pid: process.pid,
        startedAt: 1,
        nonce: 'live-owner',
        processStartIdentity: identity.key,
        state: 'held',
      }),
      'utf8',
    );
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(lock, old, old);
    const kill = vi.spyOn(process, 'kill').mockImplementation((() => {
      throw Object.assign(new Error('liveness query unavailable'), { code: 'EACCES' });
    }) as typeof process.kill);
    try {
      await expect(
        withCrossProcessLock(
          lock,
          {
            label: 'strict',
            waitMs: 100,
          },
          async (s) => s,
        ),
      ).resolves.toEqual({ held: false, reason: 'busy' });
    } finally {
      kill.mockRestore();
    }
    expect(fs.existsSync(lock)).toBe(true);
  });

  it.each(['unknown-format', 'bogus-state'])('keeps an unverifiable strict record fail-closed: %s', async (value) => {
    const lock = path.join(dir, 'lock');
    const identity = value === 'unknown-format' ? value : undefined;
    await fsp.writeFile(
      lock,
      JSON.stringify({
        pid: process.pid,
        startedAt: 1,
        nonce: '00000000-0000-4000-8000-000000000001',
        ...(identity ? { processStartIdentity: identity } : { state: value }),
      }),
      'utf8',
    );
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(lock, old, old);

    await expect(
      withCrossProcessLock(
        lock,
        { label: 'strict', waitMs: 100 },
        async (s) => s,
      ),
    ).resolves.toEqual({ held: false, reason: 'busy' });
    expect(fs.existsSync(lock)).toBe(true);
  });

  it.each([
    { label: 'missing nonce', omit: 'nonce' },
    { label: 'null nonce', nonce: null },
    { label: 'unknown nonce', nonce: 'unknown-format' },
    { label: 'missing identity', omit: 'processStartIdentity' },
    { label: 'zero identity', processStartIdentity: 'start-ms:0' },
    { label: 'negative ticks identity', processStartIdentity: '-621355968000000001' },
    { label: 'missing state', omit: 'state' },
  ])('keeps a strict record with $label fail-closed', async (variant) => {
    const lock = path.join(dir, 'lock');
    const identity = await __testing.getProcessIdentity(process.pid);
    if (!identity) throw new Error('current process identity unavailable in test');
    const record: Record<string, unknown> = {
      pid: process.pid,
      startedAt: 1,
      nonce: '00000000-0000-4000-8000-000000000001',
      processStartIdentity: identity.key,
      state: 'held',
    };
    if (variant.omit) delete record[variant.omit];
    if (Object.prototype.hasOwnProperty.call(variant, 'nonce')) record.nonce = variant.nonce;
    if (variant.processStartIdentity !== undefined) {
      record.processStartIdentity = variant.processStartIdentity;
    }
    await fsp.writeFile(lock, JSON.stringify(record), 'utf8');
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(lock, old, old);

    await expect(
      withCrossProcessLock(
        lock,
        { label: 'strict', waitMs: 100 },
        async (s) => s,
      ),
    ).resolves.toEqual({ held: false, reason: 'busy' });
    expect(fs.existsSync(lock)).toBe(true);
  });

  it.each([
    { takeoverMs: 100, expectedTakeovers: 3 },
    { takeoverMs: 2_500, expectedTakeovers: 1 },
  ])('bounds repeated successful stale takeovers by time and count ($takeoverMs ms)', async ({ takeoverMs, expectedTakeovers }) => {
    const lock = path.join(dir, 'lock');
    await writeStaleStrictLock(lock);
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const originalRename = fsp.rename;
    let takeovers = 0;
    const spy = vi.spyOn(fsp, 'rename').mockImplementation((async (
      from: unknown,
      to: unknown,
    ) => {
      const result = await (originalRename as (...args: unknown[]) => Promise<unknown>)(from, to);
      if (from === lock && typeof to === 'string' && to.startsWith(`${lock}.reclaim-`)) {
        takeovers += 1;
        now += takeoverMs;
        await writeStaleStrictLock(lock);
      }
      return result;
    }) as typeof fsp.rename);
    try {
      const started = Date.now();
      await expect(
        withCrossProcessLock(lock, { label: 'churn', waitMs: 2_000 }, async (s) => s),
      ).resolves.toEqual({ held: false, reason: 'busy' });
      expect(takeovers).toBe(expectedTakeovers);
      expect(Date.now() - started).toBe(takeoverMs * expectedTakeovers);
    } finally {
      spy.mockRestore();
      clock.mockRestore();
    }
  });

  it('publishes after the final stale takeover when the path stays empty', async () => {
    const lock = path.join(dir, 'lock');
    await writeStaleStrictLock(lock);
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const originalRename = fsp.rename;
    let takeovers = 0;
    const spy = vi.spyOn(fsp, 'rename').mockImplementation((async (
      from: unknown,
      to: unknown,
    ) => {
      const result = await (originalRename as (...args: unknown[]) => Promise<unknown>)(from, to);
      if (from === lock && typeof to === 'string' && to.startsWith(`${lock}.reclaim-`)) {
        takeovers += 1;
        now += 100;
        if (takeovers < 3) await writeStaleStrictLock(lock);
      }
      return result;
    }) as typeof fsp.rename);
    try {
      await expect(
        withCrossProcessLock(lock, { label: 'final-takeover', waitMs: 2_000 }, async (s) => s),
      ).resolves.toEqual({ held: true });
      expect(takeovers).toBe(3);
    } finally {
      spy.mockRestore();
      clock.mockRestore();
    }
  });

  it('retries publication after the final takeover when Windows still reports the path busy', async () => {
    const lock = path.join(dir, 'lock');
    await writeStaleStrictLock(lock);
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const originalRename = fsp.rename;
    const originalLink = fsp.link;
    let takeovers = 0;
    let busyPublishes = 0;
    const renameSpy = vi.spyOn(fsp, 'rename').mockImplementation((async (
      from: unknown,
      to: unknown,
    ) => {
      const result = await (originalRename as (...args: unknown[]) => Promise<unknown>)(from, to);
      if (from === lock && typeof to === 'string' && to.startsWith(`${lock}.reclaim-`)) {
        takeovers += 1;
        now += 100;
        if (takeovers < 3) await writeStaleStrictLock(lock);
      }
      return result;
    }) as typeof fsp.rename);
    const linkSpy = vi.spyOn(fsp, 'link').mockImplementation((async (
      from: unknown,
      to: unknown,
    ) => {
      if (to === lock && takeovers === 3 && busyPublishes < 1) {
        busyPublishes += 1;
        throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
      }
      return (originalLink as (...args: unknown[]) => Promise<unknown>)(from, to);
    }) as typeof fsp.link);
    try {
      await expect(
        withCrossProcessLock(lock, { label: 'final-takeover-busy', waitMs: 2_000 }, async (s) => s),
      ).resolves.toEqual({ held: true });
      expect(takeovers).toBe(3);
      expect(busyPublishes).toBe(1);
    } finally {
      renameSpy.mockRestore();
      linkSpy.mockRestore();
      clock.mockRestore();
    }
  });

  it('recovers an own reclaim gate after rename and fsync both fail', async () => {
    const lock = path.join(dir, 'lock');
    const originalOpen = fsp.open;
    const originalRename = fsp.rename;
    const openSpy = vi.spyOn(fsp, 'open').mockImplementation((async (...args: any[]) => {
      const handle = await (originalOpen as (...inner: any[]) => Promise<any>)(...args);
      const file = args[0];
      if (typeof file === 'string' && file.startsWith(`${lock}.reclaim.candidate-`)) {
        const originalSync = handle.sync.bind(handle);
        let syncCount = 0;
        handle.sync = async () => {
          syncCount += 1;
          if (syncCount >= 2) throw Object.assign(new Error('fsync unavailable'), { code: 'EIO' });
          return originalSync();
        };
      }
      return handle;
    }) as typeof fsp.open);
    const renameSpy = vi.spyOn(fsp, 'rename').mockImplementation((async (
      from: unknown,
      to: unknown,
    ) => {
      if (from === `${lock}.reclaim` && typeof to === 'string' && to.startsWith(`${lock}.reclaim.release-`)) {
        throw Object.assign(new Error('rename unavailable'), { code: 'EBUSY' });
      }
      return (originalRename as (...args: unknown[]) => Promise<unknown>)(from, to);
    }) as typeof fsp.rename);
    try {
      await expect(
        withCrossProcessLock(lock, { label: 'test', waitMs: 500 }, async (s) => s),
      ).resolves.toEqual({ held: true });
    } finally {
      renameSpy.mockRestore();
      openSpy.mockRestore();
    }

    await expect(
      withCrossProcessLock(lock, { label: 'test', waitMs: 500 }, async (s) => s),
    ).resolves.toEqual({ held: true });
    expect(fs.existsSync(`${lock}.reclaim`)).toBe(false);
  });

  it('keeps a successor protected while the previous owner is releasing', async () => {
    const lock = path.join(dir, 'lock');
    const releaseFirstTask = deferred();
    const firstTaskStarted = deferred();
    const releaseRenameStarted = deferred();
    const allowReleaseRename = deferred();
    const secondTaskStarted = deferred();
    const releaseSecondTask = deferred();
    const originalRename = fsp.rename;
    let blockedRelease = false;
    const spy = vi.spyOn(fsp, 'rename').mockImplementation((async (
      from: unknown,
      to: unknown,
    ) => {
      if (
        !blockedRelease
        && from === lock
        && typeof to === 'string'
        && to.startsWith(`${lock}.release-`)
      ) {
        blockedRelease = true;
        releaseRenameStarted.resolve();
        await allowReleaseRename.promise;
      }
      return (originalRename as (...args: unknown[]) => Promise<unknown>)(from, to);
    }) as typeof fsp.rename);

    try {
      const first = withCrossProcessLock(
        lock,
        { label: 'first', waitMs: 500 },
        async (status) => {
          expect(status).toEqual({ held: true });
          firstTaskStarted.resolve();
          await releaseFirstTask.promise;
          return status;
        },
      );
      await firstTaskStarted.promise;
      releaseFirstTask.resolve();
      await releaseRenameStarted.promise;

      await expect(
        withCrossProcessLock(lock, { label: 'second', waitMs: 100 }, async (s) => s),
      ).resolves.toEqual({ held: false, reason: 'busy' });

      allowReleaseRename.resolve();
      await expect(first).resolves.toEqual({ held: true });

      const second = withCrossProcessLock(
        lock,
        { label: 'second', waitMs: 500 },
        async (status) => {
          expect(status).toEqual({ held: true });
          secondTaskStarted.resolve();
          await releaseSecondTask.promise;
          return status;
        },
      );
      await secondTaskStarted.promise;

      await expect(
        withCrossProcessLock(lock, { label: 'third', waitMs: 100 }, async (s) => s),
      ).resolves.toEqual({ held: false, reason: 'busy' });

      releaseSecondTask.resolve();
      await expect(second).resolves.toEqual({ held: true });
    } finally {
      allowReleaseRename.resolve();
      releaseFirstTask.resolve();
      releaseSecondTask.resolve();
      spy.mockRestore();
    }
  });

  it('does not remove a successor after the predecessor path disappeared', async () => {
    const lock = path.join(dir, 'lock');
    const firstTaskStarted = deferred();
    const releaseFirstTask = deferred();
    const secondTaskStarted = deferred();
    const releaseSecondTask = deferred();

    const first = withCrossProcessLock(
      lock,
      { label: 'first', waitMs: 500 },
      async (status) => {
        expect(status).toEqual({ held: true });
        firstTaskStarted.resolve();
        await releaseFirstTask.promise;
        return status;
      },
    );
    await firstTaskStarted.promise;
    await fsp.rm(lock, { force: true });

    const second = withCrossProcessLock(
      lock,
      { label: 'second', waitMs: 500 },
      async (status) => {
        expect(status).toEqual({ held: true });
        secondTaskStarted.resolve();
        await releaseSecondTask.promise;
        return status;
      },
    );
    await secondTaskStarted.promise;

    releaseFirstTask.resolve();
    await expect(first).resolves.toEqual({ held: true });
    await expect(
      withCrossProcessLock(lock, { label: 'third', waitMs: 100 }, async (s) => s),
    ).resolves.toEqual({ held: false, reason: 'busy' });

    releaseSecondTask.resolve();
    await expect(second).resolves.toEqual({ held: true });
  });

  it('recovers a main lock left held when release marking and gate publication fail', async () => {
    const lock = path.join(dir, 'lock');
    const originalOpen = fsp.open;
    const openSpy = vi.spyOn(fsp, 'open').mockImplementation((async (...args: any[]) => {
      const file = args[0];
      if (typeof file === 'string' && file.startsWith(`${lock}.reclaim.candidate-`)) {
        throw Object.assign(new Error('gate unavailable'), { code: 'EIO' });
      }
      const handle = await (originalOpen as (...inner: any[]) => Promise<any>)(...args);
      if (typeof file === 'string' && file.startsWith(`${lock}.candidate-`)) {
        handle.write = async () => {
          throw Object.assign(new Error('release write unavailable'), { code: 'EIO' });
        };
      }
      return handle;
    }) as typeof fsp.open);
    try {
      await expect(
        withCrossProcessLock(lock, { label: 'first', waitMs: 500 }, async (s) => s),
      ).resolves.toEqual({ held: true });
      expect(JSON.parse(await fsp.readFile(lock, 'utf8')).state).toBe('held');

      await expect(
        withCrossProcessLock(lock, { label: 'second', waitMs: 500 }, async (s) => s),
      ).resolves.toEqual({ held: true });
    } finally {
      openSpy.mockRestore();
    }
  });

  it.each(['publication', 'release'] as const)(
    'recovers its own strict lock after a temporary %s read failure',
    async (phase) => {
      const lock = path.join(dir, 'lock');
      const originalOpen = fsp.open;
      let unreadable = phase === 'publication';
      const openSpy = vi.spyOn(fsp, 'open').mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
        if (args[0] === lock && typeof args[1] === 'number' && unreadable) {
          throw Object.assign(new Error('temporary read denied'), { code: 'EACCES' });
        }
        return originalOpen(...args);
      }) as typeof fsp.open);
      try {
        const first = await withCrossProcessLock(lock, { label: 'read-recovery', waitMs: 0 }, async (status) => {
          unreadable = true;
          return status;
        });
        expect(first).toEqual(phase === 'publication' ? { held: false, reason: 'busy' } : { held: true });
        expect(JSON.parse(await fsp.readFile(lock, 'utf8')).state).toBe('held');
        unreadable = false;

        await expect(withCrossProcessLock(lock, { label: 'read-recovery', waitMs: 0 }, async (status) => status))
          .resolves.toEqual({ held: true });
        expect(fs.existsSync(lock)).toBe(false);
      } finally {
        openSpy.mockRestore();
      }
    },
  );

  it.each(['successor', 'malformed'] as const)(
    'preserves a %s record when retrying an unreadable release',
    async (replacement) => {
      const lock = path.join(dir, 'lock');
      const originalOpen = fsp.open;
      let unreadable = false;
      const openSpy = vi.spyOn(fsp, 'open').mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
        if (args[0] === lock && typeof args[1] === 'number' && unreadable) {
          throw Object.assign(new Error('temporary read denied'), { code: 'EACCES' });
        }
        return originalOpen(...args);
      }) as typeof fsp.open);
      try {
        await withCrossProcessLock(lock, { label: 'read-recovery', waitMs: 0 }, async (status) => {
          expect(status).toEqual({ held: true });
          unreadable = true;
        });
        const record = JSON.parse(await fsp.readFile(lock, 'utf8'));
        const bytes = replacement === 'malformed'
          ? '{'
          : JSON.stringify({ ...record, nonce: '00000000-0000-4000-8000-000000000002' });
        await fsp.writeFile(lock, bytes);
        unreadable = false;

        await expect(withCrossProcessLock(lock, { label: 'read-recovery', waitMs: 0 }, async (status) => status))
          .resolves.toEqual({ held: false, reason: 'busy' });
        expect(await fsp.readFile(lock, 'utf8')).toBe(bytes);
      } finally {
        openSpy.mockRestore();
      }
    },
  );

  it('keeps strict acquisition available when current-process identity commands fail', async () => {
    const identity = await __testing.readProcessIdentity(
      process.pid,
      async () => {
        throw new Error('identity command unavailable');
      },
    );

    expect(identity?.startedAtMs).toEqual(expect.any(Number));
    expect(identity?.key).toMatch(/^start-ms:\d+$/);
  });

  it('does not invent an identity for another process when OS queries fail', async () => {
    await expect(
      __testing.readProcessIdentity(
        0x7ffffffe,
        async () => {
          throw new Error('identity command unavailable');
        },
      ),
    ).resolves.toBeNull();
  });

  it('distinguishes a missing Windows process from an unavailable identity query', async () => {
    await expect(
      __testing.readWindowsIdentityWithPowershell(
        123,
        async () => ({ stdout: 'MISSING\r\n' }),
      ),
    ).resolves.toEqual({ status: 'missing' });
    await expect(
      __testing.readWindowsIdentityWithPowershell(
        123,
        async () => ({ stdout: 'unexpected output' }),
      ),
    ).resolves.toEqual({ status: 'unavailable' });
    await expect(
      __testing.readWindowsIdentityWithWmic(
        123,
        async () => ({ stdout: 'No Instance(s) Available.\r\n' }),
      ),
    ).resolves.toEqual({ status: 'missing' });
    await expect(
      __testing.readWindowsIdentityWithWmic(
        123,
        async () => ({ stdout: 'ERROR: provider unavailable\r\n' }),
      ),
    ).resolves.toEqual({ status: 'unavailable' });
    await expect(
      __testing.probeProcessIdentity(
        123,
        async () => ({ stdout: '' }),
      ),
    ).resolves.toEqual({ status: 'unavailable' });
  });

  it('handles missing WMIC.exe ENOENT gracefully and skips repeated WMIC spawns', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const invokedFiles: string[] = [];
      const runner = vi.fn(async (file: string) => {
        invokedFiles.push(file);
        if (file.toLowerCase().endsWith('wmic.exe')) {
          throw Object.assign(new Error('spawn WMIC.exe ENOENT'), { code: 'ENOENT' });
        }
        throw new Error('powershell timed out');
      });

      await expect(__testing.probeProcessIdentity(123, runner)).resolves.toEqual({
        status: 'unavailable',
      });
      await expect(__testing.probeProcessIdentity(456, runner)).resolves.toEqual({
        status: 'unavailable',
      });

      const wmicCalls = invokedFiles.filter((file) => file.toLowerCase().endsWith('wmic.exe'));
      const powershellCalls = invokedFiles.filter((file) => file.toLowerCase().endsWith('powershell.exe'));
      expect(powershellCalls).toHaveLength(2);
      expect(wmicCalls).toHaveLength(1);

      const selfIdentity = await __testing.readProcessIdentity(process.pid, runner);
      expect(selfIdentity?.startedAtMs).toEqual(expect.any(Number));
      expect(selfIdentity?.key).toMatch(/^start-ms:\d+$/);
      expect(invokedFiles.filter((file) => file.toLowerCase().endsWith('wmic.exe'))).toHaveLength(1);
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    }
  });

  it('parses Windows PowerShell ticks and uses Process.GetProcessById with Get-CimInstance fallback', async () => {
    const expectedMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    const ticks = Math.round((expectedMs + 62_135_596_800_000) * 10_000);
    const seenArgs: string[][] = [];
    const probe = await __testing.readWindowsIdentityWithPowershell(
      4242,
      async (_file, args) => {
        seenArgs.push(args);
        return { stdout: `${ticks}\r\n` };
      },
    );

    expect(probe).toEqual({
      status: 'found',
      identity: { key: `start-ms:${expectedMs}`, startedAtMs: expectedMs },
    });
    const script = seenArgs[0]?.at(-1) ?? '';
    expect(script).toContain('[System.Diagnostics.Process]::GetProcessById(4242)');
    expect(script).toContain('Get-CimInstance Win32_Process -Filter "ProcessId = 4242"');
  });

  it('retries transient empty-directory removal without recursive deletion', async () => {
    const gateDir = path.join(dir, 'lock.reclaim.d');
    await fsp.mkdir(gateDir);
    const originalRmdir = fsp.rmdir;
    let attempts = 0;
    const rmdirSpy = vi.spyOn(fsp, 'rmdir').mockImplementation((async (target: unknown) => {
      if (target === gateDir && attempts < 2) {
        attempts += 1;
        throw Object.assign(new Error('directory temporarily busy'), { code: 'EPERM' });
      }
      return originalRmdir(target as string);
    }) as typeof fsp.rmdir);
    const rmSpy = vi.spyOn(fsp, 'rm');
    try {
      await __testing.removeEmptyDirectoryWithRetry(gateDir);
      expect(attempts).toBe(2);
      expect(fs.existsSync(gateDir)).toBe(false);
      expect(rmSpy).not.toHaveBeenCalledWith(gateDir, expect.objectContaining({ recursive: true }));
    } finally {
      rmdirSpy.mockRestore();
      rmSpy.mockRestore();
    }
  });
});

describe('beforeAttempt admission guard during reclaim gate acquisition', () => {
  it.each([
    ['advisory', withAdvisoryCrossProcessLock, writeStaleLock],
    ['strict', withCrossProcessLock, writeStaleStrictLock],
  ] as const)('%s: removes the empty reclaim directory when admission changes during mkdir', async (_tier, withLock, seedStaleLock) => {
    const lock = path.join(dir, 'reclaim-admission-lock');
    const gateDirectory = `${lock}.reclaim.d`;
    await seedStaleLock(lock);
    const original = fs.readFileSync(lock, 'utf8');
    let held = false;
    const admissionError = new Error('profile held');
    const mkdir = fsp.mkdir;
    const mkdirSpy = vi.spyOn(fsp, 'mkdir').mockImplementation((async (...args: Parameters<typeof fsp.mkdir>) => {
      const result = await mkdir(...args);
      if (args[0] === gateDirectory) held = true;
      return result;
    }) as typeof fsp.mkdir);
    const operation = vi.fn(async () => undefined);
    try {
      await expect(withLock(lock, {
        label: 'reclaim-admission', waitMs: 500,
        beforeAttempt: () => { if (held) throw admissionError; },
      }, operation)).rejects.toBe(admissionError);
      expect(operation).not.toHaveBeenCalled();
      expect(fs.readFileSync(lock, 'utf8')).toBe(original);
      expect(fs.existsSync(gateDirectory)).toBe(false);
    } finally {
      mkdirSpy.mockRestore();
    }
  });

  it.each([
    ['advisory', withAdvisoryCrossProcessLock, writeStaleLock],
    ['strict', withCrossProcessLock, writeStaleStrictLock],
  ] as const)(
    '%s: aborts with zero post-held mkdir/open/rename/link writes when held flips during legacyReclaimInProgress inside acquire gate',
    async (_tier, withLock, seedStaleLock) => {
      const lock = path.join(dir, 'guarded-lock');
      const legacyGate = `${lock}.reclaim`;
      await seedStaleLock(lock);
      const beforeStat = fs.statSync(lock, { bigint: true });
      const beforeContent = fs.readFileSync(lock, 'utf8');

      let held = false;
      let legacyStatCount = 0;
      const postHeldOps = { mkdir: 0, openWrite: 0, rename: 0, link: 0 };

      const originalStat = fsp.stat;
      const originalMkdir = fsp.mkdir;
      const originalOpen = fsp.open;
      const originalRename = fsp.rename;
      const originalLink = fsp.link;

      const statSpy = vi.spyOn(fsp, 'stat').mockImplementation((async (
        target: Parameters<typeof fsp.stat>[0],
        options?: Parameters<typeof fsp.stat>[1],
      ) => {
        if (target === legacyGate) {
          legacyStatCount += 1;
          if (legacyStatCount === 2) {
            held = true;
          }
        }
        return (originalStat as (...args: unknown[]) => Promise<unknown>)(target, options);
      }) as typeof fsp.stat);
      const mkdirSpy = vi.spyOn(fsp, 'mkdir').mockImplementation((async (
        target: Parameters<typeof fsp.mkdir>[0],
        options?: Parameters<typeof fsp.mkdir>[1],
      ) => {
        if (held) postHeldOps.mkdir += 1;
        return (originalMkdir as (...args: unknown[]) => Promise<unknown>)(target, options);
      }) as typeof fsp.mkdir);
      const openSpy = vi.spyOn(fsp, 'open').mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
        if (held && typeof args[1] === 'string' && (args[1].includes('w') || args[1].includes('a'))) {
          postHeldOps.openWrite += 1;
        }
        return originalOpen(...args);
      }) as typeof fsp.open);
      const renameSpy = vi.spyOn(fsp, 'rename').mockImplementation((async (...args: Parameters<typeof fsp.rename>) => {
        if (held) postHeldOps.rename += 1;
        return originalRename(...args);
      }) as typeof fsp.rename);
      const linkSpy = vi.spyOn(fsp, 'link').mockImplementation((async (...args: Parameters<typeof fsp.link>) => {
        if (held) postHeldOps.link += 1;
        return originalLink(...args);
      }) as typeof fsp.link);

      const task = vi.fn(async () => 'should-not-run');
      try {
        await expect(
          withLock(
            lock,
            {
              label: 'guard-mid-acquire-gate',
              waitMs: 500,
              beforeAttempt: () => {
                if (held) {
                  throw Object.assign(new Error('[PRECONDITION_FAILED] profile held'), {
                    code: 'PRECONDITION_FAILED',
                  });
                }
              },
            },
            task,
          ),
        ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

        expect(task).not.toHaveBeenCalled();
        expect(held).toBe(true);
        expect(legacyStatCount).toBe(2);
        expect(postHeldOps).toEqual({ mkdir: 0, openWrite: 0, rename: 0, link: 0 });
        expect(fs.statSync(lock, { bigint: true }).ino).toBe(beforeStat.ino);
        expect(fs.readFileSync(lock, 'utf8')).toBe(beforeContent);
        expect(fs.readdirSync(dir)).toEqual(['guarded-lock']);
      } finally {
        statSpy.mockRestore();
        mkdirSpy.mockRestore();
        openSpy.mockRestore();
        renameSpy.mockRestore();
        linkSpy.mockRestore();
      }
    },
  );

  it.each([
    ['advisory', withAdvisoryCrossProcessLock, writeStaleLock],
    ['strict', withCrossProcessLock, writeStaleStrictLock],
  ] as const)(
    '%s: when held flips after gate acquisition and second stale-lock inspection, skips rename and releases own gate cleanly',
    async (_tier, withLock, seedStaleLock) => {
      const lock = path.join(dir, 'guarded-quarantine-lock');
      const gateDir = `${lock}.reclaim.d`;
      await seedStaleLock(lock);
      const beforeStat = fs.statSync(lock, { bigint: true });
      const beforeContent = fs.readFileSync(lock, 'utf8');

      let held = false;
      let checksWithOwnGate = 0;
      let postHeldRenames = 0;

      const originalRename = fsp.rename;
      const renameSpy = vi.spyOn(fsp, 'rename').mockImplementation((async (...args: Parameters<typeof fsp.rename>) => {
        if (held) postHeldRenames += 1;
        return originalRename(...args);
      }) as typeof fsp.rename);

      const task = vi.fn(async () => 'should-not-run');
      try {
        await expect(
          withLock(
            lock,
            {
              label: 'guard-after-second-inspect',
              waitMs: 500,
              beforeAttempt: () => {
                if (
                  fs.existsSync(gateDir)
                  && fs.readdirSync(gateDir).some((entry) => entry.startsWith('gate-') && entry.endsWith('.json'))
                ) {
                  checksWithOwnGate += 1;
                  if (checksWithOwnGate >= 3) {
                    held = true;
                  }
                }
                if (held) {
                  throw Object.assign(new Error('[PRECONDITION_FAILED] profile held'), {
                    code: 'PRECONDITION_FAILED',
                  });
                }
              },
            },
            task,
          ),
        ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

        expect(task).not.toHaveBeenCalled();
        expect(checksWithOwnGate).toBe(3);
        expect(postHeldRenames).toBe(0);
        expect(fs.statSync(lock, { bigint: true }).ino).toBe(beforeStat.ino);
        expect(fs.readFileSync(lock, 'utf8')).toBe(beforeContent);
        expect(fs.readdirSync(dir)).toEqual(['guarded-quarantine-lock']);
      } finally {
        renameSpy.mockRestore();
      }
    },
  );

  it('advisory gate & canonical publish: blocks handle.writeFile when held flips before open(wx) resolves', async () => {
    const staleLock = path.join(dir, 'advisory-open-gate-lock');
    const gateDir = `${staleLock}.reclaim.d`;
    await writeStaleLock(staleLock);
    const beforeStat = fs.statSync(staleLock, { bigint: true });
    const beforeContent = fs.readFileSync(staleLock, 'utf8');

    let held = false;
    let postHeldWriteFiles = 0;
    let postHeldRenames = 0;
    const originalOpen = fsp.open;
    const originalRename = fsp.rename;
    const openSpy = vi.spyOn(fsp, 'open').mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
      const handle = await originalOpen(...args);
      const target = args[0];
      if (typeof target === 'string' && path.dirname(target) === gateDir && args[1] === 'wx') {
        held = true;
        const originalWriteFile = handle.writeFile.bind(handle);
        handle.writeFile = (async (...wArgs: Parameters<typeof handle.writeFile>) => {
          if (held) postHeldWriteFiles += 1;
          return originalWriteFile(...wArgs);
        }) as typeof handle.writeFile;
      }
      return handle;
    }) as typeof fsp.open);
    const renameSpy = vi.spyOn(fsp, 'rename').mockImplementation((async (...args: Parameters<typeof fsp.rename>) => {
      if (held) postHeldRenames += 1;
      return originalRename(...args);
    }) as typeof fsp.rename);

    const task = vi.fn(async () => 'should-not-run');
    try {
      await expect(
        withAdvisoryCrossProcessLock(
          staleLock,
          {
            label: 'advisory-gate-open-held',
            waitMs: 500,
            beforeAttempt: () => {
              if (held) {
                throw Object.assign(new Error('[PRECONDITION_FAILED] held during open'), {
                  code: 'PRECONDITION_FAILED',
                });
              }
            },
          },
          task,
        ),
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

      expect(task).not.toHaveBeenCalled();
      expect(held).toBe(true);
      expect(postHeldWriteFiles).toBe(0);
      expect(postHeldRenames).toBe(0);
      expect(fs.statSync(staleLock, { bigint: true }).ino).toBe(beforeStat.ino);
      expect(fs.readFileSync(staleLock, 'utf8')).toBe(beforeContent);
      expect(fs.readdirSync(dir)).toEqual(['advisory-open-gate-lock']);
    } finally {
      openSpy.mockRestore();
      renameSpy.mockRestore();
    }

    const freshLock = path.join(dir, 'advisory-canonical-open-lock');
    held = false;
    postHeldWriteFiles = 0;
    const openSpy2 = vi.spyOn(fsp, 'open').mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
      const handle = await originalOpen(...args);
      if (args[0] === freshLock && args[1] === 'wx') {
        held = true;
        const originalWriteFile = handle.writeFile.bind(handle);
        handle.writeFile = (async (...wArgs: Parameters<typeof handle.writeFile>) => {
          if (held) postHeldWriteFiles += 1;
          return originalWriteFile(...wArgs);
        }) as typeof handle.writeFile;
      }
      return handle;
    }) as typeof fsp.open);

    try {
      await expect(
        withAdvisoryCrossProcessLock(
          freshLock,
          {
            label: 'advisory-canonical-open-held',
            waitMs: 500,
            beforeAttempt: () => {
              if (held) {
                throw Object.assign(new Error('[PRECONDITION_FAILED] held during canonical open'), {
                  code: 'PRECONDITION_FAILED',
                });
              }
            },
          },
          task,
        ),
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

      expect(task).not.toHaveBeenCalled();
      expect(held).toBe(true);
      expect(postHeldWriteFiles).toBe(0);
      expect(fs.existsSync(freshLock)).toBe(false);
    } finally {
      openSpy2.mockRestore();
    }
  });

  it('strict gate & canonical publishLockRecord: blocks link when held flips before candidate sync resolves and propagates refusal verbatim', async () => {
    const staleLock = path.join(dir, 'strict-sync-gate-lock');
    const gateDir = `${staleLock}.reclaim.d`;
    await writeStaleStrictLock(staleLock);
    const beforeStat = fs.statSync(staleLock, { bigint: true });
    const beforeContent = fs.readFileSync(staleLock, 'utf8');

    let held = false;
    let postHeldLinks = 0;
    let postHeldRenames = 0;
    const originalOpen = fsp.open;
    const originalLink = fsp.link;
    const originalRename = fsp.rename;

    const openSpy = vi.spyOn(fsp, 'open').mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
      const handle = await originalOpen(...args);
      const target = args[0];
      if (typeof target === 'string' && path.dirname(target) === gateDir && args[1] === 'wx') {
        const originalSync = handle.sync.bind(handle);
        handle.sync = (async () => {
          await originalSync();
          held = true;
        }) as typeof handle.sync;
      }
      return handle;
    }) as typeof fsp.open);
    const linkSpy = vi.spyOn(fsp, 'link').mockImplementation((async (...args: Parameters<typeof fsp.link>) => {
      if (held) postHeldLinks += 1;
      return originalLink(...args);
    }) as typeof fsp.link);
    const renameSpy = vi.spyOn(fsp, 'rename').mockImplementation((async (...args: Parameters<typeof fsp.rename>) => {
      if (held) postHeldRenames += 1;
      return originalRename(...args);
    }) as typeof fsp.rename);

    const task = vi.fn(async () => 'should-not-run');
    try {
      await expect(
        withCrossProcessLock(
          staleLock,
          {
            label: 'strict-gate-sync-held',
            waitMs: 500,
            beforeAttempt: () => {
              if (held) {
                throw Object.assign(new Error('[PRECONDITION_FAILED] held during gate sync'), {
                  code: 'PRECONDITION_FAILED',
                });
              }
            },
          },
          task,
        ),
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

      expect(task).not.toHaveBeenCalled();
      expect(held).toBe(true);
      expect(postHeldLinks).toBe(0);
      expect(postHeldRenames).toBe(0);
      expect(fs.statSync(staleLock, { bigint: true }).ino).toBe(beforeStat.ino);
      expect(fs.readFileSync(staleLock, 'utf8')).toBe(beforeContent);
      expect(fs.readdirSync(dir)).toEqual(['strict-sync-gate-lock']);
    } finally {
      openSpy.mockRestore();
      linkSpy.mockRestore();
      renameSpy.mockRestore();
    }

    const freshLock = path.join(dir, 'strict-canonical-sync-lock');
    held = false;
    postHeldLinks = 0;
    const openSpy2 = vi.spyOn(fsp, 'open').mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
      const handle = await originalOpen(...args);
      const target = args[0];
      if (
        typeof target === 'string'
        && target.startsWith(`${freshLock}.candidate-`)
        && args[1] === 'wx'
      ) {
        const originalSync = handle.sync.bind(handle);
        handle.sync = (async () => {
          await originalSync();
          held = true;
        }) as typeof handle.sync;
      }
      return handle;
    }) as typeof fsp.open);
    const linkSpy2 = vi.spyOn(fsp, 'link').mockImplementation((async (...args: Parameters<typeof fsp.link>) => {
      if (held) postHeldLinks += 1;
      return originalLink(...args);
    }) as typeof fsp.link);

    try {
      await expect(
        withCrossProcessLock(
          freshLock,
          {
            label: 'strict-canonical-sync-held',
            waitMs: 500,
            beforeAttempt: () => {
              if (held) {
                throw Object.assign(new Error('[PRECONDITION_FAILED] held during canonical sync'), {
                  code: 'PRECONDITION_FAILED',
                });
              }
            },
          },
          task,
        ),
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

      expect(task).not.toHaveBeenCalled();
      expect(held).toBe(true);
      expect(postHeldLinks).toBe(0);
      expect(fs.readdirSync(dir)).toEqual(['strict-sync-gate-lock']);
    } finally {
      openSpy2.mockRestore();
      linkSpy2.mockRestore();
    }
  });
});

describe('security boundary lock failure diagnostics', () => {
  async function writeHeldStrictLock(
    lock: string,
    options: { stale: boolean; pid?: number; processStartIdentity?: string },
  ): Promise<string> {
    const identity = await __testing.getProcessIdentity(process.pid);
    if (!identity) throw new Error('current process identity unavailable in test');
    const recordedIdentity = options.processStartIdentity ?? identity.key;
    __testing.setProcessIdentityProbeOverride(async () => ({ status: 'found', identity }));
    await fsp.writeFile(
      lock,
      JSON.stringify({
        pid: options.pid ?? process.pid,
        startedAt: 1,
        nonce: '00000000-0000-4000-8000-000000000002',
        processStartIdentity: recordedIdentity,
        state: 'held',
      }),
      'utf8',
    );
    if (options.stale) {
      const old = new Date(Date.now() - 60_000);
      await fsp.utimes(lock, old, old);
    }
    return recordedIdentity;
  }

  it('reports owner-active-stale-heartbeat when the live owner stopped refreshing its lock', async () => {
    const lock = path.join(dir, 'strict-stale-owner');
    await writeHeldStrictLock(lock, { stale: true });
    const onFailure = vi.fn();
    const status = await withCrossProcessLock(
      lock,
      { label: 'diag-stale-owner', waitMs: 80, onFailure },
      async (s) => s,
    );
    expect(status).toEqual({ held: false, reason: 'busy' });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({
      reason: 'busy',
      code: 'owner-active-stale-heartbeat',
    });
  });

  it('reports lock-fresh while a live owner keeps refreshing its lock', async () => {
    const lock = path.join(dir, 'strict-fresh-owner');
    await writeHeldStrictLock(lock, { stale: false });
    const onFailure = vi.fn();
    const status = await withCrossProcessLock(
      lock,
      { label: 'diag-fresh-owner', waitMs: 80, onFailure },
      async (s) => s,
    );
    expect(status).toEqual({ held: false, reason: 'busy' });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({ reason: 'busy', code: 'lock-fresh' });
  });

  it('reports owner-liveness-unverified when process identity probing is unavailable', async () => {
    const lock = path.join(dir, 'strict-unverified-owner');
    await writeHeldStrictLock(lock, { stale: true });
    __testing.setProcessIdentityProbeOverride(async () => ({ status: 'unavailable' }));
    const onFailure = vi.fn();
    const status = await withCrossProcessLock(
      lock,
      { label: 'diag-unverified-owner', waitMs: 80, onFailure },
      async (s) => s,
    );
    expect(status).toEqual({ held: false, reason: 'busy' });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({
      reason: 'busy',
      code: 'owner-liveness-unverified',
    });
  });

  it('reclaims a stale lock after kill(0) throws EPERM when process identity proves PID reuse', async () => {
    const lock = path.join(dir, 'strict-eperm-reused-pid');
    const holderPid = process.pid + 9_999;
    await writeHeldStrictLock(lock, {
      stale: true,
      pid: holderPid,
      processStartIdentity: 'start-ms:1700000000000',
    });
    const originalKill = process.kill;
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
      if (pid === holderPid && signal === 0) {
        throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      }
      return originalKill.call(process, pid, signal as never);
    }) as typeof process.kill);
    __testing.setProcessIdentityProbeOverride(async (pid) => {
      if (pid === holderPid) {
        return {
          status: 'found',
          identity: { key: 'start-ms:1700009999000', startedAtMs: 1700009999000 },
        };
      }
      return {
        status: 'found',
        identity: { key: `start-ms:${Date.now()}`, startedAtMs: Date.now() },
      };
    });
    try {
      const status = await withCrossProcessLock(
        lock,
        { label: 'diag-eperm-reused', waitMs: 200 },
        async (s) => s,
      );
      expect(status).toEqual({ held: true });
    } finally {
      killSpy.mockRestore();
    }
  });

  it.each([
    {
      label: 'same live process identity',
      probe: {
        status: 'found' as const,
        identity: { key: 'start-ms:1700000000000', startedAtMs: 1700000000000 },
      },
      expectedCode: 'owner-active-stale-heartbeat',
    },
    {
      label: 'unavailable process identity probe',
      probe: { status: 'unavailable' as const },
      expectedCode: 'owner-liveness-unverified',
    },
  ])('keeps a stale lock fail-closed after kill(0) throws EPERM with $label', async ({ probe, expectedCode }) => {
    const lock = path.join(dir, `strict-eperm-${expectedCode}`);
    const holderPid = process.pid + 9_998;
    await writeHeldStrictLock(lock, {
      stale: true,
      pid: holderPid,
      processStartIdentity: 'start-ms:1700000000000',
    });
    const originalKill = process.kill;
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
      if (pid === holderPid && signal === 0) {
        throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      }
      return originalKill.call(process, pid, signal as never);
    }) as typeof process.kill);
    __testing.setProcessIdentityProbeOverride(async (pid) => {
      if (pid === holderPid) return probe;
      return {
        status: 'found',
        identity: { key: `start-ms:${Date.now()}`, startedAtMs: Date.now() },
      };
    });
    try {
      const onFailure = vi.fn();
      const status = await withCrossProcessLock(
        lock,
        { label: 'diag-eperm-fail-closed', waitMs: 80, onFailure },
        async (s) => s,
      );
      expect(status).toEqual({ held: false, reason: 'busy' });
      expect(onFailure).toHaveBeenCalledExactlyOnceWith({
        reason: 'busy',
        code: expectedCode,
      });
    } finally {
      killSpy.mockRestore();
    }
  });

  it('reports lock-record-invalid for a malformed lock record', async () => {
    const lock = path.join(dir, 'strict-malformed');
    await fsp.writeFile(lock, '{not-json', 'utf8');
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(lock, old, old);
    const onFailure = vi.fn();
    const status = await withCrossProcessLock(
      lock,
      { label: 'diag-malformed', waitMs: 80, onFailure },
      async (s) => s,
    );
    expect(status).toEqual({ held: false, reason: 'busy' });
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({ reason: 'busy', code: 'lock-record-invalid' });
  });

  it('reports publication-failed when lock publication fails without contention', async () => {
    const lock = path.join(dir, 'strict-read-only');
    const originalOpen = fsp.open;
    const openSpy = vi.spyOn(fsp, 'open').mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
      if (typeof args[0] === 'string' && args[0].includes('.candidate-')) {
        throw Object.assign(new Error('read-only file system'), { code: 'EROFS' });
      }
      return originalOpen(...args);
    }) as typeof fsp.open);
    try {
      const onFailure = vi.fn();
      const status = await withCrossProcessLock(
        lock,
        { label: 'diag-read-only', waitMs: 80, onFailure },
        async (s) => s,
      );
      expect(status).toEqual({ held: false, reason: 'unavailable' });
      expect(onFailure).toHaveBeenCalledExactlyOnceWith({
        reason: 'unavailable',
        code: 'publication-failed',
      });
    } finally {
      openSpy.mockRestore();
    }
  });
});
