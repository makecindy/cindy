import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildPrIndex, classifyWorktree, countStatus, mergedPrCoversHead, parseWorktreeStatus, selectPr,
} from '../repo-worktrees.mjs';

const cleanTask = {
  branch: 'feature/current-task',
  detached: false,
  dirty: 0,
  inBase: true,
  upstream: 'none',
  aheadOfUpstream: null,
  pr: null,
};

test('the CLI works through a linked directory without requiring a repository for help', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-worktree-report-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const link = path.join(root, 'scripts');
  try {
    fs.symlinkSync(fileURLToPath(new URL('..', import.meta.url)), link, 'junction');
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
    t.skip(`directory links unavailable: ${error.code}`);
    return;
  }
  const output = execFileSync(process.execPath, [path.join(link, 'repo-worktrees.mjs'), '--help'], {
    cwd: root, encoding: 'utf8',
  });
  assert.match(output, /clean HEAD in base/);
  assert.match(output, /不判定任何工作区可删除/);
});

test('a clean task at the base commit reports ancestry without authorizing cleanup', () => {
  assert.equal(classifyWorktree(cleanTask), 'clean HEAD in base');
});

test('an open PR remains active even when its current HEAD is in base', () => {
  assert.equal(classifyWorktree({ ...cleanTask, pr: { state: 'OPEN' } }), 'active PR');
});

test('an open PR remains active when upstream status is unknown', () => {
  assert.equal(classifyWorktree({
    ...cleanTask,
    inBase: false,
    upstream: 'origin/feature-current-task',
    aheadOfUpstream: null,
    pr: { state: 'OPEN' },
  }), 'active PR');
});

test('worktree status includes hidden untracked paths and preserves explicit file counts', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-worktree-status-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '--quiet');
  git('config', '--local', 'status.showUntrackedFiles', 'no');
  fs.mkdirSync(path.join(root, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git', 'info', 'exclude'), 'ignored.txt\n!drafts/\n!drafts/*\n');
  fs.writeFileSync(path.join(root, 'ignored.txt'), '');
  assert.deepEqual(countStatus(root), { dirty: 0, untracked: 0, tracked: 0 });

  fs.mkdirSync(path.join(root, 'drafts'));
  for (const name of ['one.txt', 'two.txt']) fs.writeFileSync(path.join(root, 'drafts', name), '');
  const status = countStatus(root);
  assert.deepEqual(status, { dirty: 1, untracked: 1, tracked: 0 });
  assert.equal(classifyWorktree({ ...cleanTask, ...status, detached: true }), 'detached dirty danger');

  git('config', '--local', 'status.showUntrackedFiles', 'all');
  assert.deepEqual(countStatus(root), { dirty: 2, untracked: 2, tracked: 0 });
});

test('unreadable status is not reported as clean', () => {
  assert.equal(classifyWorktree({ ...cleanTask, ...parseWorktreeStatus(null) }), 'status unavailable');
  assert.equal(classifyWorktree({ ...cleanTask, ...parseWorktreeStatus('') }), 'clean HEAD in base');
});

test('a feature branch with unknown upstream status is not reported as clean', () => {
  assert.equal(classifyWorktree({
    ...cleanTask,
    inBase: false,
    upstream: 'origin/feature-current-task',
    aheadOfUpstream: null,
  }), 'status unavailable');
});

test('main with unknown upstream status is not reported as clean', () => {
  assert.equal(classifyWorktree({
    ...cleanTask,
    branch: 'main',
    inBase: false,
    upstream: 'origin/main',
    aheadOfUpstream: null,
  }), 'status unavailable');
});

test('existing dirty and unpushed work remain visible', () => {
  for (const [patch, expected] of [
    [{ detached: true, dirty: 1 }, 'detached dirty danger'],
    [{ dirty: 1 }, 'HEAD merged, worktree dirty'],
    [{ dirty: 1, inBase: false }, 'dirty WIP'],
    [{ inBase: false }, 'local unpushed feature'],
    [{ inBase: false, upstream: 'origin/feature', aheadOfUpstream: 1 }, 'local unpushed feature'],
  ])
    assert.equal(classifyWorktree({ ...cleanTask, ...patch }), expected);
});

test('a squash-merged PR proves its covered HEAD landed, but never covers later local work', () => {
  const squashed = { ...cleanTask, inBase: false, pr: { state: 'MERGED' } };
  for (const [patch, expected] of [
    [{ dirty: 1, mergedByPr: true }, 'HEAD merged, worktree dirty'],
    [{ mergedByPr: true }, 'PR merged'],
    [{ mergedByPr: false }, 'local unpushed feature'],
    [{ mergedByPr: false, upstream: 'origin/feature', aheadOfUpstream: 2 }, 'local unpushed feature'],
    [{ pr: { state: 'CLOSED' } }, 'PR closed'],
  ])
    assert.equal(classifyWorktree({ ...squashed, ...patch }), expected, JSON.stringify(patch));
});

test('PR selection keeps open work first, then trusts the exact final commit over a reused branch name', () => {
  const head = 'a'.repeat(40);
  const oldMerged = { number: 10, state: 'MERGED', headRefName: 'feature/x', headRefOid: 'b'.repeat(40) };
  const exact = { number: 20, state: 'MERGED', headRefName: 'feature/x-renamed', headRefOid: head };
  const fork = { number: 30, state: 'MERGED', headRefName: 'feature/x', headRefOid: 'c'.repeat(40), isCrossRepository: true };
  const open = { number: 40, state: 'OPEN', headRefName: 'feature/x', headRefOid: 'd'.repeat(40) };
  const pick = (rows, at = head) => selectPr({ branch: 'feature/x', head: at, index: buildPrIndex(rows) })?.number;
  assert.equal(pick([oldMerged, exact]), 20);
  assert.equal(pick([oldMerged, exact, open]), 40);
  assert.equal(pick([fork]), undefined);
  assert.equal(pick([fork], 'c'.repeat(40)), 30);
  assert.equal(pick([oldMerged], 'e'.repeat(40)), 10);
});

test('a merged PR covers HEAD only once its merge commit is in the selected base', () => {
  const head = 'a'.repeat(40);
  const older = 'b'.repeat(40);
  const merge = 'c'.repeat(40);
  const pr = { state: 'MERGED', headRefOid: head, mergeCommit: { oid: merge } };
  const ancestry = (...pairs) => (ancestor, descendant) => pairs.includes(`${ancestor}>${descendant}`);
  const fetched = `${merge}>origin/main`;
  const covers = (patch) => mergedPrCoversHead({ head, base: 'origin/main', pr, isAncestor: ancestry(fetched), ...patch });
  assert.equal(covers({}), true);
  assert.equal(covers({ isAncestor: ancestry() }), false);
  assert.equal(covers({ head: older, isAncestor: ancestry(fetched, `${older}>${head}`) }), true);
  assert.equal(covers({ head: 'd'.repeat(40) }), false);
  assert.equal(covers({ pr: { ...pr, mergeCommit: null }, isAncestor: () => true }), false);
});
