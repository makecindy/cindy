import os from 'node:os';
import path from 'node:path';
import { MANAGED_WORKTREE_DIR_NAME } from '../../shared/managedWorktreePaths';
import { isManagedWorktreeBranchForName } from '../../shared/managedWorktreeBranches';
import { inspectGitOperationState, isValidGitOid } from './conflictSnapshot';
import { gitExec, GitExecError, type GitExecOpts } from './gitExec';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';
import { physicalWorktreeKey } from './resourceLock';
import type { WorktreeMeta } from './types';

export function canRetryLongPathCheckout(meta: WorktreeMeta, failure?: Error): boolean {
  if (os.platform() !== 'win32' || !meta.backgroundCheckoutPending || !meta.generation || meta.creationMs == null
    || meta.pendingCommit || meta.activatingBranch || meta.multibox || meta.sparseProfile || meta.quarantinePath
    || meta.pendingSessionTransfer || !isManagedWorktreeBranchForName(meta.branch, meta.name)) return false;
  if (!failure) return true;
  return isConfirmedLongPathCheckoutFailure(failure);
}

const LONG_PATH_CHECKOUT_PROGRESS_RE =
  /^(?:Updating files|Checking out files):\s*\d{1,3}%\s*\(\d+\/\d+\)(?:,\s*[\d.]+\s*(?:bytes|[KMGT]i?B|B)(?:\s*\|\s*[\d.]+\s*(?:bytes|[KMGT]i?B|B)\/s)?)?(?:,\s*done\.)?$/i;
const LONG_PATH_CHECKOUT_ERROR_RE = /^error: unable to create file .+: file ?name too long$/i;

export function isConfirmedLongPathCheckoutFailure(failure: unknown): failure is GitExecError {
  if (
    os.platform() !== 'win32'
    || !(failure instanceof GitExecError)
    || failure.aborted
    || failure.timedOut
    || failure.cleanupUnconfirmed
    || failure.exitCode !== 255
  ) {
    return false;
  }
  const matchesCommand =
    failure.args.slice(-6).join(' ') === 'read-tree -m -u -v --no-recurse-submodules HEAD'
    || failure.args.slice(-5).join(' ') === 'checkout --progress --no-recurse-submodules --force HEAD'
    || failure.args.slice(-8).join(' ') === 'checkout --progress --no-recurse-submodules HEAD -- . :(exclude).claude :(exclude).sivi'
    || failure.args.slice(-7).join(' ') === 'checkout --no-recurse-submodules HEAD -- . :(exclude).claude :(exclude).sivi';
  if (!matchesCommand) return false;
  const errorLines = failure.stderr
    .split(/\r?\n|\r/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !LONG_PATH_CHECKOUT_PROGRESS_RE.test(line));
  return errorLines.length > 0 && errorLines.every(line => LONG_PATH_CHECKOUT_ERROR_RE.test(line));
}

function isLongCheckoutPath(root: string, file: string): boolean {
  return !!file && !file.includes('\uFFFD') && path.join(root, file).length >= 260 && !/^(?:\.claude|\.sivi)(?:\/|$)/i.test(file);
}

function unmaterializedPaths(root: string, deleted: string, stats: string): string[] {
  const fields = deleted.split('\0');
  if (fields.pop() !== '' || fields.length % 2) return [];
  const files: string[] = [];
  const emptyStat = /^  ctime: 0:0\r?\n  mtime: 0:0\r?\n  dev: 0\tino: 0\r?\n  uid: 0\tgid: 0\r?\n  size: 0\tflags: 0\r?\n/;
  for (let i = 0; i < fields.length; i += 2) {
    const file = fields[i + 1]!;
    if (!/^:100(?:644|755) 000000 [0-9a-f]+ 0+ D$/.test(fields[i]!) || !isLongCheckoutPath(root, file)
      || !stats.startsWith(file + '\0')) return [];
    const entry = stats.slice(file.length + 1);
    const match = emptyStat.exec(entry);
    if (!match) return [];
    stats = entry.slice(match[0].length);
    files.push(file);
  }
  return stats ? [] : files;
}

