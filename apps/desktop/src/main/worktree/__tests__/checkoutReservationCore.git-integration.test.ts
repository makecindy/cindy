import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { checkReservation, forgetReservationRef, releaseCheckout, reserveCheckout } from '../checkoutReservationCore';
import type { WorktreeMeta } from '../types';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

let repo: string;
let meta: WorktreeMeta;
let ref: string;
const guard = () => {};
const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();

beforeEach(async () => {
  repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-reservation-')));
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '--allow-empty', '-qm', 'original');
  await fs.mkdir(path.join(repo, '.cindy-worktrees'));
  const generation = randomUUID();
  ref = 'refs/cindy/pending/' + generation;
  meta = {
    generation, pendingCommit: git('rev-parse', 'HEAD'), baseRepo: repo, name: 'test',
    path: path.join(repo, '.cindy-worktrees', 'test'), sessionId: 'task', branch: 'cindy/test',
    sourceBranch: 'HEAD', createdAt: new Date().toISOString(),
  };
});
afterEach(async () => { if (repo) await fs.rm(repo, { recursive: true, force: true }); });

it('retains the original commit through a history rewrite, pruning and interrupted checkout', async () => {
  await reserveCheckout(meta, guard);
  await checkReservation(meta);
  await releaseCheckout(meta, guard);
  git('commit', '--allow-empty', '--amend', '-qm', 'replacement');
  git('reflog', 'expire', '--expire=now', '--all');
  git('gc', '--prune=now', '-q');
  expect(git('rev-parse', ref)).toBe(meta.pendingCommit);
  expect(git('cat-file', '-t', ref)).toBe('commit');
  await reserveCheckout(meta, guard);
  await checkReservation(meta);
  await releaseCheckout(meta, guard);
  await forgetReservationRef(meta, guard);
  await forgetReservationRef(meta, guard);
  expect(git('for-each-ref', ref)).toBe('');
}, 20_000);

it('refuses stale and symbolic pins without deleting an unrelated commit', async () => {
  await reserveCheckout(meta, guard);
  await releaseCheckout(meta, guard);
  git('commit', '--allow-empty', '-qm', 'other');
  git('update-ref', ref, 'HEAD');
  await expect(reserveCheckout(meta, guard)).rejects.toThrow('commit changed');
  await expect(forgetReservationRef(meta, guard)).rejects.toThrow('commit changed');
  expect(git('rev-parse', ref)).toBe(git('rev-parse', 'HEAD'));
  git('update-ref', 'refs/heads/other', meta.pendingCommit!);
  git('symbolic-ref', ref, 'refs/heads/other');
  await expect(forgetReservationRef(meta, guard)).rejects.toThrow('commit changed');
  expect(git('rev-parse', 'refs/heads/other')).toBe(meta.pendingCommit);
});

it('compensates marker failure only when the operation created the ref', async () => {
  for (const previous of [false, true]) {
    if (previous) git('update-ref', ref, meta.pendingCommit!);
    const write = vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(new Error('disk full'));
    try {
      await expect(reserveCheckout(meta, guard)).rejects.toThrow('disk full');
    } finally {
      write.mockRestore();
    }
    expect(Boolean(git('for-each-ref', ref))).toBe(previous);
    await expect(fs.lstat(meta.path)).rejects.toMatchObject({ code: 'ENOENT' });
  }
});
