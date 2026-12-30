import path from 'node:path';
import { MANAGED_WORKTREE_DIR_NAME } from '../../shared/managedWorktreePaths';
import { isManagedWorktreeBranchForName } from '../../shared/managedWorktreeBranches';
import { inspectGitOperationState, isValidGitOid } from './conflictSnapshot';
import { gitExec, GitExecError, type GitExecOpts } from './gitExec';
import { gitExecSettledWrite } from './gitExecSettledWrite';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';
import { physicalWorktreeKey } from './resourceLock';
import { detectWorktreeGitLock } from './resourceSafety';
import type { WorktreeMeta } from './types';

export function isConfirmedCheckoutTimeout(failure?: Error): boolean {
  return failure instanceof GitExecError && failure.timedOut && !failure.aborted && !failure.cleanupUnconfirmed
    && (failure.args.includes('checkout') || failure.args.includes('read-tree'));
}

export function checkoutTimeoutHookFlag(meta: WorktreeMeta, failure?: Error): '0' | '1' {
  const recorded = meta.checkoutTimeoutRecovery?.checkoutFlag;
  if (recorded === '0' || recorded === '1') return recorded;
  if (failure instanceof GitExecError) {
    const checkout = failure.args.indexOf('checkout');
    if (checkout >= 0 && !failure.args.slice(checkout + 1).includes('--')) return '1';
  }
  return '0';
}

export function canRevalidateCheckoutTimeout(meta: WorktreeMeta, failure?: Error): boolean {
  return Boolean(meta.backgroundCheckoutPending && meta.generation && meta.creationMs != null
    && !meta.pendingCommit && !meta.activatingBranch && !meta.multibox && !meta.sparseProfile && !meta.quarantinePath
    && !meta.pendingSessionTransfer && isManagedWorktreeBranchForName(meta.branch, meta.name)
    && !meta.checkoutTimeoutRecovery?.retryBlocked
    && (!meta.checkoutTimeoutRecovery || meta.checkoutTimeoutRecovery.generation === meta.generation)
    && (isConfirmedCheckoutTimeout(failure) || (!failure && meta.checkoutTimeoutRecovery?.generation === meta.generation)));
}

export async function revalidateCheckoutTimeout(meta: WorktreeMeta, options: GitExecOpts, checkoutFlag: '0' | '1'): Promise<boolean> {
  const root = await physicalWorktreeKey(meta.path);
  const base = await physicalWorktreeKey(meta.baseRepo);
  const expected = path.join(base, MANAGED_WORKTREE_DIR_NAME, meta.name);
  if (root !== (process.platform === 'win32' ? expected.toLowerCase() : expected) || path.basename(meta.path) !== meta.name) return false;
  const gitOptions: GitExecOpts = {
    ...options, maxBuffer: GIT_LISTING_MAX_BUFFER, disableAutoMaintenance: true, disableFsMonitor: true,
    repairSafeDirectory: false, enableLongPaths: true,
    extraEnv: { LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  };
  const git = async (args: string[], cwd = meta.path) => (await gitExec(args, cwd, gitOptions)).stdout;
  const common = (await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], meta.baseRepo)).trimEnd();
  const verify = async () => {
    if (await detectWorktreeGitLock(meta) || await inspectGitOperationState(meta.path, options) !== 'none') return null;
    const [dir, top, branch] = (await git([
      'rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel', '--symbolic-full-name', 'HEAD',
    ])).trimEnd().split(/\r?\n/);
    if (!dir || !top || branch !== 'refs/heads/' + meta.branch || await physicalWorktreeKey(top) !== root
      || await physicalWorktreeKey(dir) !== await physicalWorktreeKey(common)) return null;
    if ((await git(['config', '--get', '--bool', '--default', 'false', 'core.sparseCheckout'])).trim() !== 'false') return null;
    const head = (await git(['rev-parse', '--verify', 'HEAD'])).trim();
    if (!isValidGitOid(head) || (meta.checkoutTimeoutRecovery && meta.checkoutTimeoutRecovery.head !== head)) return null;
    if (!meta.checkoutTimeoutRecovery) {
      const history = (await git(['reflog', 'show', '-2', '--format=%H', 'HEAD'])).trim().split(/\r?\n/);
      if (history.some(oid => oid !== head)) return null;
    }
    const tracked = await git(['ls-files', '-v', '--stage', '-z', '--']);
    if (!tracked || tracked.split('\0').some(entry => entry && !/^H (?:100644|100755|120000) [0-9a-f]+ 0\t/.test(entry))) return null;
    if (await git(['diff', '--cached', '--name-only', '--no-renames', '--no-ext-diff', '--ignore-submodules=none', '-z', head, '--'])) return null;
    if (await git(['diff', '--name-only', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '-z', '--'])) return null;
    return head;
  };
  const head = await verify();
  if (!head) return false;
  await gitExecSettledWrite(['hook', 'run', '--ignore-missing', 'post-checkout', '--', head, head, checkoutFlag], meta.path, gitOptions);
  return await verify() === head;
}
