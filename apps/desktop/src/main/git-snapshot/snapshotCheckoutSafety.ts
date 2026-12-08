import { GitExecError, type GitExecOpts, type GitExecResult } from '../worktree/gitExec';
import { chunkPathspecArgs, withSnapshotTreeIndex } from './gitSnapshotService';
import { readConfiguredFilterDrivers } from './isolatedGitExec';

export type SnapshotCheckoutGitExec = (
  args: readonly string[],
  cwd?: string,
  opts?: GitExecOpts,
) => Promise<GitExecResult>;

export interface SnapshotCheckoutCommitTarget {
  commit: string;
  paths: readonly string[];
}

const GIT_LFS_POINTER_VERSIONS = [
  'version https://git-lfs.github.com/spec/v1',
  'version https://hawser.github.com/spec/v1',
  'version https://git-media.io/v/2',
];
const GIT_LFS_POINTER_MAX_BYTES = 1024;
const GIT_LFS_POINTER_FIELDS = /^(?:ext-[0-9]+-\S+ sha256:[0-9a-f]{64}\r?\n)*oid sha256:[0-9a-f]{64}\r?\nsize [0-9]+\r?\n?$/;

function checkoutFenceError(filePath: string, reason: string): Error {
  return new Error(
    `文件回退已中止:${filePath} 未通过安全围栏(${reason})，为避免对话与文件不一致，本次未修改任何文件，请先处理该路径后重试`,
  );
}

async function assertNoActiveFilterAttributes(
  repoRoot: string,
  paths: readonly string[],
  activeFilters: ReadonlySet<string>,
  gitExec: SnapshotCheckoutGitExec,
  extraEnv?: Record<string, string>,
): Promise<void> {
  if (paths.length === 0 || activeFilters.size === 0) return;
  for (const chunk of chunkPathspecArgs(paths)) {
    const { stdout } = await gitExec(
      ['check-attr', '--all', ...(extraEnv ? ['--cached'] : []), '-z', '--', ...chunk],
      repoRoot,
      extraEnv ? { extraEnv } : undefined,
    );
    const fields = stdout.split('\0');
    for (let i = 0; i + 2 < fields.length; i += 3) {
      const filePath = fields[i];
      const attr = fields[i + 1];
      const value = fields[i + 2];
      if (!filePath || attr !== 'filter') continue;
      if (!activeFilters.has(value)) continue;
      const reason = value === 'lfs'
        ? '配置了 Git LFS (filter=lfs) 过滤驱动，无法在隔离模式下还原'
        : `配置了 Git 过滤驱动(filter=${value})，无法在隔离模式下还原`;
      throw checkoutFenceError(filePath, reason);
    }
  }
}

async function assertNoLfsPointerBlobs(
  repoRoot: string,
  commit: string,
  paths: readonly string[],
  gitExec: SnapshotCheckoutGitExec,
): Promise<void> {
  if (paths.length === 0) return;
  for (const chunk of chunkPathspecArgs(paths.map((p) => `:(literal)${p}`))) {
    let candidates: string;
    try {
      ({ stdout: candidates } = await gitExec([
        'grep', '--no-textconv', '--no-recurse-submodules', '--color=never', '-a', '-F', '-l', '-z',
        ...GIT_LFS_POINTER_VERSIONS.flatMap((version) => ['-e', version]), commit, '--', ...chunk,
      ], repoRoot));
    } catch (err) {
      if (err instanceof GitExecError && err.exitCode === 1) continue;
      throw err;
    }
    for (const object of candidates.split('\0')) {
      if (!object) continue;
      const { stdout: size } = await gitExec(['cat-file', '-s', object], repoRoot);
      if (Number(size.trim()) > GIT_LFS_POINTER_MAX_BYTES) continue;
      const { stdout: content } = await gitExec(['cat-file', 'blob', object], repoRoot);
      const lineEnd = content.indexOf('\n');
      if (
        lineEnd >= 0
        && GIT_LFS_POINTER_VERSIONS.includes(content.slice(0, lineEnd).replace(/\r$/, ''))
        && GIT_LFS_POINTER_FIELDS.test(content.slice(lineEnd + 1))
      ) {
        const colon = object.indexOf(':');
        const filePath = colon >= 0 ? object.slice(colon + 1) : object;
        throw checkoutFenceError(filePath, '快照只包含 Git LFS 指针，缺少实际文件内容');
      }
    }
  }
}

export async function assertSafeMaterializedCheckout(
  repoRoot: string,
  targets: readonly SnapshotCheckoutCommitTarget[],
  gitExec: SnapshotCheckoutGitExec,
  configuredFilters?: ReadonlySet<string>,
): Promise<void> {
  const byCommit = new Map<string, Set<string>>();
  const allPaths = new Set<string>();
  for (const target of targets) {
    if (target.paths.length === 0) continue;
    let commitPaths = byCommit.get(target.commit);
    if (!commitPaths) {
      commitPaths = new Set<string>();
      byCommit.set(target.commit, commitPaths);
    }
    for (const filePath of target.paths) {
      commitPaths.add(filePath);
      allPaths.add(filePath);
    }
  }
  if (allPaths.size === 0) return;

  const activeFilters = configuredFilters ?? await readConfiguredFilterDrivers(repoRoot);
  if (activeFilters.size > 0) {
    const filterPaths = [...allPaths];
    await assertNoActiveFilterAttributes(repoRoot, filterPaths, activeFilters, gitExec);
    for (const commit of byCommit.keys()) {
      await withSnapshotTreeIndex(repoRoot, commit, (extraEnv) =>
        assertNoActiveFilterAttributes(repoRoot, filterPaths, activeFilters, gitExec, extraEnv));
    }
  }

  for (const [commit, commitPaths] of byCommit) {
    await assertNoLfsPointerBlobs(repoRoot, commit, [...commitPaths], gitExec);
  }
}
