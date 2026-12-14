import { promises as fs } from 'node:fs';
import path from 'node:path';

import {
  findClaudeSessionJsonl,
  isClaudeProjectKeyExact,
  normalizedExistingPath,
  resolveClaudeProjectsRoot,
  sanitizeClaudeProjectKey,
} from './claude-projects-fs.js';

export interface RelocateClaudeTranscriptsOptions {
  sdkSessionIds: string[];
  oldWorkingDir: string;
  newWorkingDir: string;
  projectsRoot?: string;
}

export interface RelocateClaudeTranscriptsResult {
  copied: string[];
  replaced: string[];
  skipped: string[];
  missing: string[];
  targetKeyInexact: boolean;
}

export async function relocateClaudeSessionTranscripts(
  options: RelocateClaudeTranscriptsOptions,
): Promise<RelocateClaudeTranscriptsResult> {
  const projectsRoot = options.projectsRoot ?? resolveClaudeProjectsRoot();
  const result: RelocateClaudeTranscriptsResult = {
    copied: [],
    replaced: [],
    skipped: [],
    missing: [],
    targetKeyInexact: false,
  };

  const uniqueIds = [...new Set(options.sdkSessionIds)].filter(
    (id) => typeof id === 'string' && id.trim().length > 0,
  );
  if (uniqueIds.length === 0) return result;

  const newNormalized = await normalizedExistingPath(options.newWorkingDir);
  if (!isClaudeProjectKeyExact(newNormalized)) {
    result.targetKeyInexact = true;
    return result;
  }
  const targetDir = path.join(projectsRoot, sanitizeClaudeProjectKey(newNormalized));

  let targetDirEnsured = false;
  for (const sdkSessionId of uniqueIds) {
    const sourceFile = await findClaudeSessionJsonl(sdkSessionId, options.oldWorkingDir, projectsRoot);
    if (!sourceFile) {
      result.missing.push(sdkSessionId);
      continue;
    }
    const targetFile = path.join(targetDir, `${sdkSessionId}.jsonl`);
    if (sourceFile === targetFile) {
      result.skipped.push(sdkSessionId);
      continue;
    }
    if (!targetDirEnsured) {
      await fs.mkdir(targetDir, { recursive: true });
      targetDirEnsured = true;
    }
    const targetStat = await fs.stat(targetFile).catch(() => null);
    if (!targetStat) {
      await fs.copyFile(sourceFile, targetFile);
      result.copied.push(sdkSessionId);
      continue;
    }
    const sourceStat = await fs.stat(sourceFile);
    if (sourceStat.mtimeMs > targetStat.mtimeMs) {
      await fs.copyFile(sourceFile, targetFile);
      result.replaced.push(sdkSessionId);
    } else {
      result.skipped.push(sdkSessionId);
    }
  }

  return result;
}

export type EnsureClaudeTranscriptOutcome =
  | 'in-place'
  | 'restored'
  | 'missing'
  | 'target-key-inexact';

export interface EnsureClaudeTranscriptOptions {
  sdkSessionId: string;
  workingDir: string;
  projectsRoot?: string;
}

export async function ensureClaudeTranscriptInWorkingDir(
  options: EnsureClaudeTranscriptOptions,
): Promise<EnsureClaudeTranscriptOutcome> {
  const projectsRoot = options.projectsRoot ?? resolveClaudeProjectsRoot();
  const normalized = await normalizedExistingPath(options.workingDir);
  if (!isClaudeProjectKeyExact(normalized)) return 'target-key-inexact';
  const targetFile = path.join(
    projectsRoot,
    sanitizeClaudeProjectKey(normalized),
    `${options.sdkSessionId}.jsonl`,
  );

  const newestFile = await findClaudeSessionJsonl(options.sdkSessionId, undefined, projectsRoot);
  if (!newestFile) return 'missing';
  if (newestFile === targetFile) return 'in-place';

  const targetStat = await fs.stat(targetFile).catch(() => null);
  if (targetStat) {
    const newestStat = await fs.stat(newestFile);
    if (newestStat.mtimeMs <= targetStat.mtimeMs) return 'in-place';
  }
  await fs.mkdir(path.dirname(targetFile), { recursive: true });
  await fs.copyFile(newestFile, targetFile);
  return 'restored';
}
