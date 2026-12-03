/**
 * Test value (engineering-conventions §3.2)
 * Basis: worktree concurrency governance (symlink realpath serialization, per-repo Multibox
 * exclusion with cross-repo concurrency up to MULTIBOX_MAX_CONCURRENCY, non-starving waiter
 * wake-up, and abortable queue waiting).
 * Coverage gap: previous tests enforced a global Multibox cap of 1 across all repos, which
 * allowed one slow 1M-file repo to head-of-line block unrelated lightweight repos.
 * Minimal failing input: two concurrent Multibox ops on distinct repos (must overlap), a third
 * distinct repo (must queue), same-repo symlink alias (must serialize), and a queued same-repo
 * waiter ahead of an eligible distinct-repo waiter when another repo finishes.
 * Tier: unit (temp dir for realpath/symlink only; no git subprocesses or timers >= 100ms).
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  isMultiboxHeavyOpQueueBusy,
  isRepoWorktreeQueueBusy,
  isWorktreeCreationQueueBusy,
  resetWorktreeConcurrencyForTest,
  withMultiboxHeavyOpQueue,
  withRepoWorktreeQueue,
} from '../worktreeConcurrency.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tempDirs: string[] = [];

afterEach(async () => {
  resetWorktreeConcurrencyForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('worktreeConcurrency', () => {
  it('serializes symlink aliases to the same repository in FIFO order and supports early release', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-concurrency-'));
    tempDirs.push(root);
    const realRepo = path.join(root, 'repo-real');
    const aliasRepo = path.join(root, 'repo-link');
    await fs.mkdir(realRepo);
    await fs.symlink(realRepo, aliasRepo, 'dir');

    const order: string[] = [];
    const firstGate = deferred();
    const firstEntered = deferred();
    const secondEntered = deferred();
    let releaseFirstQueue!: () => void;

    const first = withRepoWorktreeQueue(realRepo, async (releaseQueue) => {
      order.push('first:start');
      releaseFirstQueue = releaseQueue;
      firstEntered.resolve();
      await firstGate.promise;
      order.push('first:after-gate');
    });
    await firstEntered.promise;

    expect(await isRepoWorktreeQueueBusy(aliasRepo)).toBe(true);
    expect(await isWorktreeCreationQueueBusy(aliasRepo, false)).toBe(true);

    const secondQueued = deferred();
    const second = withRepoWorktreeQueue(
      aliasRepo,
      async () => {
        order.push('second:start');
        secondEntered.resolve();
      },
      {
        onQueueWaitStart: () => {
          secondQueued.resolve();
        },
      },
    );

    // Wait for async fs.realpath canonicalization and entry into the waiter queue.
    await secondQueued.promise;
    expect(order).toEqual(['first:start']);

    // Releasing queue early unblocks second while first finishes remaining post-queue work.
    releaseFirstQueue();
    await secondEntered.promise;
    await second;
    expect(order).toEqual(['first:start', 'second:start']);

    firstGate.resolve();
    await first;
    expect(await isRepoWorktreeQueueBusy(realRepo)).toBe(false);
  });

  it('allows distinct Multibox repos up to MULTIBOX_MAX_CONCURRENCY while serializing the same repo and capping excess repos', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-mb-concurrency-'));
    tempDirs.push(root);
    const repoA = path.join(root, 'repo-a');
    const repoAAlias = path.join(root, 'repo-a-link');
    const repoB = path.join(root, 'repo-b');
    const repoC = path.join(root, 'repo-c');
    await fs.mkdir(repoA);
    await fs.symlink(repoA, repoAAlias, 'dir');
    await fs.mkdir(repoB);
    await fs.mkdir(repoC);

    // Non-Multibox across different repos runs concurrently.
    const aEntered = deferred();
    const bEntered = deferred();
    const releaseBoth = deferred();
    const nonMbA = withRepoWorktreeQueue(repoA, async () => {
      aEntered.resolve();
      await releaseBoth.promise;
    });
    const nonMbB = withRepoWorktreeQueue(repoB, async () => {
      bEntered.resolve();
      await releaseBoth.promise;
    });
    await Promise.all([aEntered.promise, bEntered.promise]);
    releaseBoth.resolve();
    await Promise.all([nonMbA, nonMbB]);

    // First Multibox op on repoA occupies 1 of 2 global slots: repoA (and its alias)
    // is busy, while an unrelated repoB is NOT blocked.
    const mbA1Entered = deferred();
    const mbA1Release = deferred();
    const mbA2Queued = deferred();
    const mbA2Entered = deferred();
    const mbBEntered = deferred();
    const mbBRelease = deferred();
    const mbCQueued = deferred();
    const mbCEntered = deferred();
    const mbCRelease = deferred();
    const order: string[] = [];

    const mbA1 = withMultiboxHeavyOpQueue(
      async () => {
        order.push('a1:start');
        mbA1Entered.resolve();
        await mbA1Release.promise;
        order.push('a1:end');
      },
      { baseRepo: repoA },
    );
    await mbA1Entered.promise;

    expect(isMultiboxHeavyOpQueueBusy()).toBe(false);
    expect(await isWorktreeCreationQueueBusy(repoAAlias, true)).toBe(true);
    expect(await isWorktreeCreationQueueBusy(repoB, true)).toBe(false);

    // A second op on repoA (via symlink alias) still serializes even with a free global slot.
    const mbA2 = withMultiboxHeavyOpQueue(
      async () => {
        order.push('a2:start');
        mbA2Entered.resolve();
      },
      { baseRepo: repoAAlias, onQueueWaitStart: () => mbA2Queued.resolve() },
    );
    await mbA2Queued.promise;

    // A distinct repoB runs concurrently with repoA without head-of-line blocking.
    const mbB = withMultiboxHeavyOpQueue(
      async () => {
        order.push('b:start');
        mbBEntered.resolve();
        await mbBRelease.promise;
        order.push('b:end');
      },
      { baseRepo: repoB },
    );
    await mbBEntered.promise;

    // Now both global slots (repoA + repoB) are full, so a 3rd repo queues.
    expect(isMultiboxHeavyOpQueueBusy()).toBe(true);
    expect(await isWorktreeCreationQueueBusy(repoC, true)).toBe(true);
    expect(await isWorktreeCreationQueueBusy(repoC, false)).toBe(false);

    const mbC = withMultiboxHeavyOpQueue(
      async () => {
        order.push('c:start');
        mbCEntered.resolve();
        await mbCRelease.promise;
        order.push('c:end');
      },
      { baseRepo: repoC, onQueueWaitStart: () => mbCQueued.resolve() },
    );
    await mbCQueued.promise;

    // Releasing repoB must wake eligible repoC immediately even though repoA's waiter
    // (mbA2) is ahead of repoC in the queue while repoA is still active.
    mbBRelease.resolve();
    await mbB;
    await mbCEntered.promise;
    expect(order).toEqual(['a1:start', 'b:start', 'b:end', 'c:start']);

    // Finishing repoA wakes mbA2 once repoA is free (and repoC releases the other slot).
    mbCRelease.resolve();
    await mbC;
    mbA1Release.resolve();
    await Promise.all([mbA1, mbA2]);
    await mbA2Entered.promise;
    expect(order).toEqual(['a1:start', 'b:start', 'b:end', 'c:start', 'c:end', 'a1:end', 'a2:start']);
    expect(isMultiboxHeavyOpQueueBusy()).toBe(false);
  });

  it('aborts queued waiters immediately without blocking subsequent waiters', async () => {
    const repo = path.join(os.tmpdir(), 'wt-abort-repo');
    const firstEntered = deferred();
    const firstRelease = deferred();
    const ac = new AbortController();

    const first = withRepoWorktreeQueue(repo, async () => {
      firstEntered.resolve();
      await firstRelease.promise;
    });
    await firstEntered.promise;

    const second = withRepoWorktreeQueue(repo, async () => 'should-not-run', { signal: ac.signal });
    const third = withRepoWorktreeQueue(repo, async () => 'third-ran');

    ac.abort(new Error('Task deleted while queued'));
    await expect(second).rejects.toThrow('Task deleted while queued');

    firstRelease.resolve();
    await first;
    await expect(third).resolves.toBe('third-ran');
    expect(await isRepoWorktreeQueueBusy(repo)).toBe(false);

    // Same guarantee for Multibox heavy-op queue (test with limit=1 to queue immediately).
    resetWorktreeConcurrencyForTest(1);
    const mbEntered = deferred();
    const mbRelease = deferred();
    const mbAc = new AbortController();

    const mb1 = withMultiboxHeavyOpQueue(async () => {
      mbEntered.resolve();
      await mbRelease.promise;
    });
    await mbEntered.promise;

    const mb2 = withMultiboxHeavyOpQueue(async () => 'never', { signal: mbAc.signal });
    const mb3 = withMultiboxHeavyOpQueue(async () => 'mb3-ok');

    mbAc.abort(new Error('Cancelled in multibox queue'));
    await expect(mb2).rejects.toThrow('Cancelled in multibox queue');

    mbRelease.resolve();
    await mb1;
    await expect(mb3).resolves.toBe('mb3-ok');
  });
});
