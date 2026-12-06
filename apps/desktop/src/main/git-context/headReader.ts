/**
 * git-context/headReader — 直读 .git/HEAD 解析当前分支的纯函数层。
 *
 * 为什么不走 gitExec(spawn git):分支名只需要读一个几十字节的文本文件,
 * fs 直读比起子进程快几个数量级,且会被 HEAD watcher 在每次切分支时调用,
 * 必须是零开销路径。git rev-parse 留给确实需要 git 语义的场景(worktree 模块)。
 *
 * 覆盖三种形态:
 *   1. 普通 checkout:`<repo>/.git` 是目录,HEAD 在 `.git/HEAD`
 *   2. linked worktree:`<repo>/.git` 是文件,内容 `gitdir: <path>`(绝对或相对),
 *      HEAD 在 `<path>/HEAD`(通常是主仓 `.git/worktrees/<name>/HEAD`)
 *   3. detached HEAD:HEAD 内容是裸 40 位 hex 而非 `ref: refs/heads/...`
 *
 * 所有函数不抛错——任何 IO / 解析失败都返回 null(非 git 目录是常态而非异常)。
 */

import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { readBoundedFileFollowLinks } from '../utils/readBoundedFile.js';
import { runBoundedWorkdirOperation } from '../workdir-probe-host/index.js';

/** 当前 HEAD 指向的解析结果。 */
export interface GitHeadInfo {
  /** branch = 在分支上;detached = 游离 HEAD。 */
  kind: 'branch' | 'detached';
  /** kind=branch 时的分支名(如 'feat/xxx');detached 时为 null。 */
  branch: string | null;
  /** kind=detached 时的短 sha(前 8 位);branch 时为 null。 */
  shortSha: string | null;
}

/** HEAD 文件定位结果——headPath 同时是 watcher 的监听目标。 */
export interface GitHeadLocation {
  /** HEAD 文件绝对路径。 */
  headPath: string;
  /** HEAD 所在目录(gitdir),watcher 订阅这个目录。 */
  gitDir: string;
}

/** 向上最多走多少层目录找 .git(防御环形/超深路径)。 */
const MAX_WALK_UP = 50;

/** HEAD、.git 指针与 commondir 都是几十字节的单行文件;超限按非 git 处理,不读入内存。 */
const GIT_METADATA_MAX_BYTES = 4096;

/**
 * 从 workdir 向上查找 .git,解析出 HEAD 文件的真实位置。
 * 非 git 目录 / 解析失败返回 null。
 */
export async function resolveHeadLocation(workdir: string): Promise<GitHeadLocation | null> {
  let dir = path.resolve(workdir);
  for (let i = 0; i < MAX_WALK_UP; i++) {
    const dotGit = path.join(dir, '.git');
    const stat = await fs.stat(dotGit).catch(() => null);
    if (stat) {
      if (stat.isDirectory()) {
        return { headPath: path.join(dotGit, 'HEAD'), gitDir: dotGit };
      }
      if (stat.isFile()) {
        // linked worktree:.git 文件内容形如 `gitdir: /abs/or/relative/path`
        const content = (await readBoundedFileFollowLinks(dotGit, GIT_METADATA_MAX_BYTES).catch(() => null))
          ?.toString('utf8');
        const m = content?.match(/^gitdir:\s*(.+)\s*$/m);
        if (!m) return null;
        const gitDir = path.resolve(dir, m[1].trim());
        return { headPath: path.join(gitDir, 'HEAD'), gitDir };
      }
      return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null; // 已到文件系统根
    dir = parent;
  }
  return null;
}

/**
 * 解析 HEAD 文件内容。两种合法形态:
 *   `ref: refs/heads/<branch>` → 在分支上
 *   `<40-hex sha>`             → detached HEAD
 * 其它内容(refs/tags 等异常态)返回 null。
 */
export function parseHeadContent(content: string): GitHeadInfo | null {
  const line = content.split('\n', 1)[0]?.trim() ?? '';
  const refMatch = line.match(/^ref:\s*refs\/heads\/(.+)$/);
  if (refMatch) {
    return { kind: 'branch', branch: refMatch[1], shortSha: null };
  }
  if (/^[0-9a-f]{40}$/i.test(line)) {
    return { kind: 'detached', branch: null, shortSha: line.slice(0, 8) };
  }
  return null;
}

/**
 * 纯文件系统快速预判:目录是否有可能位于 linked worktree 内。
 *
 * Git 的 linked worktree 顶层必然是一个 `.git` 文件(`gitdir: ...`),而非 `.git` 目录。
 * 非 git 目录(沿物理祖先未见 `.git`)或普通主仓(最近祖先 `.git` 是目录)绝不可能是
 * linked worktree,可直接返回 false,避免在焦点切换 / 会话切换 / 轮询路径上无谓 spawn
 * `git`(Windows 上 CreateProcessW 会同步阻塞主线程)。
 * 遇到 `.git` 文件、自定义 GIT_DIR/GIT_WORK_TREE、符号链接 `.git` 或异常权限错误时
 * 一律保守返回 true,交由权威 `detectCwd` 判定。
 */
export async function mayBeInsideLinkedWorktree(workdir: string): Promise<boolean> {
  if (
    process.env.GIT_DIR ||
    process.env.GIT_WORK_TREE ||
    process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM
  ) {
    return true;
  }
  try {
    // 将 realpath 与祖先 .git lstat 整段放入共享受控并发池(maxInFlight=2, 5s 硬超时,
    // 超时后保留槽位直到 I/O 落定),避免卡死网络盘堆积 libuv 线程。
    return await runBoundedWorkdirOperation(
      workdir,
      `linked-worktree-precheck:${path.resolve(workdir)}`,
      5_000,
      async () => {
        let dir: string;
        try {
          dir = await fs.realpath(workdir);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code === 'ENOENT' || code === 'ENOTDIR') {
            return false;
          }
          // EACCES/ELOOP 等非确定错误保守交由 detectCwd,不回退逻辑路径以免软链误判。
          return true;
        }
        for (let i = 0; i < MAX_WALK_UP; i++) {
          const dotGit = path.join(dir, '.git');
          try {
            const stat = await fs.lstat(dotGit);
            if (stat.isDirectory()) return false;
            return true;
          } catch (err) {
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            if (code !== 'ENOENT' && code !== 'ENOTDIR') return true;
          }
          const parent = path.dirname(dir);
          if (parent === dir) return false;
          dir = parent;
        }
        return true;
      },
    );
  } catch {
    // 超时、探测池不可用或其他非确定性错误均不能证明“不是 linked worktree”,
    // 保守返回 true 交由权威 detectCwd 判定(detectCwd 同样走受控 workdir-probe-host,
    // 不会在卡死网络盘上绕过边界去 spawn git)。
    return true;
  }
}

