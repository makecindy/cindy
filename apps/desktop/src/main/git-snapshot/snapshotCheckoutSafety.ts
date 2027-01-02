import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

function isSameOrDescendant(parent: string, child: string): boolean {
  const fold = (value: string) => process.platform === 'linux' ? value : value.toLowerCase();
  const relative = path.relative(fold(parent), fold(child));
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function gitHome(): string {
  return process.env.HOME || os.homedir();
}

function xdgGitFile(name: 'attributes' | 'config'): string {
  const base = process.env.XDG_CONFIG_HOME || `${gitHome()}${path.sep}.config`;
  return `${base}${path.sep}git${path.sep}${name}`;
}

function globalGitConfigPaths(): string[] {
  const override = process.env.GIT_CONFIG_GLOBAL;
  if (override !== undefined) return override ? [override] : [];
  return [xdgGitFile('config'), `${gitHome()}${path.sep}.gitconfig`];
}

function splitGitInputPath(filePath: string): { root: string; parts: string[] } {
  const root = path.parse(filePath).root;
  const separators = process.platform === 'win32' ? /[\\/]/ : /\//;
  return { root, parts: filePath.slice(root.length).split(separators).filter(Boolean) };
}

function isDirectoryExitedByParentRef(parts: readonly string[], index: number): boolean {
  let depth = 0;
  for (let i = index + 1; i < parts.length; i += 1) {
    const segment = parts[i];
    if (segment === '.') continue;
    if (segment === '..') {
      depth -= 1;
      if (depth < 0) return true;
    } else {
      depth += 1;
    }
  }
  return false;
}

async function findAffectedGitInputPath(
  inputPath: string,
  repoRoot: string,
  paths: readonly string[],
  mayRelocatePaths = false,
): Promise<string | undefined> {
  const affected = paths.map((filePath) => ({ filePath, absolute: path.resolve(repoRoot, filePath) }));
  const { root, parts } = splitGitInputPath(inputPath);
  const changed = await walkGitInputPath(root || repoRoot, parts, affected, repoRoot, mayRelocatePaths);
  if (changed || process.platform !== 'win32' || !parts.includes('..')) return changed;
  const normalized = splitGitInputPath(path.resolve(repoRoot, inputPath));
  return walkGitInputPath(normalized.root, normalized.parts, affected, repoRoot, mayRelocatePaths);
}

async function walkGitInputPath(
  current: string,
  parts: string[],
  affected: readonly { filePath: string; absolute: string }[],
  repoRoot: string,
  mayRelocatePaths: boolean,
): Promise<string | undefined> {
  let links = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const segment = parts[i];
    if (segment === '.') continue;
    if (segment === '..') {
      current = path.dirname(current);
      continue;
    }
    if (current === '/proc' && (segment === 'self' || segment === 'thread-self')) {
      throw new Error('无法跨进程确认 Git 配置或属性文件的真实路径，已在写入前中止');
    }
    const next = path.join(current, segment);
    const changed = affected.find(({ absolute }) => isSameOrDescendant(absolute, next));
    if (changed) return changed.filePath;
    if (
      isSameOrDescendant(repoRoot, next)
      && !isSameOrDescendant(next, repoRoot)
      && isDirectoryExitedByParentRef(parts, i)
    ) {
      const traversed = affected.find(({ absolute }) => isSameOrDescendant(next, absolute));
      if (traversed) return traversed.filePath;
    }
    if (
      mayRelocatePaths && isSameOrDescendant(repoRoot, next)
      && !isSameOrDescendant(next, repoRoot)
      && !isSameOrDescendant(path.join(repoRoot, '.git'), next)
    ) {
      throw new Error('Codex 文件 rewind 无法确认目录重命名后的 Git 主配置文件路径，已在写入前中止');
    }
    const stat = await fs.lstat(next).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
      throw error;
    });
    if (stat?.isSymbolicLink()) {
      if (++links > 40) throw new Error('无法确认 Git 配置或属性文件的真实路径');
      const target = splitGitInputPath(await fs.readlink(next));
      if (target.root) current = target.root;
      parts = [...target.parts, ...parts.slice(i + 1)];
      i = -1;
    } else {
      current = next;
    }
  }
  return affected.find(({ absolute }) => isSameOrDescendant(current, absolute))?.filePath;
}

function isMissingGitConfig(error: unknown): boolean {
  return error instanceof GitExecError && error.exitCode === 1 && !error.stderr && !error.stdout;
}

