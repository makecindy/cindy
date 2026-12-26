import path from 'node:path';
import fs from 'node:fs/promises';
import fsSync, { type BigIntStats } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { assertReadOnlyGitReady, readOnlyStatusArgs } from './readOnlyGit';
import { gitExec, GitExecError, readCommittedGitResult } from './gitExec';
import { gitPathOutput } from './gitPathOutput';
import { CONSECUTIVE_STATUS_TIMEOUT_LIMIT, createConsecutiveTimeoutBreaker } from './gitProbeBreaker';
import { fetchCheckoutSource, withBranchMutation } from './branchSync';
import type {
  CheckoutStatus,
  CheckoutSession,
  CheckoutResult,
  CheckoutReceipt,
  CheckoutBlock,
  LinkedWorktreeInfo,
} from '../../shared/worktreeCheckout';
import { MANAGED_WORKTREE_DIR_NAMES } from '../../shared/managedWorktreePaths';

export interface CheckoutActivity extends CheckoutSession {
  workDir: string;
  remoteHostId?: string | null;
}
export interface CheckoutServiceOptions {
  scanTimeoutMs?: number;
  fingerprintContentFileLimit?: number;
  fingerprintContentByteBudget?: number;
}
type Receipt = CheckoutReceipt & {
  repo: string;
  head: string;
  stash?: string;
  carrySnapshot?: string;
  fingerprint: string;
};
const DEFAULT_SCAN_TIMEOUT_MS = 25_000;
const DEFAULT_FINGERPRINT_CONTENT_FILE_LIMIT = 256;
const DEFAULT_FINGERPRINT_CONTENT_BYTE_BUDGET = 16 * 1024 * 1024;
const FINGERPRINT_STAT_CONCURRENCY = 32;
const LINKED_WORKTREE_DIRTY_MAX_COUNT = 12;
const LINKED_WORKTREE_DIRTY_CONCURRENCY = 4;
const LINKED_WORKTREE_DIRTY_TIMEOUT_MS = 1_500;
const readOpts = { timeoutMs: 5_000, extraEnv: { LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' } };
const linkedDirtyOpts = {
  timeoutMs: LINKED_WORKTREE_DIRTY_TIMEOUT_MS,
  lowPriority: true,
  disableFsMonitor: true,
  extraEnv: { LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
};
const writeOpts = { extraEnv: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' } };
const stashPrefix = ' [cindy-checkout-v1:';
const normalizePathForCompare = (value: string): string => {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};
const isUnderManagedWorktreeRoot = (repo: string, dir: string): boolean => {
  const dirKey = normalizePathForCompare(dir);
  return MANAGED_WORKTREE_DIR_NAMES.some((folder) => {
    const parent = normalizePathForCompare(path.join(repo, folder)) + path.sep;
    return dirKey.startsWith(parent);
  });
};
const countPorcelainEntries = (porcelain: string): number => {
  const fields = porcelain.split('\0');
  let count = 0;
  for (let i = 0; i < fields.length; i++) {
    if (!fields[i]) continue;
    count += 1;
    if (/[RC]/.test(fields[i].slice(0, 2))) i += 1;
  }
  return count;
};
const inside = (root: string, dir: string) => {
  const rel = path.relative(root, dir);
  return !rel || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
};
const git = async (repo: string, ...args: string[]) =>
  (await gitExec(args, repo, readOpts)).stdout.trim();
const write = async (repo: string, ...args: string[]) => {
  await gitExec(args, repo, writeOpts);
};
async function optional(repo: string, ...args: string[]) {
  try {
    return await git(repo, ...args);
  } catch (e) {
    if (e instanceof GitExecError && e.exitCode !== null && !e.timedOut) return undefined;
    throw e;
  }
}
const localBranch = (branch: string) => branch.replace(/^refs\/remotes\/origin\//, '');
const isGitTimeout = (error: unknown): boolean => error instanceof GitExecError && error.timedOut;

async function hashDirtyFiles(
  hash: ReturnType<typeof createHash>,
  repo: string,
  files: readonly string[],
  contentFileLimit: number,
  contentByteBudget: number,
): Promise<void> {
  if (!files.length) return;
  const stats = new Array<BigIntStats | null>(files.length).fill(null);
  let nextIndex = 0;
  const workerCount = Math.min(FINGERPRINT_STAT_CONCURRENCY, files.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < files.length) {
        const index = nextIndex++;
        stats[index] = await fs
          .lstat(path.join(repo, files[index]), { bigint: true })
          .catch(() => null);
      }
    }),
  );
  const allowContent = files.length <= contentFileLimit;
  let remainingBytes = contentByteBudget;
  const hashStat = (s: BigIntStats) =>
    hash.update(`stat:${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.ino}:${s.mode}`);
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const full = path.join(repo, file);
    const stat = stats[i];
    hash.update('\0').update(file).update('\0');
    if (!stat) {
      hash.update('missing');
      continue;
    }
    if (stat.isSymbolicLink()) {
      hash.update('link:').update(await fs.readlink(full).catch(() => ''));
      continue;
    }
    if (stat.isFile()) {
      const size = Number(stat.size);
      if (allowContent && Number.isSafeInteger(size) && size <= remainingBytes) {
        const limit = remainingBytes;
        const fileHash = createHash('sha256');
        let bytesRead = 0;
        let exceeded = false;
        const stream = fsSync.createReadStream(full, { start: 0, end: limit });
        try {
          for await (const chunk of stream) {
            const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
            bytesRead += buf.byteLength;
            if (bytesRead > limit) {
              exceeded = true;
              stream.destroy();
              break;
            }
            fileHash.update(buf);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
            hash.update('missing');
            continue;
          }
          throw error;
        }
        if (exceeded) {
          remainingBytes = 0;
          const fresh = await fs.lstat(full, { bigint: true }).catch(() => null);
          if (fresh?.isSymbolicLink()) {
            hash.update('link:').update(await fs.readlink(full).catch(() => ''));
          } else if (fresh) {
            hashStat(fresh);
          } else {
            hash.update('missing');
          }
        } else {
          remainingBytes = Math.max(0, remainingBytes - bytesRead);
          hash.update('bytes:').update(fileHash.digest());
        }
      } else {
        hashStat(stat);
      }
      continue;
    }
    hash.update(`other:${stat.mode}:${stat.mtimeNs}`);
  }
}

export function createCheckoutService(
  listActivity: () => Promise<CheckoutActivity[]>,
  options: CheckoutServiceOptions = {},
) {
  const scanOpts = {
    timeoutMs: options.scanTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS,
    extraEnv: { LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
  };
  const fingerprintContentFileLimit =
    options.fingerprintContentFileLimit ?? DEFAULT_FINGERPRINT_CONTENT_FILE_LIMIT;
  const fingerprintContentByteBudget =
    options.fingerprintContentByteBudget ?? DEFAULT_FINGERPRINT_CONTENT_BYTE_BUDGET;
  const receipts = new Map<string, Receipt>();
  const active = new Set<string>();
  const inFlightStatus = new Map<string, Promise<CheckoutStatus>>();
  const linkedStatus = new Map<string, {
    until: number;
    failures: number;
    counts: Map<string, number>;
  }>();
  function clearInFlightStatus(repo: string) {
    linkedStatus.delete(repo);
    const prefix = `${repo}\0`;
    for (const key of inFlightStatus.keys()) {
      if (key.startsWith(prefix)) inFlightStatus.delete(key);
    }
  }
  async function checkRoot(repo: string) {
    const result = await gitExec(
      ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir'],
      repo,
      readOpts,
    );
    const paths = gitPathOutput(result.stdout).split(process.platform === 'win32' ? /\r?\n/ : '\n');
    if (paths.length !== 3 || !paths.every(p => path.isAbsolute(p))) {
      throw new Error('Checkout requires the main checkout');
    }
    const [top, common, own] = await Promise.all(paths.map(p => fs.realpath(p)));
    if (repo !== top || common !== own) throw new Error('Checkout requires the main checkout');
    return own;
  }
  async function root(input: string) {
    const repo = await fs.realpath(input);
    await checkRoot(repo);
    return repo;
  }
  async function stashes(repo: string) {
    const output = await git(repo, 'stash', 'list', '--format=%H%x00%gs');
    const result: Array<{ id: string; branch: string }> = [];
    for (const line of output.split('\n')) {
      const [id, subject] = line.split('\0');
      const at = subject?.indexOf(stashPrefix) ?? -1;
      if (at < 0) continue;
      try {
        const saved = JSON.parse(
          Buffer.from(subject.slice(at + stashPrefix.length, -1), 'base64url').toString('utf8'),
        );
        if (saved.repo === repo && typeof saved.branch === 'string')
          result.push({ id, branch: saved.branch });
      } catch {
      }
    }
    return result;
  }
  async function computeStatus(
    repo: string,
    target?: string,
    ownLock = false,
    verifiedGitDir?: string,
    canPublish?: () => boolean,
    readOnly = false,
  ): Promise<CheckoutStatus> {
    if (target) await git(repo, 'check-ref-format', '--branch', localBranch(target));
    const head = (await optional(repo, 'rev-parse', '--verify', 'HEAD')) ?? '';
    const current = head
      ? ((await optional(repo, 'symbolic-ref', '--short', 'HEAD')) ?? head)
      : 'HEAD';
    const treeOutput = (await gitExec(['worktree', 'list', '--porcelain', '-z'], repo, readOpts))
      .stdout;
    const trees = await Promise.all(
      treeOutput
        .split('\0\0')
        .filter(Boolean)
        .map(async (block) => {
          const fields = block.split('\0');
          const dir = fields.find((x) => x.startsWith('worktree '))!.slice(9);
          const prunable = fields.some((x) => x === 'prunable' || x.startsWith('prunable '));
          const physical = await fs.realpath(dir).catch(() => path.resolve(dir));
          const existsAsDir = !prunable && await fs.lstat(physical).then(
            (st) => st.isDirectory() && !st.isSymbolicLink(),
            () => false,
          );
          return {
            dir: physical,
            dirtyKey: physical + '\0' + fields.find(x => x.startsWith('HEAD ')),
            branch: fields.find((x) => x.startsWith('branch refs/heads/'))?.slice(18),
            prunable,
            existsAsDir,
          };
        }),
    );
    const occupied = trees.filter((t) => t.dir !== repo && t.branch).map((t) => t.branch!);
    const porcelain = (
      await gitExec(
        [...(readOnly ? await readOnlyStatusArgs(repo, {}) : ['status', '--ignore-submodules=none']), '--porcelain=v1', '-z', '--untracked-files=all'],
        repo,
        scanOpts,
      )
    ).stdout;
    const fields = porcelain.split('\0');
    const files: string[] = [];
    for (let i = 0; i < fields.length; i++) {
      if (!fields[i]) continue;
      files.push(fields[i].slice(3));
      if (/[RC]/.test(fields[i].slice(0, 2))) i++;
    }
    const previewFiles = files.slice(0, 3);
    const fileDetails: NonNullable<CheckoutStatus['fileDetails']> = Object.create(null);
    for (let i = 0, count = 0; i < fields.length && count < previewFiles.length; i++) {
      const row = fields[i];
      if (!row) continue;
      count++;
      const code = row.slice(0, 2);
      if (code === '??' || code.includes('A')) fileDetails[row.slice(3)] = { kind: 'new' };
      else if (code.includes('D')) fileDetails[row.slice(3)] = { kind: 'deleted' };
      if (/[RC]/.test(code)) i++;
    }
    if (target && files.length)
      try {
        const stats = (
          await gitExec(
            [
              '--literal-pathspecs',
              'diff',
              '--numstat',
              '-z',
              '--no-renames',
              'HEAD',
              '--',
              ...previewFiles,
            ],
            repo,
            readOpts,
          )
        ).stdout;
        for (const row of stats.split('\0')) {
          const match = /^(\d+)\t(\d+)\t([\s\S]+)$/.exec(row);
          if (match)
            fileDetails[match[3]] = {
              ...fileDetails[match[3]],
              added: Number(match[1]),
              removed: Number(match[2]),
            };
        }
      } catch {
      }
    const hash = createHash('sha256').update(head).update(porcelain);
    hash.update(
      (
        await gitExec(
          ['diff', '--cached', '--raw', '-z', ...(head ? ['HEAD'] : []), '--'],
          repo,
          scanOpts,
        )
      ).stdout,
    );
    await hashDirtyFiles(
      hash,
      repo,
      files,
      fingerprintContentFileLimit,
      fingerprintContentByteBudget,
    );
    let blocked: CheckoutBlock | undefined = fields.some((row) => /^(?:.U|U.|AA|DD) /.test(row))
      ? 'operation'
      : undefined;
    const gitDir = verifiedGitDir ?? await git(repo, 'rev-parse', '--absolute-git-dir');
    for (const marker of [
      'MERGE_HEAD',
      'REBASE_HEAD',
      'CHERRY_PICK_HEAD',
      'REVERT_HEAD',
      'rebase-apply',
      'rebase-merge',
      'sequencer',
      'BISECT_LOG',
    ]) {
      if (
        await fs.stat(path.join(gitDir, marker)).then(
          () => true,
          () => false,
        )
      )
        blocked = 'operation';
    }
    if (!blocked && target && occupied.includes(localBranch(target))) blocked = 'occupied';
    let carryAllowed = true;
    let ignoredCollision: CheckoutStatus['ignoredCollision'];
    if (target) {
      const targetRef = target.startsWith('refs/remotes/origin/') ? target : `refs/heads/${target}`;
      const commit = await optional(repo, 'rev-parse', '--verify', `${targetRef}^{commit}`);
      if (!commit) blocked ??= 'missing';
      else {
        if (files.length) {
          try {
            await gitExec(['read-tree', '-m', '-u', '-n', 'HEAD', commit], repo, scanOpts);
          } catch (error) {
            if (isGitTimeout(error)) throw error;
            carryAllowed = false;
          }
        }
        try {
          const ignored = (
            await gitExec(
              ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
              repo,
              scanOpts,
            )
          ).stdout
            .split('\0')
            .filter(Boolean)
            .map((file) => file.replace(/\/$/, ''));
          if (ignored.length) {
            const changes = (
              await gitExec(['diff', '--name-only', '-z', 'HEAD', commit, '--'], repo, scanOpts)
            ).stdout
              .split('\0')
              .filter(Boolean);
            const collisions = ignored.filter((a) =>
              changes.some((b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)),
            );
            if (collisions.length) {
              ignoredCollision = { branch: localBranch(target), paths: collisions };
              carryAllowed = false;
              blocked ??= 'conflict';
            }
          }
        } catch (error) {
          if (isGitTimeout(error)) throw error;
          carryAllowed = false;
          blocked ??= 'git';
        }
      }
    }
    const sessionsByDir = new Map<string, CheckoutSession[]>();
    for (const s of await listActivity()) {
      if (s.remoteHostId) continue;
      const dir = await fs.realpath(s.workDir).catch(() => null);
      if (!dir) continue;
      const owner = trees
        .filter((t) => inside(t.dir, dir))
        .sort((a, b) => b.dir.length - a.dir.length)[0];
      if (!owner) continue;
      const list = sessionsByDir.get(owner.dir) ?? [];
      list.push({ id: s.id, name: s.name, running: s.running });
      sessionsByDir.set(owner.dir, list);
    }
    const sessions: CheckoutSession[] = sessionsByDir.get(repo) ?? [];
    const linkedTreeCandidates = trees.filter((t) => t.dir !== repo && t.branch && t.existsAsDir);
    let linkedWorktrees: LinkedWorktreeInfo[] | undefined;
    if (linkedTreeCandidates.length > 0) {
      const cached = !target && !ownLock ? linkedStatus.get(repo) : undefined;
      const fresh = cached && cached.until > performance.now();
      const dirtyCounts = fresh ? cached.counts : new Map<string, number>();
      if (!target && !fresh) {
        const probeTargets = linkedTreeCandidates.slice(0, LINKED_WORKTREE_DIRTY_MAX_COUNT);
        const dirtyProbeBreaker = createConsecutiveTimeoutBreaker(CONSECUTIVE_STATUS_TIMEOUT_LIMIT);
        let cursor = 0;
        const workers = Array.from(
          { length: Math.min(LINKED_WORKTREE_DIRTY_CONCURRENCY, probeTargets.length) },
          async () => {
            while (cursor < probeTargets.length) {
              if (dirtyProbeBreaker.tripped) break;
              const item = probeTargets[cursor++];
              try {
                const stat = await fs.lstat(item.dir);
                if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
                const outcome = await dirtyProbeBreaker.run(async () =>
                  gitExec(
                    [...(readOnly ? await readOnlyStatusArgs(item.dir, {}) : ['status']), '--porcelain=v1', '-z', '--untracked-files=normal'],
                    item.dir,
                    linkedDirtyOpts,
                  ),
                );
                if (!outcome.skipped) {
                  dirtyCounts.set(item.dirtyKey, countPorcelainEntries(outcome.value.stdout));
                }
              } catch {
              }
            }
          },
        );
        await Promise.all(workers);
        if (canPublish?.() && !active.has(repo)) {
          const failures = dirtyProbeBreaker.tripped ? Math.min((cached?.failures ?? 0) + 1, 5) : 0;
          const ttl = failures ? 5_000 * 2 ** (failures - 1) : 1_000;
          linkedStatus.delete(repo);
          if (linkedStatus.size >= 64) linkedStatus.delete(linkedStatus.keys().next().value!);
          linkedStatus.set(repo, { until: performance.now() + ttl, failures, counts: failures ? new Map() : dirtyCounts });
        }
      }
      linkedWorktrees = linkedTreeCandidates.map((t) => {
        const dirtyFiles = dirtyCounts.get(t.dirtyKey);
        return {
          path: t.dir,
          branch: t.branch!,
          managed: isUnderManagedWorktreeRoot(repo, t.dir),
          ...(dirtyFiles !== undefined ? { dirtyFiles } : {}),
          sessions: sessionsByDir.get(t.dir) ?? [],
        };
      });
    }
    if (sessions.some((s) => s.running) || (!ownLock && active.has(repo))) blocked = 'busy';
    return {
      current,
      head,
      files,
      ...(target ? { fileDetails } : {}),
      fingerprint: hash.digest('hex'),
      sessions,
      occupied,
      ...(linkedWorktrees ? { linkedWorktrees } : {}),
      blocked,
      carryAllowed,
      ...(ignoredCollision ? { ignoredCollision } : {}),
      stashes: (await stashes(repo)).filter((s) => s.branch === current),
    };
  }
  async function status(input: string, target?: string): Promise<CheckoutStatus> {
    const repo = await fs.realpath(input);
    const key = `${repo}\0${target ?? ''}`;
    const existing = inFlightStatus.get(key);
    if (existing) return existing;
    const pending: Promise<CheckoutStatus> = checkRoot(repo).then(gitDir =>
      computeStatus(repo, target, false, gitDir, () => inFlightStatus.get(key) === pending),
    ).finally(() => {
      if (inFlightStatus.get(key) === pending) inFlightStatus.delete(key);
    });
    inFlightStatus.set(key, pending);
    return pending;
  }
  async function applyStash(repo: string, id: string) {
    await write(repo, 'stash', 'apply', '--index', id);
    const ids = (await git(repo, 'stash', 'list', '--format=%H')).split('\n');
    const index = ids.indexOf(id);
    if (index >= 0) await write(repo, 'stash', 'drop', `stash@{${index}}`);
  }
  async function locked<T>(repo: string, fn: () => Promise<T>) {
    if (active.has(repo)) throw new Error('Checkout already running');
    active.add(repo);
    clearInFlightStatus(repo);
    try {
      return await withBranchMutation(repo, fn);
    } finally {
      clearInFlightStatus(repo);
      active.delete(repo);
    }
  }
  function committedStatus(repo: string) {
    return readCommittedGitResult(async readOnly => {
      if (readOnly) await assertReadOnlyGitReady(repo, {});
      return computeStatus(repo, undefined, true, undefined, undefined, readOnly);
    });
  }
  async function hasDirtySubmodule(repo: string) {
    const { stdout } = await gitExec(
      ['status', '--porcelain=v2', '--ignore-submodules=none', '--untracked-files=normal'],
      repo,
      scanOpts,
    );
    return /^[12u] \S{2} S[.C](?:M[.U]|\.U) /m.test(stdout);
  }
  async function preflight(repo: string, target?: string) {
    return computeStatus(repo, target, true);
  }
  return {
    status,
    async switch(
      input: string,
      branch: string,
      expected: string,
      fingerprint: string,
      strategy: 'carry' | 'stash',
      assertScope: () => void = () => {},
    ): Promise<CheckoutResult> {
      const repo = await root(input);
      return locked(repo, async () => {
        let before = await preflight(repo, branch);
        if (before.blocked) return { status: before, blocked: before.blocked };
        if (before.current !== expected || before.fingerprint !== fingerprint)
          return { status: before, blocked: 'changed' };
        const target = localBranch(branch);
        let fetchedCommits = 0;
        if (branch.startsWith('refs/remotes/origin/')) {
          if (strategy === 'stash' && before.files.length && await hasDirtySubmodule(repo))
            return { status: before, blocked: 'dirtySubmodule' };
          assertScope();
          const fetched = await fetchCheckoutSource({ baseRepo: repo, branch });
          if (fetched.status.blocked) return { status: before, blocked: 'git' };
          fetchedCommits = fetched.updated;
          const local = await optional(
            repo,
            'rev-parse',
            '--verify',
            `refs/heads/${target}^{commit}`,
          );
          const remote = await git(repo, 'rev-parse', branch);
          if (local) {
            const counts = (
              await git(repo, 'rev-list', '--left-right', '--count', `${local}...${remote}`)
            )
              .split(/\s+/)
              .map(Number);
            if (counts[0] && counts[1]) return { status: before, blocked: 'diverged' };
          }
        }
        before = await preflight(repo, branch);
        if (before.blocked) return { status: before, blocked: before.blocked };
        if (before.current !== expected || before.fingerprint !== fingerprint)
          return { status: before, blocked: 'changed' };
        if (strategy === 'carry' && !before.carryAllowed)
          return { status: before, blocked: 'conflict' };
        assertScope();
        const carrySnapshot =
          strategy === 'carry' && before.files.length
            ? (await gitExec(['stash', 'create'], repo, writeOpts)).stdout.trim() || undefined
            : undefined;
        let stash: string | undefined;
        if (strategy === 'stash' && before.files.length) {
          if (await hasDirtySubmodule(repo)) return { status: before, blocked: 'dirtySubmodule' };
          assertScope();
          const previousStash = await optional(repo, 'rev-parse', '--verify', 'refs/stash');
          await write(
            repo,
            'stash',
            'push',
            '--include-untracked',
            '--message',
            `Cindy: before switching to ${target}${stashPrefix}${Buffer.from(JSON.stringify({ repo, branch: before.current })).toString('base64url')}]`,
          );
          stash = await optional(repo, 'rev-parse', '--verify', 'refs/stash');
          const saved = await preflight(repo, branch);
          if (
            !stash ||
            stash === previousStash ||
            saved.files.length ||
            saved.blocked ||
            saved.current !== before.current
          )
            return { status: saved, blocked: saved.blocked ?? 'changed' };
        }
        assertScope();
        let partialFailure = false;
        try {
          if (
            branch.startsWith('refs/remotes/origin/') &&
            !(await optional(repo, 'rev-parse', '--verify', `refs/heads/${target}^{commit}`))
          ) {
            await write(repo, 'switch', '--no-overwrite-ignore', '-c', target, '--track', branch);
          } else {
            await write(repo, 'switch', '--no-overwrite-ignore', target);
          }
          if (branch.startsWith('refs/remotes/origin/')) {
            assertScope();
            await write(
              repo,
              'merge',
              '--ff-only',
              '--no-autostash',
              '--no-overwrite-ignore',
              branch,
            );
          }
        } catch {
          if (carrySnapshot)
            await write(repo, 'stash', 'store', '-m', 'Cindy: checkout recovery', carrySnapshot);
          const current = await optional(repo, 'symbolic-ref', '--short', 'HEAD');
          if (current === before.current) {
            if (stash) await applyStash(repo, stash).catch(() => undefined);
            return { status: await preflight(repo), blocked: 'git' };
          }
          if (current !== target) return { status: await preflight(repo), blocked: 'changed' };
          partialFailure = true;
        }
        let after: CheckoutStatus;
        try {
          after = partialFailure ? await preflight(repo) : await committedStatus(repo);
        } catch (error) {
          if (carrySnapshot)
            await write(repo, 'stash', 'store', '-m', 'Cindy: checkout recovery', carrySnapshot);
          throw error;
        }
        const receipt: Receipt = {
          id: randomUUID(),
          repo,
          from: before.current,
          head: before.head,
          to: target,
          strategy,
          hadChanges: !!before.files.length,
          ...(fetchedCommits ? { fetchedCommits } : {}),
          stash,
          carrySnapshot,
          fingerprint: after.fingerprint,
          sessions: before.sessions,
        };
        receipts.set(receipt.id, receipt);
        return {
          status: after,
          receipt: {
            id: receipt.id,
            from: receipt.from,
            to: receipt.to,
            strategy: receipt.strategy,
            hadChanges: receipt.hadChanges,
            sessions: receipt.sessions,
            ...(fetchedCommits ? { fetchedCommits } : {}),
          },
          ...(partialFailure ? { blocked: 'git' as const } : {}),
        };
      });
    },
    async undo(
      input: string,
      id: string,
      assertScope: () => void = () => {},
    ): Promise<CheckoutResult> {
      const repo = await root(input);
      return locked(repo, async () => {
        const receipt = receipts.get(id);
        const before = await preflight(repo);
        if (!receipt || receipt.repo !== repo || before.current !== receipt.to)
          return { status: before, blocked: 'changed' };
        if (before.blocked) return { status: before, blocked: before.blocked };
        if (before.fingerprint !== receipt.fingerprint)
          return { status: before, blocked: 'changed' };
        const originalHead = await optional(
          repo,
          'rev-parse',
          '--verify',
          receipt.from === receipt.head ? receipt.head : `refs/heads/${receipt.from}`,
        );
        if (receipt.from !== receipt.to && originalHead !== receipt.head)
          return { status: before, blocked: 'changed' };
        if (receipt.stash && before.files.length) return { status: before, blocked: 'dirty' };
        if (before.occupied.includes(receipt.from)) return { status: before, blocked: 'occupied' };
        if (receipt.stash && !(await stashes(repo)).some((s) => s.id === receipt.stash))
          return { status: before, blocked: 'changed' };
        assertScope();
        const detached = receipt.from === receipt.head;
        if (receipt.carrySnapshot) {
          await write(repo, 'stash', 'store', '-m', 'Cindy: undo recovery', receipt.carrySnapshot);
        }
        try {
          if (receipt.carrySnapshot)
            await write(repo, 'restore', '--source=HEAD', '--staged', '--worktree', '--', '.');
          await write(
            repo,
            'switch',
            '--no-overwrite-ignore',
            ...(detached ? ['--detach', receipt.head] : [receipt.from]),
          );
          if (
            receipt.from !== receipt.to &&
            (await git(repo, 'rev-parse', 'HEAD')) !== receipt.head
          )
            return { status: await preflight(repo), blocked: 'changed' };
          if (receipt.carrySnapshot) await applyStash(repo, receipt.carrySnapshot);
          if (receipt.stash) await applyStash(repo, receipt.stash);
        } catch {
          return { status: await preflight(repo), blocked: 'git' };
        }
        receipts.delete(id);
        return { status: await committedStatus(repo), undoApplied: true };
      });
    },
    async restore(
      input: string,
      id: string,
      expected: string,
      assertScope: () => void = () => {},
    ): Promise<CheckoutResult> {
      const repo = await root(input);
      return locked(repo, async () => {
        const before = await preflight(repo);
        if (before.blocked) return { status: before, blocked: before.blocked };
        if (before.current !== expected || !before.stashes.some((s) => s.id === id))
          return { status: before, blocked: 'changed' };
        if (before.files.length) return { status: before, blocked: 'dirty' };
        assertScope();
        await applyStash(repo, id);
        return { status: await committedStatus(repo) };
      });
    },
  };
}