/**
 * A linked worktree's gitdir reaches the main repository through its commondir file; a plain
 * checkout is its own common dir. Only an absent commondir falls back to the gitdir itself; any
 * other read error, or a FIFO, device or oversized commondir, throws so authorization fails closed.
 */
export async function resolveGitCommonDir(gitDir: string): Promise<string> {
  let bytes: Buffer | null;
  try {
    bytes = await readBoundedFileFollowLinks(path.join(gitDir, 'commondir'), GIT_METADATA_MAX_BYTES);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return gitDir;
    throw err;
  }
  if (bytes === null) throw new Error('commondir is not a regular file within the size limit');
  const value = bytes.toString('utf8').split(/\r?\n/, 1)[0]?.trim();
  return value ? path.resolve(gitDir, value) : gitDir;
}

export interface ReadGitHeadOptions {
  /**
   * Host reads: refuse to deliver a HEAD whose Git directory lands outside the account's
   * authorized roots. The walk up ancestors and the gitdir pointer are both unverified paths.
   */
  authorizeGitDir?: (gitDir: string) => Promise<boolean>;
}

/**
 * 一步到位:workdir → 当前 HEAD 信息。非 git 目录返回 null。
 */
export async function readGitHead(
  workdir: string,
  options?: ReadGitHeadOptions,
): Promise<GitHeadInfo | null> {
  const content = await readGitHeadContent(workdir, options);
  return content === null ? null : parseHeadContent(content);
}

/** Use the authorized metadata read even when the caller asks Git to interpret HEAD. */
export async function hasReadableGitHead(workdir: string, authorizeGitDir: NonNullable<ReadGitHeadOptions['authorizeGitDir']>): Promise<boolean> {
  return (await readGitHeadContent(workdir, { authorizeGitDir })) !== null;
}

async function readGitHeadContent(workdir: string, options?: ReadGitHeadOptions): Promise<string | null> {
  const authorize = options?.authorizeGitDir;
  const loc = authorize
    ? await runBoundedWorkdirOperation(workdir, 'git-head-location:' + workdir, 5_000, () => resolveHeadLocation(workdir))
      .catch(() => null)
    : await resolveHeadLocation(workdir);
  if (!loc) return null;
  let content: string | null;
  if (authorize) {
    const gitDir = await runBoundedWorkdirOperation(loc.gitDir, 'git-head-realpath:' + loc.gitDir, 5_000, () => fs.realpath(loc.gitDir))
      .catch(() => null);
    if (!gitDir || !(await authorize(gitDir))) return null;
    content = await runBoundedWorkdirOperation(gitDir, 'git-head-read:' + gitDir, 5_000, async () => {
      const headPath = path.join(gitDir, 'HEAD');
      if (!(await fs.lstat(headPath)).isFile()) return null;
      const file = await fs.open(headPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > GIT_METADATA_MAX_BYTES) return null;
        const data = Buffer.alloc(GIT_METADATA_MAX_BYTES + 1);
        const { bytesRead } = await file.read(data, 0, data.length, 0);
        return bytesRead <= GIT_METADATA_MAX_BYTES ? data.toString('utf8', 0, bytesRead) : null;
      } finally {
        await file.close();
      }
    }).catch(() => null);
  } else {
    content = await fs.readFile(loc.headPath, 'utf8').catch(() => null);
  }
  return content;
}
