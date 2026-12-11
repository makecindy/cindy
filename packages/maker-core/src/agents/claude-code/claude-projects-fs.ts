import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PROJECT_KEY_MAX_LENGTH = 200;

export function sanitizeClaudeProjectKey(cwd: string): string {
  const key = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  return key.length <= PROJECT_KEY_MAX_LENGTH ? key : key.slice(0, PROJECT_KEY_MAX_LENGTH);
}

export function isClaudeProjectKeyExact(cwd: string): boolean {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-').length <= PROJECT_KEY_MAX_LENGTH;
}

export function matchesClaudeProjectDirName(dirName: string, cwd: string): boolean {
  if (!dirName || !cwd) return false;
  const full = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  return full.length <= PROJECT_KEY_MAX_LENGTH && dirName === full;
}

export interface ClaudeToolResultPathMatch {
  configDir: string;
  projectsRoot: string;
  projectDirName: string;
  sessionDirName: string;
  toolResultsDir: string;
  resolvedPath: string;
  relativeFile: string;
}

export function parseClaudeToolResultPath(
  targetPath: string,
  claudeConfigDirs: readonly string[],
  projectCwds: readonly string[],
): ClaudeToolResultPathMatch | null {
  if (!targetPath || !path.isAbsolute(targetPath)) return null;
  const resolvedPath = path.resolve(targetPath);
  const validCwds = projectCwds.filter((cwd) => typeof cwd === 'string' && cwd.length > 0);
  if (validCwds.length === 0) return null;

  for (const rawConfigDir of claudeConfigDirs) {
    if (!rawConfigDir) continue;
    const configDir = path.resolve(rawConfigDir);
    const projectsRoot = path.join(configDir, 'projects');
    const rel = path.relative(projectsRoot, resolvedPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const parts = rel.split(path.sep);
    if (parts.length < 4) continue;
    const [projectDirName, sessionDirName, bucket, ...fileParts] = parts;
    if (
      !projectDirName
      || !sessionDirName
      || sessionDirName === '.'
      || sessionDirName === '..'
      || bucket !== 'tool-results'
      || fileParts.length === 0
      || fileParts.some((seg) => !seg || seg === '.' || seg === '..')
    ) {
      continue;
    }
    if (!validCwds.some((cwd) => matchesClaudeProjectDirName(projectDirName, cwd))) continue;
    return {
      configDir,
      projectsRoot,
      projectDirName,
      sessionDirName,
      toolResultsDir: path.join(projectsRoot, projectDirName, sessionDirName, 'tool-results'),
      resolvedPath,
      relativeFile: fileParts.join(path.sep),
    };
  }
  return null;
}

export function resolveClaudeProjectsRoot(): string {
  const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');
  return path.join(claudeConfigDir, 'projects');
}

export async function normalizedExistingPath(input: string): Promise<string> {
  try {
    return (await fs.realpath(input)).normalize('NFC');
  } catch {
    return input.normalize('NFC');
  }
}

export async function listProjectDirs(projectsRoot: string): Promise<string[]> {
  const entries = await fs.readdir(projectsRoot, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => path.join(projectsRoot, entry.name));
}

export async function findClaudeSessionJsonl(
  sessionId: string,
  workingDir: string | undefined,
  projectsRoot: string,
): Promise<string | null> {
  const filename = `${sessionId}.jsonl`;

  if (workingDir) {
    const normalized = await normalizedExistingPath(workingDir);
    const directKey = sanitizeClaudeProjectKey(normalized);
    const directPath = path.join(projectsRoot, directKey, filename);
    const directStat = await fs.stat(directPath).catch(() => null);
    if (directStat?.isFile() && directStat.size > 0) return directPath;
  }

  let best: { path: string; mtimeMs: number } | null = null;
  for (const projectDir of await listProjectDirs(projectsRoot)) {
    const candidate = path.join(projectDir, filename);
    const stat = await fs.stat(candidate).catch(() => null);
    if (!stat?.isFile() || stat.size <= 0) continue;
    if (!best || stat.mtimeMs > best.mtimeMs) {
      best = { path: candidate, mtimeMs: stat.mtimeMs };
    }
  }
  return best?.path ?? null;
}
