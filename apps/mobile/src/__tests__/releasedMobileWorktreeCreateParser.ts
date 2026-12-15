interface ReleasedMobileWorktreeMeta {
  sessionId: string;
  name: string;
  path: string;
  baseRepo: string;
  branch: string;
  sourceBranch: string;
  createdAt: string;
  recoveryKey?: string;
}

type ReleasedMobileWorktreeCreateResult =
  | { ok: true; meta: ReleasedMobileWorktreeMeta }
  | {
      ok: false;
      error: {
        kind: string;
        message: string;
        hint?: string;
        rawStderr?: string;
      };
    };

interface ReleasedMobileWorktreeCreateRequest {
  sessionId: string;
  baseRepo: string;
  sourceBranch: string;
  recoveryKey: string;
}

export function parseReleasedMobileWorktreeCreateResult(
  value: unknown,
  request: ReleasedMobileWorktreeCreateRequest,
): ReleasedMobileWorktreeCreateResult | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as {
    ok?: unknown;
    meta?: Record<string, unknown>;
    error?: Record<string, unknown>;
  };
  if (candidate.ok === false) {
    if (candidate.meta !== undefined) return null;
    const error = candidate.error;
    if (
      !error
      || typeof error.kind !== 'string'
      || !error.kind.trim()
      || typeof error.message !== 'string'
      || !error.message.trim()
    ) return null;
    if (error.hint !== undefined && typeof error.hint !== 'string') return null;
    if (error.rawStderr !== undefined && typeof error.rawStderr !== 'string') return null;
    return value as ReleasedMobileWorktreeCreateResult;
  }
  if (candidate.ok !== true || !candidate.meta || candidate.error !== undefined) return null;
  const meta = candidate.meta;
  for (const field of ['sessionId', 'name', 'path', 'baseRepo', 'branch', 'sourceBranch', 'createdAt']) {
    if (typeof meta[field] !== 'string' || !(meta[field] as string).trim()) return null;
  }
  if ((meta.sessionId as string) !== request.sessionId) return null;
  if ((meta.baseRepo as string).trim() !== request.baseRepo.trim()) return null;
  if ((meta.sourceBranch as string).trim() !== request.sourceBranch.trim()) return null;
  if (typeof meta.recoveryKey !== 'string' || meta.recoveryKey !== request.recoveryKey) return null;
  return value as ReleasedMobileWorktreeCreateResult;
}
