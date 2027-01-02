import { isReviewSensitiveCredentialPath } from '@cindy/maker-core';

import { throwIpcError } from '../utils/ipcValidate.js';
import type { ReviewReposResult } from './types.js';

export const REVIEW_REPO_MAX_DEPTH = 2;

export const REVIEW_REPO_SKIPPED_DIR_NAMES = new Set([
  'node_modules',
  'dist',
  'build',
  'vendor',
  '.venv',
]);

const MAX_REPO_PATH_LENGTH = 1024;

export const INELIGIBLE_REVIEW_REPOS_RESULT: ReviewReposResult = {
  eligible: false,
  repos: [],
  defaultRepoPath: null,
  activeAutoRepo: null,
  truncated: false,
  truncatedReason: null,
};

export function isSafeReviewRepoPath(repoPath: string): boolean {
  if (
    !repoPath ||
    repoPath.length > MAX_REPO_PATH_LENGTH ||
    repoPath.includes('\0') ||
    repoPath.startsWith('/') ||
    repoPath.includes('\\') ||
    /^[a-zA-Z]:/.test(repoPath)
  ) {
    return false;
  }
  const segments = repoPath.split('/');
  if (segments.length === 0 || segments.length > REVIEW_REPO_MAX_DEPTH) return false;
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || segment.startsWith('.')) return false;
    const lower = segment.toLowerCase();
    if (REVIEW_REPO_SKIPPED_DIR_NAMES.has(lower)) return false;
    const windowsNormalized = segment.replace(/[. ]+$/g, '').toLowerCase();
    if (windowsNormalized === '.git' || /^git~\d+$/i.test(segment)) return false;
  }
  return !isReviewSensitiveCredentialPath(`/${repoPath}`);
}

export function parseOptionalRepoPath(obj: Record<string, unknown>): string | null {
  const value = obj.repoPath;
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !isSafeReviewRepoPath(value)) {
    throwIpcError('INVALID_PARAMS', 'repoPath is invalid');
  }
  return value;
}

export function hasSelectedRepoPath(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const value = (payload as Record<string, unknown>).repoPath;
  return value !== undefined && value !== null;
}

export function assertNoSelectedRepoPath(
  payload: unknown,
  code: 'INVALID_PARAMS' | 'PRECONDITION_FAILED' | 'UNSUPPORTED_CAPABILITY',
  message: string,
): void {
  if (hasSelectedRepoPath(payload)) {
    throwIpcError(code, message);
  }
}
