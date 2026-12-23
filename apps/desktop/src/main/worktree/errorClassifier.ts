import path from 'node:path';
import { ReservationConflictError, WORKTREE_RESERVATION_CONFLICT_MESSAGE } from '@cindy/maker-shared/worktree-paths';
import { MANAGED_WORKTREE_DIR_NAME } from '../../shared/managedWorktreePaths';
import type { WorktreeError, WorktreeErrorKind } from './types';

export interface ClassifyInput {
  gitArgs?: readonly string[];
  stderr?: string;
  exitCode?: number | null;
  cause?: unknown;
}

interface NodeErrno {
  code?: string;
  syscall?: string;
  path?: string;
  errno?: number;
}

function getErrno(cause: unknown): NodeErrno | null {
  if (typeof cause !== 'object' || cause === null) return null;
  const c = cause as NodeErrno;
  if (typeof c.code !== 'string') return null;
  return c;
}

function summarize(stderr: string, max = 200): string {
  return stderr.trim().slice(0, max);
}

export function classifyError(input: ClassifyInput): WorktreeError {
  if (input.cause instanceof ReservationConflictError) {
    return { kind: 'unknown', message: WORKTREE_RESERVATION_CONFLICT_MESSAGE };
  }
  const stderr = input.stderr ?? '';
  const errno = getErrno(input.cause);

  const hookAt = input.gitArgs?.indexOf('hook') ?? -1;
  if (hookAt >= 0 && input.gitArgs?.slice(hookAt, hookAt + 4).join(' ') === 'hook run --ignore-missing post-checkout'
    && typeof input.exitCode === 'number' && input.exitCode > 0) {
    return {
      kind: 'unknown',
      message: `Git post-checkout 钩子执行失败（退出码 ${input.exitCode}）`,
      hint: '请检查执行电脑上的仓库钩子后重试',
    };
  }

  if (typeof errno?.path === 'string' && (
    (errno.code === 'EEXIST' && errno.syscall === 'mkdir' && path.basename(errno.path) === MANAGED_WORKTREE_DIR_NAME)
    || (errno.code === 'ENOTDIR' && errno.syscall === 'realpath' && path.basename(path.dirname(errno.path)) === MANAGED_WORKTREE_DIR_NAME)
  )) {
    return { kind: 'unknown', message: `项目中的 ${MANAGED_WORKTREE_DIR_NAME} 已被占用，无法创建工作树目录` };
  }

  if (errno?.code === 'ENOENT' && (errno.syscall === 'spawn git' || stderr === '')) {
    return {
      kind: 'git-not-installed',
      message: '未检测到 git 命令',
      hint: '请先安装 git(https://git-scm.com/downloads)后重试',
    };
  }

  if (/not a git repository/i.test(stderr)) {
    return {
      kind: 'not-a-git-repo',
      message: '当前目录不是 git 仓库',
      hint: '请切换到 git 仓库根目录后重试',
    };
  }

  if (/dubious ownership|safe\.directory/i.test(stderr)) {
    return {
      kind: 'dubious-ownership',
      message: 'git 拒绝信任此目录',
      hint: '已自动加入 safe.directory, 请重试; 若仍失败请检查目录所有者',
    };
  }

  if (/git-crypt|encrypted/i.test(stderr) && /unable to|locked|cannot/i.test(stderr)) {
    return {
      kind: 'git-crypt-locked',
      message: '文件被 git-crypt 加密, 当前 worktree 无法访问',
      hint: '请先 git-crypt unlock 后重试',
    };
  }

  if (/git-lfs|smudge error|lfs:/i.test(stderr)) {
    return {
      kind: 'lfs-error',
      message: 'LFS 操作失败',
      hint: '请检查 git-lfs 安装与认证(git lfs install / git lfs pull)',
    };
  }

  if (
    errno?.code === 'EACCES' ||
    errno?.code === 'EPERM' ||
    errno?.code === 'EBUSY' ||
    /permission denied|operation not permitted|is being used by another process|access is denied/i.test(stderr)
  ) {
    return {
      kind: 'permission-denied',
      message: '文件或目录权限不足或被占用',
      hint: '请关闭可能占用文件的程序(编辑器/终端/杀毒软件)后重试',
    };
  }

  if (
    /^error: unable to read sha1 file of .+ \((?:[0-9a-f]{40}|[0-9a-f]{64})\)$/im.test(stderr) ||
    /^fatal: could not fetch (?:[0-9a-f]{40}|[0-9a-f]{64}) from promisor remote$/im.test(stderr)
  ) {
    return {
      kind: 'unknown',
      message: 'Git 无法读取检出所需的对象，请先补全本地仓库再重试',
      hint: '如果使用了部分克隆，请确认目标分支的文件内容已下载到本地',
    };
  }

  return {
    kind: 'unknown',
    message: '操作失败',
    rawStderr: summarize(stderr) || (input.cause instanceof Error ? input.cause.message : ''),
  };
}

export const ALL_ERROR_KINDS: readonly WorktreeErrorKind[] = [
  'git-not-installed',
  'not-a-git-repo',
  'dubious-ownership',
  'git-crypt-locked',
  'lfs-error',
  'permission-denied',
  'unknown',
];
