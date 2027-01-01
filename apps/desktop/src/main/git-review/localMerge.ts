import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { enqueueGitRepoWrite } from '../git-snapshot/gitRepoWriteQueue.js';
import { trackManualTeammateWrite } from '../maker-ipc/memoryTidyWriteActivityCore.js';
import { preflightDivergedMergeTree, withBranchMutation } from '../worktree/branchSync.js';
import { runLocalGit } from './gitRunner.js';
import { revalidateActiveSelectedReviewRepo } from './multiRepoCore.js';
import type { GitReviewDeps, LocalMergeResult } from './types.js';

type Dependencies = Pick<GitReviewDeps, 'resolveScope' | 'isSessionRunning'>;
const operations = new Set([
  'MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD',
  'REVERT_HEAD', 'BISECT_START', 'BISECT_LOG', 'sequencer', 'index.lock',
]);

async function read(cwd: string, ...args: string[]) {
  return (await runLocalGit(args, { cwd, readOnly: true, maxStdoutBytes: 16 * 1024 * 1024 })).stdout.replace(/\n$/, '');
}

class OperationInProgress extends Error {}

async function checkOperation(path: string) {
  const gitDir = await read(path, 'rev-parse', '--absolute-git-dir');
  if ((await readdir(gitDir)).some(name => operations.has(name))) throw new OperationInProgress();
}