async function systemGitConfigPaths(
  repoRoot: string,
  gitExec: SnapshotCheckoutGitExec,
): Promise<string[]> {
  let stdout: string;
  try {
    ({ stdout } = await gitExec(['var', 'GIT_CONFIG_SYSTEM'], repoRoot));
  } catch (error) {
    if (isMissingGitConfig(error)) return [];
    if (!(error instanceof GitExecError) || error.exitCode !== 129) throw error;
    const override = process.env.GIT_CONFIG_SYSTEM;
    if (!override || /^(?:true|yes|on|1)$/i.test(process.env.GIT_CONFIG_NOSYSTEM ?? '')) return [];
    const normalized = path.normalize(override);
    return normalized === override ? [override] : [override, normalized];
  }
  const configPath = stdout.replace(/\r?\n$/, '');
  if (!configPath && process.env.GIT_CONFIG_SYSTEM === '') return [];
  if (!configPath || /[\0\r\n\uFFFD]/.test(configPath)) throw new Error('无法确认 Git 主配置文件路径');
  return [configPath];
}

async function assertStablePrimaryGitConfig(
  repoRoot: string,
  paths: readonly string[],
  gitExec: SnapshotCheckoutGitExec,
  mayRelocatePaths: boolean,
): Promise<void> {
  const realRoot = await fs.realpath(repoRoot);
  const gitDir = async (option: '--git-common-dir' | '--git-dir'): Promise<string> => {
    const { stdout } = await gitExec(['rev-parse', option], repoRoot);
    const output = stdout.endsWith('\n') ? stdout.slice(0, -1).replace(/\r$/, '') : stdout;
    if (!output || /[\0\uFFFD]/.test(output)) {
      throw new Error('无法确认 Git 主配置文件路径');
    }
    return output;
  };
  for (const configFile of [
    `${await gitDir('--git-common-dir')}${path.sep}config`,
    `${await gitDir('--git-dir')}${path.sep}config.worktree`,
    ...globalGitConfigPaths(),
    ...await systemGitConfigPaths(repoRoot, gitExec),
  ]) {
    const changed = await findAffectedGitInputPath(configFile, realRoot, paths, mayRelocatePaths);
    if (changed) throw checkoutFenceError(changed, '本次操作会改变 Git 主配置文件');
  }
}

async function assertStableConfigIncludes(
  repoRoot: string,
  paths: readonly string[],
  gitExec: SnapshotCheckoutGitExec,
  mayRelocatePaths: boolean,
): Promise<void> {
  let stdout: string;
  try {
    ({ stdout } = await gitExec([
      'config', '--includes', '--null', '--show-origin', '--type=path', '--get-regexp', '^include(if\\..*)?\\.path$',
    ], repoRoot, { unsetEnv: ['GIT_CONFIG'] }));
  } catch (error) {
    if (isMissingGitConfig(error)) return;
    throw error;
  }
  if (!stdout) return;
  if (mayRelocatePaths) {
    throw new Error('Codex 文件 rewind 无法确认目录重命名后的 Git 配置包含路径，已在写入前中止');
  }
  const fields = stdout.split('\0');
  if (fields.pop() !== '' || fields.length % 2 !== 0) throw new Error('无法确认 Git 配置包含路径');
  const realRoot = await fs.realpath(repoRoot);
  for (let i = 0; i < fields.length; i += 2) {
    const [origin, entry] = [fields[i], fields[i + 1]];
    const match = /^include(?:if\.[^\r\n]*)?\.path\n([^\r\n�]+)$/.exec(entry);
    if (!match) throw new Error('无法确认 Git 配置包含路径');
    const include = match[1];
    if (!path.isAbsolute(include) && !origin.startsWith('file:')) throw new Error('无法确认 Git 配置包含来源');
    const includePath = path.isAbsolute(include) ? include : `${path.dirname(origin.slice(5))}${path.sep}${include}`;
    const changed = await findAffectedGitInputPath(includePath, realRoot, paths);
    if (changed) throw checkoutFenceError(changed, '本次操作会改变 Git 配置包含文件');
  }
}

async function assertStableSparseCheckout(
  repoRoot: string,
  paths: readonly string[],
  gitExec: SnapshotCheckoutGitExec,
  mayRelocatePaths: boolean,
): Promise<void> {
  const { stdout } = await gitExec(['rev-parse', '--git-path', 'info/sparse-checkout'], repoRoot);
  const sparseCheckoutPath = stdout.endsWith('\n')
    ? stdout.slice(0, -1).replace(/\r$/, '')
    : stdout;
  if (!sparseCheckoutPath || /[\0\uFFFD]/.test(sparseCheckoutPath)) {
    throw new Error('无法确认 Git sparse-checkout 规则文件路径');
  }
  const realRoot = await fs.realpath(repoRoot);
  const changed = await findAffectedGitInputPath(sparseCheckoutPath, realRoot, paths, mayRelocatePaths);
  if (changed) throw checkoutFenceError(changed, '本次操作会改变 Git sparse-checkout 规则文件');
}

