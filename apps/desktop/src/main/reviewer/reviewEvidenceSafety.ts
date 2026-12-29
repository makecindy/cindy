import path from 'node:path';

import {
  isReviewSensitiveCredentialPath,
  isReviewSensitiveCredentialPathWithinRoot,
} from '@cindy/maker-core';

import type {
  FileDiff,
  ReviewCappedDiffData,
  ReviewDiffBucket,
  ReviewDiffSummaryEntry,
} from '../../shared/gitReviewWire.js';
import type { TurnChangeFileSummary, TurnChangeSetDetail } from '../../shared/turnChangeSet.js';

interface SanitizedEvidence<T> {
  value: T;
  omittedSensitiveFiles: number;
}

function hasSensitivePath(item: { path: string; oldPath: string | null }): boolean {
  return (
    isReviewSensitiveCredentialPath(item.path) ||
    (typeof item.oldPath === 'string' && isReviewSensitiveCredentialPath(item.oldPath))
  );
}

function evidenceKey(item: { path: string; oldPath: string | null }, source?: string): string {
  return `${source ?? ''}\0${item.path}\0${item.oldPath ?? ''}`;
}

function filterSensitive<T extends { path: string; oldPath: string | null }>(
  items: readonly T[],
  omitted: Set<string>,
  sourceOf?: (item: T) => string,
): T[] {
  return items.filter((item) => {
    if (!hasSensitivePath(item)) return true;
    omitted.add(evidenceKey(item, sourceOf?.(item)));
    return false;
  });
}

function sanitizeCappedDiff(
  capped: ReviewCappedDiffData | null,
  omitted: Set<string>,
): ReviewCappedDiffData | null {
  if (!capped) return null;
  return {
    ...capped,
    files: filterSensitive<ReviewDiffSummaryEntry>(capped.files, omitted, (file) => file.source),
  };
}

export function sanitizeReviewDiffBucket(
  bucket: ReviewDiffBucket,
): SanitizedEvidence<ReviewDiffBucket> {
  const omitted = new Set<string>();
  const value: ReviewDiffBucket = {
    staged: filterSensitive<FileDiff>(bucket.staged, omitted, (diff) => diff.source),
    unstaged: filterSensitive<FileDiff>(bucket.unstaged, omitted, (diff) => diff.source),
    ...(bucket.capped
      ? {
          capped: {
            staged: sanitizeCappedDiff(bucket.capped.staged, omitted),
            unstaged: sanitizeCappedDiff(bucket.capped.unstaged, omitted),
          },
        }
      : {}),
  };
  return { value, omittedSensitiveFiles: omitted.size };
}

export function sanitizeReviewChangeSet(
  changeSet: TurnChangeSetDetail | null,
): SanitizedEvidence<TurnChangeSetDetail | null> {
  if (!changeSet) return { value: null, omittedSensitiveFiles: 0 };
  const omitted = new Set<string>();
  const diffs = filterSensitive<FileDiff>(changeSet.diffs, omitted);
  const files = filterSensitive<TurnChangeFileSummary>(changeSet.files, omitted);
  const omittedSensitiveFiles = omitted.size;
  const value: TurnChangeSetDetail = {
    ...changeSet,
    diffs,
    files,
    incompleteReasons:
      omittedSensitiveFiles > 0 && !changeSet.incompleteReasons.includes('sensitive-file')
        ? [...changeSet.incompleteReasons, 'sensitive-file']
        : changeSet.incompleteReasons,
  };
  if (omittedSensitiveFiles > 0) {
    const redacted = new Set<string>();
    for (const entry of [...changeSet.files, ...changeSet.diffs]) {
      if (hasSensitivePath(entry)) redacted.add(changeEntryIdentity(entry));
    }
    redactedChangeEntries.set(value, redacted);
  }
  return { value, omittedSensitiveFiles };
}

export function sanitizeReviewStatusFiles<T extends { path: string; oldPath: string | null }>(
  files: readonly T[],
): T[] {
  return files.filter((file) => !hasSensitivePath(file));
}

function isSafeRelativeChangePath(rawPath: string): boolean {
  return (
    !!rawPath &&
    !rawPath.includes('\0') &&
    !path.posix.isAbsolute(rawPath) &&
    !path.win32.isAbsolute(rawPath) &&
    !rawPath.split(/[\\/]/).includes('..')
  );
}

const UNENUMERABLE_CHANGE_REASONS: ReadonlySet<string> = new Set([
  'opaque-tool',
  'outside-workspace',
  'remote-session',
  'file-too-large',
  'binary-file',
  'read-failed',
  'diff-too-large',
  'provider-diff-conflict',
  'concurrent-workspace',
]);

export interface ReviewChangeSetContentPaths {
  paths: string[];
  truncated: boolean;
}

function changeEntryIdentity(entry: { path: string; oldPath: string | null }): string {
  return `${entry.path}\0${entry.oldPath ?? ''}`;
}

const redactedChangeEntries = new WeakMap<TurnChangeSetDetail, Set<string>>();

function redactedChangeEntryCount(changeSet: TurnChangeSetDetail): number {
  return redactedChangeEntries.get(changeSet)?.size ?? 0;
}

export function reviewChangeSetContentPaths(
  changeSet: TurnChangeSetDetail | null,
  workingDir: string,
): ReviewChangeSetContentPaths {
  if (!changeSet) return { paths: [], truncated: false };
  const root = path.resolve(changeSet.cwd || workingDir);
  const paths = new Set<string>();
  const seen = new Set<string>();
  const collect = (rawPath: string | null | undefined): void => {
    if (typeof rawPath !== 'string' || !isSafeRelativeChangePath(rawPath)) return;
    if (isReviewSensitiveCredentialPath(rawPath)) return;
    const absolute = path.resolve(root, ...rawPath.split(/[\\/]/));
    const relative = path.relative(root, absolute);
    const escapesRoot = relative === '..' || relative.startsWith(`..${path.sep}`);
    if (escapesRoot || path.isAbsolute(relative)) return;
    if (isReviewSensitiveCredentialPathWithinRoot(absolute, root)) return;
    paths.add(absolute);
  };

  for (const entry of [...changeSet.files, ...changeSet.diffs]) {
    seen.add(changeEntryIdentity(entry));
    collect(entry.path);
    collect(entry.oldPath);
  }

  const unenumerable = changeSet.incompleteReasons.some((reason) =>
    UNENUMERABLE_CHANGE_REASONS.has(reason),
  );
  return {
    paths: [...paths],
    truncated:
      unenumerable || seen.size + redactedChangeEntryCount(changeSet) < changeSet.fileCount,
  };
}

export function usableReviewChangeSet(
  changeSet: TurnChangeSetDetail | null,
  workingDir: string,
  current: { hasGitBaseline: boolean; hasExplicitArtifacts: boolean },
): TurnChangeSetDetail | null {
  if (
    changeSet &&
    (current.hasGitBaseline || current.hasExplicitArtifacts) &&
    reviewChangeSetContentPaths(changeSet, workingDir).truncated
  ) return null;
  return changeSet;
}