async function checkoutFor(root: string, ref: string) {
  const listing = await read(root, 'worktree', 'list', '--porcelain', '-z');
  const matches = listing.split('\0\0').filter(row => row.split('\0').includes('branch ' + ref));
  if (matches.length > 1) throw new Error('Multiple checkouts');
  if (!matches.length) {
    for (const row of listing.split('\0\0')) {
      const fields = row.split('\0');
      if (fields.includes('detached')) await checkOperation(fields[0].slice('worktree '.length));
    }
    return null;
  }
  const path = await realpath(matches[0].split('\0')[0].slice('worktree '.length));
  const common = (dir: string) => read(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir').then(p => realpath(p));
  if (await common(root) !== await common(path) || await read(path, 'symbolic-ref', 'HEAD') !== ref)
    throw new Error('Checkout changed');
  return path;
}

async function sourceRoot(deps: Dependencies, sessionId: string) {
  const scope = await deps.resolveScope(sessionId);
  if (scope.disabledReason || scope.source === 'remote' || scope.vcs === 'svn' ||
      !scope.repoRoot || !scope.worktreePath || !scope.branch) return null;
  const root = await realpath(scope.repoRoot);
  if (root !== await realpath(scope.worktreePath)) return null;
  return root;
}

export async function localMerge(
  deps: Dependencies, sessionId: string, target: string, lease?: string,
): Promise<LocalMergeResult> {
  try {
    if (await deps.isSessionRunning?.(sessionId)) return { kind: 'running' };
    const root = await sourceRoot(deps, sessionId);
    if (!root || !target || target.startsWith('-')) return { kind: 'blocked' };
    const ref = 'refs/heads/' + target;
    await read(root, 'check-ref-format', ref);
    const checkout = await checkoutFor(root, ref);
    if (checkout === root) return { kind: 'blocked' };

    async function inspect(dir: string): Promise<LocalMergeResult> {
      if (lease !== undefined) {
        await revalidateActiveSelectedReviewRepo(sessionId);
        if (await sourceRoot(deps, sessionId) !== dir || await checkoutFor(dir, ref) !== checkout)
          return { kind: 'stale' };
      }
      const sourceRef = await read(dir, 'symbolic-ref', 'HEAD');
      if (!sourceRef.startsWith('refs/heads/') || sourceRef === ref) return { kind: 'blocked' };
      const oid = (name: string) => read(dir, 'show-ref', '--verify', '--hash', name);
      const symbolic = await runLocalGit(['symbolic-ref', '-q', ref], {
        cwd: dir, readOnly: true, allowedExitCodes: [0, 1],
      });
      if (symbolic.exitCode === 0) return { kind: 'blocked' };
      const sourceOid = await oid(sourceRef);
      const targetOid = await oid(ref);
      const status = (path: string) => read(path, 'status', '--porcelain=v1', '-z', '-uall', '--ignore-submodules=none');
      if (checkout) {
        await checkOperation(checkout);
        if (await status(checkout)) return { kind: 'dirty' };
      }
      await checkOperation(dir);
      const draft = await status(dir);
      const untracked = createHash('sha256');
      if (draft) {
        const names = await read(dir, 'ls-files', '--others', '--exclude-standard', '-z');
        for (const name of names.split('\0').filter(Boolean)) {
          const stat = await lstat(join(dir, name));
          untracked.update(JSON.stringify([name, stat.size, stat.mtimeMs, stat.ctimeMs]));
        }
      }
      const staged = draft ? await read(dir, 'diff', '--cached', '--raw', '--no-abbrev', '-z', 'HEAD', '--') : '';
      const changes = draft ? await read(dir, 'diff', '--no-ext-diff', '--no-textconv', '--binary', 'HEAD', '--') : '';
      const fingerprint = createHash('sha256').update(JSON.stringify([
        sessionId, dir, checkout, sourceRef, ref, sourceOid, targetOid, draft, staged, changes, untracked.digest('hex'),
      ])).digest('hex');
      if (lease !== undefined && lease !== fingerprint) return { kind: 'stale' };
      const [behind, commits] = (await read(dir, 'rev-list', '--left-right', '--count',
        targetOid + '...' + sourceOid, '--')).split(/\s+/).map(Number);
      if (!commits) return { kind: 'current' };
      if (behind) {
        const probe = await preflightDivergedMergeTree(dir, targetOid, sourceOid, { readOnly: true });
        if (!probe.conflict) return { kind: 'diverged' };
        return probe.conflictFiles.length ? { kind: 'conflict', paths: probe.conflictFiles } : { kind: 'blocked' };
      }
      if (lease === undefined) {
        const paths = await read(dir, 'diff', '--name-only', '-z', targetOid, sourceOid, '--');
        return { kind: 'ready', source: sourceRef.slice('refs/heads/'.length), target, sourceOid,
          targetOid, commits, files: paths.split('\0').length - 1, dirty: Boolean(draft), lease: fingerprint };
      }
      if (checkout) {
        await checkOperation(checkout);
        if (await status(checkout)) return { kind: 'dirty' };
      }
      if (await checkoutFor(dir, ref) !== checkout || await read(dir, 'symbolic-ref', 'HEAD') !== sourceRef ||
          await oid(sourceRef) !== sourceOid || await oid(ref) !== targetOid) return { kind: 'stale' };
      if (await deps.isSessionRunning?.(sessionId)) return { kind: 'running' };
      if (checkout) {
        await trackManualTeammateWrite(
          { path: checkout },
          () => runLocalGit([
            '-c', 'branch.' + target + '.mergeOptions=', 'merge', '--ff-only', '--no-squash',
            '--no-autostash', '--no-overwrite-ignore', sourceOid,
          ], { cwd: checkout, settleAfterExit: true }),
        );
        if (await oid(ref) !== sourceOid) return { kind: 'blocked' };
      } else {
        await runLocalGit(['update-ref', '--no-deref', ref, sourceOid, targetOid], { cwd: dir, settleAfterExit: true });
      }
      return { kind: 'merged', pushed: false, removedWorktree: false };
    }

    if (lease === undefined) return await inspect(root);
    return await withBranchMutation(root, () => enqueueGitRepoWrite(root, () =>
      checkout ? enqueueGitRepoWrite(checkout, () => inspect(root)) : inspect(root)));
  } catch (error) {
    if (error instanceof OperationInProgress) return { kind: 'operation' };
    return { kind: 'blocked' };
  }
}
