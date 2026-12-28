import path from 'node:path';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { ReservationConflictError, WORKTREE_RESERVATION_CONFLICT_MESSAGE } from '@cindy/maker-shared/worktree-paths';
import { MANAGED_WORKTREE_DIR_NAME } from '../../shared/managedWorktreePaths';
import type { WorktreeError, WorktreeErrorKind } from './types';

export const UNTRUSTED_REPOSITORY_HINT =
  '这个 git 仓库属于其他系统账号，还没有被信任。请在仓库所在的电脑上打开 Cindy，重新选择这个文件夹并确认信任，然后重试';

export interface ClassifyInput {
  gitArgs?: readonly string[];
  stderr?: string;
  exitCode?: number | null;
  cause?: unknown;
  timedOut?: boolean;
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

const NON_FILE_URL_RE = /\b(?:git\+https?|git\+ssh|https?|ssh|ftps?|sftp|git):\/\/(?:[^\s'"`<>|)\]]|\[REDACTED\])+/gi;
const QUOTED_LOCAL_PATH_RE = /(['"`])(?:file:\/\/|[A-Za-z]:[\\/]|\\\\[^\s'"`<>|\\]+\\|~[\\/]|\/(?=[^\s'"`<>|/]))[^\r\n]*?\1/g;
const UNQUOTED_LOCAL_PATH_RE = /(?<=^|[\s'"`(<[=:])(?:file:\/\/|[A-Za-z]:[\\/]|\\\\[^\s'"`<>|\\]+\\|~[\\/]|\/(?=[^\s'"`<>|/]))(?:(?!:\s|:$)[^\r\n'"`<>|);\]}])*/g;

function redactLocalPathLine(line: string): string {
  const urls: string[] = [];
  const masked = line.replace(/\0/g, '').replace(NON_FILE_URL_RE, (match) => {
    urls.push(match);
    return `\u0000URL${urls.length - 1}\u0000`;
  });
  return masked
    .replace(QUOTED_LOCAL_PATH_RE, '$1<path>$1')
    .replace(UNQUOTED_LOCAL_PATH_RE, '<path>')
    .replace(/\u0000URL(\d+)\u0000/g, (_, index: string) => urls[Number(index)] ?? '<path>');
}

function redactLocalPathText(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => redactLocalPathLine(line.trim()))
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const GIT_EXTRA_TOKEN_RE =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{12,})\b/g;
const GIT_QUERY_SECRET_RE =
  /([?&](?:api[-_]?key|access[-_]?token|refresh[-_]?token|private[-_]?token|auth[-_]?token|token|auth|sig|signature|secret|password|passwd|pass|key)=)[^&#\s'"`<>)]+/gi;
const GIT_BASIC_AUTH_RE = /\b(Basic)\s+[A-Za-z0-9+/=]{8,}/gi;
const GIT_EXTRAHEADER_RE = /(http(?:\.[^=\s]+)?\.extraheader\s*=\s*)[^\r\n]+/gi;

export function sanitizeWorktreeErrorSummary(raw: string, max = 200): string {
  const withoutSecrets = redactSensitiveText(raw)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s?#]+@/gi, '$1[REDACTED]@')
    .replace(GIT_QUERY_SECRET_RE, '$1[REDACTED]')
    .replace(GIT_EXTRA_TOKEN_RE, '[REDACTED]')
    .replace(GIT_BASIC_AUTH_RE, '$1 [REDACTED]')
    .replace(GIT_EXTRAHEADER_RE, '$1[REDACTED]');
  return redactLocalPathText(withoutSecrets).replace(/\s+/gu, ' ').trim().slice(0, max);
}

export function formatWorktreeError(error: WorktreeError): string {
  const message = sanitizeWorktreeErrorSummary(error.message ?? '') || '操作失败';
  const detail = error.rawStderr ? sanitizeWorktreeErrorSummary(error.rawStderr) : '';
  const hint = error.hint ? sanitizeWorktreeErrorSummary(error.hint) : '';
  const headline = detail && detail !== message ? `${message}（${detail}）` : message;
  return hint && hint !== detail ? `${headline}；${hint}` : headline;
}

function summarize(stderr: string, max = 200): string {
  return sanitizeWorktreeErrorSummary(stderr, max);
}

function fallbackSummary(input: ClassifyInput, stderr: string): string {
  return summarize(stderr) || (input.cause instanceof Error ? summarize(input.cause.message) : '');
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
      hint: UNTRUSTED_REPOSITORY_HINT,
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
    input.timedOut === true ||
    errno?.code === 'ETIMEDOUT' ||
    (input.cause instanceof Error && 'timedOut' in input.cause && (input.cause as { timedOut?: unknown }).timedOut === true) ||
    /\btimed out after \d+ms\b|\bGit operation deadline exceeded\b|\bno Git progress for \d+ms\b/i.test(stderr)
  ) {
    const summary = fallbackSummary(input, stderr);
    return {
      kind: 'unknown',
      message: 'Git 操作超时',
      hint: '请检查仓库大小、网络或磁盘状态后重试',
      ...(summary ? { rawStderr: summary } : {}),
    };
  }

  const unreadableCheckoutFile =
    /^error: unable to read sha1 file of .+ \((?:[0-9a-f]{40}|[0-9a-f]{64})\)$/im.test(stderr);
  if (
    !unreadableCheckoutFile &&
    /(?:unable to read sha1 file|unable to read tree|fatal:\s*bad object|missing blob|object\s+[0-9a-f]+\s+is\s+(?:missing|corrupt)|did not return object|failed to read object)/i.test(stderr)
  ) {
    return {
      kind: 'unknown',
      message: 'Git 对象读取失败或缺失',
      hint: '请检查仓库完整性或部分克隆远端连接后重试',
      rawStderr: summarize(stderr),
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
    unreadableCheckoutFile ||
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
    rawStderr: fallbackSummary(input, stderr),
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