async function assertStableFilterAttributes(
  repoRoot: string,
  paths: readonly string[],
  gitExec: SnapshotCheckoutGitExec,
): Promise<void> {
  const reject = (filePath: string) => checkoutFenceError(filePath, '本次操作会改变活动 Git 过滤器的属性规则，无法确认恢复与补偿安全');
  const worktreeAttributes = paths.find((filePath) => path.posix.basename(filePath).toLowerCase() === '.gitattributes');
  if (worktreeAttributes) throw reject(worktreeAttributes);

  const { stdout: infoAttributesOutput } = await gitExec(['rev-parse', '--git-path', 'info/attributes'], repoRoot);
  const infoAttributesPath = infoAttributesOutput.endsWith('\n')
    ? infoAttributesOutput.slice(0, -1).replace(/\r$/, '')
    : infoAttributesOutput;
  if (!infoAttributesPath || /[\0\uFFFD]/.test(infoAttributesPath)) {
    throw new Error('无法确认 Git info/attributes 属性文件路径');
  }

  let stdout: string | undefined;
  try {
    ({ stdout } = await gitExec([
      'config', '--includes', '--null', '--type=path', '--get', 'core.attributesFile',
    ], repoRoot, { unsetEnv: ['GIT_CONFIG'] }));
  } catch (error) {
    if (!isMissingGitConfig(error)) throw error;
  }

  const realRoot = await fs.realpath(repoRoot);
  const attributesFiles = [infoAttributesPath];
  try {
    const { stdout: systemOutput } = await gitExec(['var', 'GIT_ATTR_SYSTEM'], repoRoot);
    const systemPath = systemOutput.replace(/\r?\n$/, '');
    if (!systemPath || /[\0\r\n\uFFFD]/.test(systemPath)) throw new Error('无法确认 Git 系统属性文件路径');
    attributesFiles.push(systemPath);
  } catch (error) {
    if (error instanceof GitExecError && error.exitCode === 129) {
      if (!/^(?:true|yes|on|1)$/i.test(process.env.GIT_ATTR_NOSYSTEM ?? '')) {
        throw new Error('当前 Git 版本无法确认系统属性文件路径，已在写入前中止', { cause: error });
      }
    } else if (!isMissingGitConfig(error)) {
      throw error;
    }
  }
  if (stdout === undefined) {
    attributesFiles.push(xdgGitFile('attributes'));
  } else {
    const attributesPath = stdout.slice(0, -1);
    if (!stdout.endsWith('\0') || /[\0\uFFFD]/.test(attributesPath)) {
      throw new Error('无法确认 core.attributesFile 配置的 Git 属性文件');
    }
    if (attributesPath) attributesFiles.push(attributesPath);
  }

  for (const attributesFile of attributesFiles) {
    const changed = await findAffectedGitInputPath(attributesFile, realRoot, paths);
    if (changed) throw reject(changed);
  }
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
  mayRelocatePaths = false,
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

  await assertStablePrimaryGitConfig(repoRoot, [...allPaths], gitExec, mayRelocatePaths);
  await assertStableConfigIncludes(repoRoot, [...allPaths], gitExec, mayRelocatePaths);
  await assertStableSparseCheckout(repoRoot, [...allPaths], gitExec, mayRelocatePaths);
  const activeFilters = configuredFilters ?? await readConfiguredFilterDrivers(repoRoot);
  if (activeFilters.size > 0) {
    const filterPaths = [...allPaths];
    await assertNoActiveFilterAttributes(repoRoot, filterPaths, activeFilters, gitExec);
    for (const commit of byCommit.keys()) {
      await withSnapshotTreeIndex(repoRoot, commit, (extraEnv) =>
        assertNoActiveFilterAttributes(repoRoot, filterPaths, activeFilters, gitExec, extraEnv));
    }
    await assertStableFilterAttributes(repoRoot, filterPaths, gitExec);
  }

  for (const [commit, commitPaths] of byCommit) {
    await assertNoLfsPointerBlobs(repoRoot, commit, [...commitPaths], gitExec);
  }
}