export async function restoreMissingLongPaths(
  meta: WorktreeMeta,
  options: GitExecOpts,
  recordRecovery: (head: string) => Promise<void>,
): Promise<boolean> {
  const root = await physicalWorktreeKey(meta.path);
  const base = await physicalWorktreeKey(meta.baseRepo);
  const expected = path.join(base, MANAGED_WORKTREE_DIR_NAME, meta.name);
  if (root !== (process.platform === 'win32' ? expected.toLowerCase() : expected) || path.basename(meta.path) !== meta.name) return false;
  const git = async (args: string[], cwd = meta.path, input?: string) => {
    const result = await gitExec(['-c', 'core.longpaths=true', ...args], cwd, {
      ...options, input, maxBuffer: GIT_LISTING_MAX_BUFFER, disableFsMonitor: true, disableAutoMaintenance: true, repairSafeDirectory: false,
      extraEnv: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' },
    });
    return result.stdout;
  };
  const baseDir = (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], meta.baseRepo)).trimEnd();
  const verify = async () => {
    const [dir, top, branch] = (await git([
      'rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel', '--symbolic-full-name', 'HEAD',
    ])).trimEnd().split(/\r?\n/);
    if (!dir || !top || !baseDir || branch !== 'refs/heads/' + meta.branch || await physicalWorktreeKey(top) !== root
      || await physicalWorktreeKey(dir) !== await physicalWorktreeKey(baseDir)) return null;
    if (await inspectGitOperationState(meta.path, { repairSafeDirectory: false, signal: options.signal }) !== 'none') return null;
    if ((await git(['config', '--get', '--bool', '--default', 'false', 'core.sparseCheckout'])).trim() !== 'false') return null;
    const oid = (await git(['rev-parse', '--verify', 'HEAD'])).trim();
    if (!isValidGitOid(oid) || (await git(['reflog', 'show', '-2', '--format=%H', 'HEAD'])).trim() !== oid) return null;
    if (await git(['diff', '--cached', '--name-only', '--no-renames', '--no-ext-diff', '--ignore-submodules=none', '-z', oid, '--'])) return null;
    const tracked = await git(['ls-files', '-v', '--stage', '-z', '--']);
    let hasLongFile = false;
    for (const entry of tracked.matchAll(/([^\0\t]+)\t([^\0]+)\0/g)) {
      if (!entry[1]!.startsWith('H ')) return null;
      if (!isLongCheckoutPath(meta.path, entry[2]!)) continue;
      if (!/^H 100(?:644|755) [0-9a-f]+ 0$/.test(entry[1]!)) return null;
      hasLongFile = true;
    }
    if (!hasLongFile) return null;
    const changes = await git([
      '-c', 'diff.autoRefreshIndex=true', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames',
      '--name-only', '--diff-filter=d', '--ignore-submodules=none', '-z', '--',
    ]);
    if (changes.split('\0').some(file => isLongCheckoutPath(meta.path, file))) return null;
    return oid;
  };
  const head = await verify();
  if (!head) return false;
  const recovery = meta.longPathRecovery;
  if (recovery && (recovery.generation !== meta.generation || recovery.head !== head)) return false;
  const deleted = () => git(['diff-files', '--no-renames', '--raw', '--diff-filter=D', '--ignore-submodules=none', '-z', '--']);
  const missing = await deleted();
  const stats = await git(['ls-files', '--deleted', '--debug', '-z', '--']);
  if (missing || stats) {
    const paths = unmaterializedPaths(meta.path, missing, stats);
    if (!paths.length) return false;
    if (!recovery) await recordRecovery(head);
    await git(['checkout-index', '--index', '--stdin', '-z'], meta.path, paths.join('\0') + '\0');
  } else if (!recovery) return false;
  const isComplete = async () => (await deleted()) === '' && await verify() === head;
  if (!(await isComplete())) return false;
  await git(['hook', 'run', '--ignore-missing', 'post-checkout', '--', head, head, '0']);
  return isComplete();
}
