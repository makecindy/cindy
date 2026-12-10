import { access, lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { CindyMakeTaskPreparation, MakeTaskWorkspace } from '../../shared/cindyMakeDoctor.js';
import { runSourceGit } from './sourceGit.js';
import { contentRef, snapshotContent, applyContent, taskContentRef } from './sourceContent.js';
import { assertPnpmInstallContained, assertPnpmInstallLinksContained } from './pnpmWriteRoots.js';
import { runSourcePnpm, withUnverifiedPnpmEnv } from './sourcePnpm.js';
import {
  CINDY_MAKE_RUN_ID_PATTERN,
  CINDY_PERSONAL_BRANCH,
  isCindyMakeWorktreePath,
  makeSourceCheckoutPath,
  makeTaskBranch,
  makeTaskWorktreePath,
  makeWorktreesRoot,
} from './sourcePaths.js';

export type TaskWorkspacePhase = 'checking' | 'creating' | 'installing';

export interface TaskWorkspaceDeps {
  processEnvironment: NodeJS.ProcessEnv;
  git?: typeof runSourceGit;
  pnpm?: typeof runSourcePnpm;
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

export async function createCindyMakeWorktree(
  userData: string,
  runId: string,
  signal: AbortSignal,
  deps: TaskWorkspaceDeps,
  onPhase: (phase: TaskWorkspacePhase) => void = () => {},
): Promise<MakeTaskWorkspace> {
  if (!CINDY_MAKE_RUN_ID_PATTERN.test(runId)) {
    throw Object.assign(new Error('invalid run id'), { code: 'gitFailed' });
  }
  const git = deps.git ?? runSourceGit;
  const env = deps.processEnvironment;
  const contentGit = (args: string[], cwd: string, indexFile?: string) =>
    git({ ...env, ...(indexFile ? { GIT_INDEX_FILE: indexFile } : {}) }, args, cwd, signal);
  const sourcePath = makeSourceCheckoutPath(userData);
  const worktreePath = makeTaskWorktreePath(userData, runId);
  const branch = makeTaskBranch(runId);
  onPhase('checking');
  if (!(await exists(path.join(sourcePath, '.git')))) {
    throw Object.assign(new Error('source missing'), { code: 'environmentNotReady' });
  }
  const hasPersonal = await git(
    env,
    ['branch', '--list', CINDY_PERSONAL_BRANCH],
    sourcePath,
    signal,
  );
  if (!hasPersonal.trim()) {
    throw Object.assign(new Error('personal branch missing'), { code: 'environmentNotReady' });
  }
  const baseCommit = await git(
    env,
    ['rev-parse', `${CINDY_PERSONAL_BRANCH}^{commit}`],
    sourcePath,
    signal,
  );
  const hasBranch = (await git(env, ['branch', '--list', branch], sourcePath, signal)).trim();
  const worktreeGitFile = path.join(worktreePath, '.git');
  if (await exists(worktreePath)) {
    if ((await lstat(worktreePath)).isSymbolicLink() || !(await exists(worktreeGitFile))) {
      throw Object.assign(new Error('worktree path occupied'), { code: 'gitFailed' });
    }
    const current = (
      await git(env, ['rev-parse', '--abbrev-ref', 'HEAD'], worktreePath, signal)
    ).trim();
    if (current !== branch) {
      throw Object.assign(new Error('worktree on unexpected branch'), { code: 'gitFailed' });
    }
    const common = (
      await git(
        env,
        ['rev-parse', '--path-format=absolute', '--git-common-dir'],
        worktreePath,
        signal,
      )
    ).trim();
    const canonical = (value: string) =>
      process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
    if (
      canonical(await realpath(common)) !== canonical(await realpath(path.join(sourcePath, '.git')))
    )
      throw Object.assign(new Error('foreign worktree'), { code: 'gitFailed' });
    const tree = await contentRef(contentGit, sourcePath, taskContentRef(runId, 'base'));
    if (tree && !(await contentRef(contentGit, sourcePath, taskContentRef(runId, 'initialized')))) {
      const currentTree = await snapshotContent(contentGit, worktreePath);
      const headTree = (await git(env, ['rev-parse', 'HEAD^{tree}'], worktreePath, signal)).trim();
      if (currentTree !== tree) {
        if (currentTree !== headTree)
          throw Object.assign(new Error('unfinished inheritance with edits'), { code: 'dirty' });
        await applyContent(contentGit, worktreePath, headTree, tree);
      }
      await contentGit(['update-ref', taskContentRef(runId, 'initialized'), tree], sourcePath);
    }
  } else {
    onPhase('creating');
    if (
      (await git(env, ['branch', '--show-current'], sourcePath, signal)).trim() !==
      CINDY_PERSONAL_BRANCH
    )
      throw Object.assign(new Error('unexpected source branch'), { code: 'gitFailed' });
    const baseRef = taskContentRef(runId, 'base');
    let tree = await contentRef(contentGit, sourcePath, baseRef);
    if (!tree && !hasBranch) tree = await snapshotContent(contentGit, sourcePath, baseRef);
    await mkdir(makeWorktreesRoot(userData), { recursive: true });
    if (hasBranch) {
      await git(env, ['worktree', 'prune'], sourcePath, signal);
      await git(env, ['worktree', 'add', worktreePath, branch], sourcePath, signal);
    } else {
      await git(
        env,
        ['worktree', 'add', '-b', branch, worktreePath, CINDY_PERSONAL_BRANCH],
        sourcePath,
        signal,
      );
    }
    if (tree) {
      const headTree = (await git(env, ['rev-parse', 'HEAD^{tree}'], worktreePath, signal)).trim();
      await applyContent(contentGit, worktreePath, headTree, tree);
      await contentGit(['update-ref', taskContentRef(runId, 'initialized'), tree], sourcePath);
    }
  }
  return { path: worktreePath, branch, baseCommit: baseCommit.trim() };
}

export async function installCindyMakeWorktree(
  userData: string,
  workspace: MakeTaskWorkspace,
  signal: AbortSignal,
  deps: TaskWorkspaceDeps,
  onPhase: (phase: TaskWorkspacePhase) => void = () => {},
  onProgress?: (progress: NonNullable<CindyMakeTaskPreparation['dependencies']>) => void,
  options: { ignoreScripts?: boolean } = {},
): Promise<MakeTaskWorkspace> {
  const pnpm = deps.pnpm ?? runSourcePnpm;
  onPhase('installing');
  signal.throwIfAborted();
  if (!isCindyMakeWorktreePath(userData, workspace.path)) {
    throw Object.assign(new Error('invalid task workspace'), { code: 'gitFailed' });
  }
  if (options.ignoreScripts) {
    await assertPnpmInstallContained(workspace.path);
  }
  const install = (environment: NodeJS.ProcessEnv) => pnpm(
    environment,
    [
      'install',
      '--frozen-lockfile',
      '--prefer-offline',
      '--prod=false',
      ...(options.ignoreScripts
        ? [
            '--ignore-scripts',
            '--ignore-pnpmfile',
            '--config.modules-dir=node_modules',
            '--config.virtual-store-dir=node_modules/.pnpm',
            '--config.store-dir=node_modules/.cindy-make-store',
            '--config.strict-ssl=true',
          ]
        : []),
    ],
    workspace.path,
    signal,
    ...(onProgress ? [onProgress] : []),
  );
  if (options.ignoreScripts) await withUnverifiedPnpmEnv(deps.processEnvironment, install);
  else await install(deps.processEnvironment);
  signal.throwIfAborted();
  if (options.ignoreScripts) await assertPnpmInstallLinksContained(workspace.path);
  return workspace;
}

export async function prepareCindyMakeWorkspace(
  userData: string,
  runId: string,
  signal: AbortSignal,
  deps: TaskWorkspaceDeps,
  onPhase: (phase: TaskWorkspacePhase) => void = () => {},
): Promise<MakeTaskWorkspace> {
  const workspace = await createCindyMakeWorktree(userData, runId, signal, deps, onPhase);
  return installCindyMakeWorktree(userData, workspace, signal, deps, onPhase);
}

export { isCindyMakeWorktreePath };
