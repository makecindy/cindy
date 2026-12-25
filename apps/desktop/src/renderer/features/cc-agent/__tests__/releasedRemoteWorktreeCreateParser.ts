type ReleasedWorktreeErrorKind =
  | 'permission-denied'
  | 'git-crypt-locked'
  | 'dubious-ownership'
  | 'lfs-error'
  | 'not-a-git-repo'
  | 'git-not-installed'
  | 'unknown';

interface ReleasedRemoteWorktreeCreateRequest {
  sessionId: string;
  baseRepo: string;
  sourceBranch: string;
  recoveryKey: string;
}

type ReleasedRemoteWorktreeCreateResult =
  | {
    ok: true;
    meta: {
      sessionId: string;
      name: string;
      path: string;
      baseRepo: string;
      branch: string;
      sourceBranch: string;
      createdAt: string;
      recoveryKey: string;
    };
  }
  | { ok: false; error: { kind: ReleasedWorktreeErrorKind; message: string; hint?: string; rawStderr?: string } };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const WORKTREE_ERROR_KINDS = new Set([
  'permission-denied',
  'git-crypt-locked',
  'dubious-ownership',
  'lfs-error',
  'not-a-git-repo',
  'git-not-installed',
  'unknown',
]);

export function parseReleasedRemoteWorktreeCreateResult(
  value: unknown,
  request: ReleasedRemoteWorktreeCreateRequest,
): ReleasedRemoteWorktreeCreateResult | null {
  if (!isRecord(value)) return null;
  if (value.ok === false) {
    if (value.meta !== undefined || !isRecord(value.error)) return null;
    const error = value.error;
    if (
      typeof error.kind !== 'string'
      || !WORKTREE_ERROR_KINDS.has(error.kind)
      || typeof error.message !== 'string'
      || !error.message.trim()
      || (error.hint !== undefined && typeof error.hint !== 'string')
      || (error.rawStderr !== undefined && typeof error.rawStderr !== 'string')
    ) return null;
    return {
      ok: false,
      error: {
        kind: error.kind as ReleasedWorktreeErrorKind,
        message: error.message,
        ...(typeof error.hint === 'string' ? { hint: error.hint } : {}),
        ...(typeof error.rawStderr === 'string'
          ? { rawStderr: error.rawStderr }
          : {}),
      },
    };
  }
  if (value.ok !== true || value.error !== undefined || !isRecord(value.meta)) return null;
  const meta = value.meta;
  for (const field of [
    'sessionId',
    'name',
    'path',
    'baseRepo',
    'branch',
    'sourceBranch',
    'createdAt',
  ]) {
    if (typeof meta[field] !== 'string' || !(meta[field] as string).trim()) return null;
  }
  if ((meta.sessionId as string) !== request.sessionId) return null;
  if ((meta.baseRepo as string).trim() !== request.baseRepo.trim()) return null;
  if ((meta.sourceBranch as string).trim() !== request.sourceBranch.trim()) return null;
  if (typeof meta.recoveryKey !== 'string' || meta.recoveryKey !== request.recoveryKey) return null;
  return {
    ok: true,
    meta: {
      sessionId: meta.sessionId as string,
      name: meta.name as string,
      path: meta.path as string,
      baseRepo: meta.baseRepo as string,
      branch: meta.branch as string,
      sourceBranch: meta.sourceBranch as string,
      createdAt: meta.createdAt as string,
      recoveryKey: meta.recoveryKey,
    },
  };
}
