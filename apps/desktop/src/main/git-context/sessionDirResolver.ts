import type { WorkerProjectInfo } from '../../shared/orca-worker-project';

import path from 'node:path';

import { and, desc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';

import { getDbClient } from '../localDb/client/current';
import { messages, sessions } from '../localDb/schema';
import { createLogger } from '../logger.js';
import { detectCwd } from '../worktree/WorktreeManager.js';
import type { DetectCwdResp } from '../worktree/types.js';
import { mayBeInsideLinkedWorktree, readGitHead, type GitHeadInfo } from './headReader.js';

const log = createLogger('git-context/session-dir');

const EDIT_TOOL_NAMES = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

export function posixDriveToWin32(p: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32' || !p) return p;
  const m = /^\/([a-zA-Z])\/(.*)$/.exec(p);
  if (m) return `${m[1].toUpperCase()}:\\${m[2].replace(/\//g, '\\')}`;
  return p;
}

const SCAN_LIMIT = 200;
const MAX_LINKED_WORKTREE_SCAN = 2000;
const messageRowid = sql<number>`"messages"."rowid"`;

export interface SessionGitDirResult {
  workdir: string | null;
  head: GitHeadInfo | null;
  source: 'telemetry' | 'worktree' | 'workingDir' | 'remote' | null;
}

export function extractLeadingCdDir(
  command: string,
  pathPlatform: NodeJS.Platform = process.platform,
): string | null {
  const match = /^\s*cd\s+(?:--\s+)?(?:'([^'\n]+)'|"([^"\n]+)"|([^\s;&|]+))\s*&&/.exec(command);
  const quotedDir = match?.[1] ?? match?.[2];
  const dir = quotedDir ?? match?.[3];
  const isQuotedWin32DrivePath = pathPlatform === 'win32' &&
    quotedDir !== undefined && /^[a-zA-Z]:[\\/]/.test(quotedDir) && !match?.[2]?.endsWith('\\');
  const remaining = match ? command.slice(match[0].length) : '';
  const hasLaterDirectorySwitch = /(?:^|[\s;&|()'"])(?:cd|pushd|popd)(?=[\s;&|()'"]|$)/.test(remaining);
  // eslint-disable-next-line no-control-regex -- Reject control bytes in shell-derived directories.
  if (!dir || hasLaterDirectorySwitch || /[\x00-\x1f$`*?{}]/.test(dir)) return null;
  if (dir.includes('\\')) return isQuotedWin32DrivePath ? path.win32.normalize(dir) : null;
  return path.isAbsolute(dir) ? posixDriveToWin32(dir, pathPlatform) : null;
}

export function extractDirCandidate(
  content: string,
  pathPlatform: NodeJS.Platform = process.platform,
): string | null {
  let obj: unknown;
  try {
    obj = JSON.parse(content);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;
  const input = (obj as { input?: unknown }).input;
  if (!input || typeof input !== 'object') return null;

  const toolName = (obj as { toolName?: unknown }).toolName;
  if (typeof toolName !== 'string') return null;

  if (toolName === 'exec') {
    const cwd = (input as { cwd?: unknown }).cwd;
    if (typeof cwd === 'string' && cwd.trim() !== '' && path.isAbsolute(cwd)) {
      return posixDriveToWin32(cwd, pathPlatform);
    }
  }

  if (toolName === 'Bash' && typeof (input as { command?: unknown }).command === 'string') {
    const dir = extractLeadingCdDir((input as { command: string }).command, pathPlatform);
    if (dir) return dir;
  }

  if (EDIT_TOOL_NAMES.has(toolName)) {
    const fp = (input as { file_path?: unknown }).file_path;
    if (typeof fp === 'string' && path.isAbsolute(fp)) {
      return path.dirname(posixDriveToWin32(fp, pathPlatform));
    }
  }
  return null;
}

export interface ResolveSessionGitDirDeps {
  recentToolUseContents: (sessionId: string) => Promise<string[]>;
  probeGitDir: (dir: string) => Promise<GitHeadInfo | null>;
  isLinkedWorktree?: (dir: string) => Promise<boolean>;
}

export interface FindLiveLinkedWorktreeDeps {
  authorizeDir?: (dir: string) => Promise<boolean>;
  recentToolUseContents: (sessionId: string) => Promise<string[]>;
  resolveLinkedWorktreeRoot: (dir: string) => Promise<string | null>;
  probeGitDir: (dir: string) => Promise<GitHeadInfo | null>;
  signal?: AbortSignal;
}

export function collectUniqueTelemetryDirs(
  contents: string[],
  pathPlatform: NodeJS.Platform = process.platform,
): string[] {
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const content of contents) {
    const candidate = extractDirCandidate(content, pathPlatform);
    if (!candidate) continue;
    let resolved: string;
    try {
      resolved = path.resolve(candidate);
    } catch {
      continue;
    }
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    dirs.push(resolved);
  }
  return dirs;
}

export interface TouchedDir {
  dir: string;
  edited: boolean;
  firstSeenAt: number | null;
}

const PI_EDIT_TOOL_NAMES = new Set(['edit', 'write']);

export function collectTouchedDirs(
  rows: ReadonlyArray<{ content: string; createdAt?: number }>,
  pathPlatform: NodeJS.Platform = process.platform,
): TouchedDir[] {
  const byDir = new Map<string, TouchedDir>();
  const add = (candidate: string | null, edited: boolean, createdAt: number | undefined) => {
    if (!candidate) return;
    let resolved: string;
    try {
      resolved = path.resolve(candidate);
    } catch {
      return;
    }
    const at = typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : null;
    const existing = byDir.get(resolved);
    if (!existing) {
      byDir.set(resolved, { dir: resolved, edited, firstSeenAt: at });
      return;
    }
    existing.edited ||= edited;
    if (at !== null && (existing.firstSeenAt === null || at < existing.firstSeenAt)) {
      existing.firstSeenAt = at;
    }
  };
  for (const row of rows) {
    const touch = extractTouch(row.content, pathPlatform);
    add(touch.commandDir, false, row.createdAt);
    for (const filePath of touch.editedFiles) add(path.dirname(filePath), true, row.createdAt);
  }
  return [...byDir.values()];
}

function extractTouch(
  content: string,
  pathPlatform: NodeJS.Platform,
): { commandDir: string | null; editedFiles: string[] } {
  let obj: unknown;
  try {
    obj = JSON.parse(content);
  } catch {
    return { commandDir: null, editedFiles: [] };
  }
  if (!obj || typeof obj !== 'object') return { commandDir: null, editedFiles: [] };
  const toolName = (obj as { toolName?: unknown }).toolName;
  const input = (obj as { input?: unknown }).input as Record<string, unknown> | null | undefined;
  if (typeof toolName !== 'string' || !input || typeof input !== 'object') {
    return { commandDir: null, editedFiles: [] };
  }
  const absolute = (value: unknown): string | null =>
    typeof value === 'string' && path.isAbsolute(value) ? posixDriveToWin32(value, pathPlatform) : null;

  if (EDIT_TOOL_NAMES.has(toolName)) {
    const filePath = absolute(input.file_path);
    return { commandDir: null, editedFiles: filePath ? [filePath] : [] };
  }
  if (PI_EDIT_TOOL_NAMES.has(toolName)) {
    const filePath = absolute(input.path);
    return { commandDir: null, editedFiles: filePath ? [filePath] : [] };
  }
  if (toolName === 'file_change') {
    const changes = Array.isArray(input.changes) ? input.changes : [];
    return {
      commandDir: null,
      editedFiles: changes.flatMap((change) => {
        const filePath = absolute((change as { path?: unknown } | null)?.path);
        return filePath ? [filePath] : [];
      }),
    };
  }
  if (toolName === 'bash') {
    return {
      commandDir: typeof input.command === 'string' ? extractLeadingCdDir(input.command, pathPlatform) : null,
      editedFiles: [],
    };
  }
  return { commandDir: extractDirCandidate(content, pathPlatform), editedFiles: [] };
}

async function queryTouchedDirTelemetryRows(
  sessionId: string,
): Promise<Array<{ content: string; createdAt: number }>> {
  const rows: Array<{ content: string; createdAt: number }> = [];
  let before: { createdAt: number; rowid: number } | undefined;
  while (rows.length < MAX_LINKED_WORKTREE_SCAN) {
    const page = await queryRecentToolUseContentRows(sessionId, { limit: SCAN_LIMIT, before });
    if (page.length === 0) break;
    for (const row of page) rows.push({ content: row.content, createdAt: row.createdAt });
    const last = page[page.length - 1];
    before = { createdAt: last.createdAt, rowid: last.rowid };
    if (page.length < SCAN_LIMIT) break;
  }
  return rows;
}

export async function listSessionTouchedDirsLive(sessionId: string): Promise<TouchedDir[]> {
  try {
    return collectTouchedDirs(await queryTouchedDirTelemetryRows(sessionId));
  } catch (err) {
    log.warn('query touched dirs failed (no telemetry)', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

export async function findLiveLinkedWorktree(
  sessionId: string,
  deps: FindLiveLinkedWorktreeDeps,
): Promise<{ workdir: string; branch: string | null } | null> {
  const contents = await deps.recentToolUseContents(sessionId);
  for (const dir of collectUniqueTelemetryDirs(contents)) {
    deps.signal?.throwIfAborted();
    const root = await deps.resolveLinkedWorktreeRoot(dir);
    if (!root) continue;
    if (!(await authorized(deps.authorizeDir, root))) continue;
    const head = await deps.probeGitDir(root);
    return {
      workdir: root,
      branch: head?.kind === 'branch' ? head.branch : null,
    };
  }
  return null;
}

export async function resolveSessionGitDir(
  input: {
    sessionId: string;
    fallbackWorktreePath: string | null;
    fallbackWorkingDir: string | null;
    preferSelectedWorktree?: boolean;
  },
  deps: ResolveSessionGitDirDeps,
): Promise<SessionGitDirResult> {
  const contents = await deps.recentToolUseContents(input.sessionId);
  let candidate: string | null = null;
  for (const content of contents) {
    const cand = extractDirCandidate(content);
    if (cand) {
      candidate = cand;
      break;
    }
  }
  const preferSelectedWorktree = input.preferSelectedWorktree !== false;
  const liveWorktreePath = input.fallbackWorktreePath &&
    (!deps.isLinkedWorktree || await deps.isLinkedWorktree(input.fallbackWorktreePath).catch(() => false))
    ? input.fallbackWorktreePath : null;
  if (preferSelectedWorktree && input.fallbackWorkingDir &&
      (!candidate || path.resolve(candidate) !== path.resolve(input.fallbackWorkingDir)) && deps.isLinkedWorktree &&
      await deps.isLinkedWorktree(input.fallbackWorkingDir).catch(() => false)) {
    const head = await deps.probeGitDir(input.fallbackWorkingDir);
    if (head !== null) {
      return { workdir: path.resolve(input.fallbackWorkingDir), head, source: 'worktree' };
    }
  }

  if (preferSelectedWorktree && liveWorktreePath) {
    const head = await deps.probeGitDir(liveWorktreePath);
    if (head !== null) {
      return { workdir: path.resolve(liveWorktreePath), head, source: 'worktree' };
    }
  }

  if (candidate) {
    const head = await deps.probeGitDir(candidate);
    if (head !== null) {
      return { workdir: path.resolve(candidate), head, source: 'telemetry' };
    }
  }

  if (!preferSelectedWorktree && liveWorktreePath) {
    const head = await deps.probeGitDir(liveWorktreePath);
    if (head !== null) return { workdir: path.resolve(liveWorktreePath), head, source: 'worktree' };
  }

  if (input.fallbackWorkingDir) {
    const head = await deps.probeGitDir(input.fallbackWorkingDir);
    if (head !== null) {
      return { workdir: path.resolve(input.fallbackWorkingDir), head, source: 'workingDir' };
    }
  }

  return { workdir: null, head: null, source: null };
}

export async function queryRecentToolUseContentRows(
  sessionId: string,
  opts?: { limit?: number; before?: { createdAt: number; rowid: number } },
): Promise<Array<{ content: string; createdAt: number; rowid: number }>> {
  const db = getDbClient().drizzle;
  const [sessionRow] = await db
    .select({ clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const clearedAt = sessionRow?.clearedAt ?? null;
  const limit = opts?.limit ?? SCAN_LIMIT;

  const conds = [
    eq(messages.sessionId, sessionId),
    eq(messages.role, 'tool_use'),
    isNull(messages.rewindAt),
  ];
  if (clearedAt !== null) conds.push(gt(messages.createdAt, clearedAt));
  if (opts?.before) {
    const { createdAt, rowid } = opts.before;
    conds.push(
      or(
        lt(messages.createdAt, createdAt),
        and(eq(messages.createdAt, createdAt), lt(messageRowid, rowid)),
      )!,
    );
  }

  return db
    .select({
      content: messages.content,
      createdAt: messages.createdAt,
      rowid: messageRowid,
    })
    .from(messages)
    .where(and(...conds))
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(limit);
}

export async function queryRecentToolUseContents(sessionId: string): Promise<string[]> {
  const rows = await queryRecentToolUseContentRows(sessionId, { limit: SCAN_LIMIT });
  return rows.map((r) => r.content);
}

async function queryLinkedWorktreeTelemetryContents(
  sessionId: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const contents: string[] = [];
  let before: { createdAt: number; rowid: number } | undefined;
  while (contents.length < MAX_LINKED_WORKTREE_SCAN) {
    signal?.throwIfAborted();
    const page = await queryRecentToolUseContentRows(sessionId, {
      limit: SCAN_LIMIT,
      before,
    });
    if (page.length === 0) break;
    for (const row of page) contents.push(row.content);
    const last = page[page.length - 1];
    before = { createdAt: last.createdAt, rowid: last.rowid };
    if (page.length < SCAN_LIMIT) break;
  }
  return contents;
}

export async function getSessionGitTelemetryCandidateLive(
  sessionId: string,
  pathPlatform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  try {
    const contents = await queryRecentToolUseContents(sessionId);
    for (const content of contents) {
      const candidate = extractDirCandidate(content, pathPlatform);
      if (candidate) return candidate;
    }
  } catch (err) {
    log.warn('query remote git telemetry failed (no telemetry)', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
  return null;
}

export interface LiveGitProbeOptions {
  authorizeDir?: (dir: string) => Promise<boolean>;
  detect?: (dir: string) => Promise<DetectCwdResp>;
  signal?: AbortSignal;
  authorizeGitDir?: (gitDir: string) => Promise<boolean>;
}

async function authorized(
  authorizeDir: ((dir: string) => Promise<boolean>) | undefined,
  dir: string,
): Promise<boolean> {
  if (!authorizeDir) return true;
  try {
    return await authorizeDir(dir);
  } catch {
    return false;
  }
}

export async function resolveSessionGitDirLive(input: {
  sessionId: string;
  fallbackWorktreePath: string | null;
  fallbackWorkingDir: string | null;
  preferSelectedWorktree?: boolean;
}, options?: LiveGitProbeOptions): Promise<SessionGitDirResult> {
  const detect = options?.detect ?? detectCwd;
  const signal = options?.signal;
  const probe = async (dir: string) => {
    if (signal?.aborted) return null;
    if (!(await authorized(options?.authorizeDir, dir))) return null;
    return readGitHead(dir, { authorizeGitDir: options?.authorizeGitDir });
  };
  return resolveSessionGitDir(input, {
    recentToolUseContents: async (sid) => {
      try {
        return await queryRecentToolUseContents(sid);
      } catch (err) {
        log.warn('query recent tool-use failed (no telemetry)', {
          sessionId: sid,
          err: err instanceof Error ? err.message : String(err),
        });
        return [];
      }
    },
    probeGitDir: probe,
    isLinkedWorktree: async (dir) => {
      if (signal?.aborted) return false;
      try {
        if (!(await mayBeInsideLinkedWorktree(dir))) return false;
        const result = await detect(dir);
        return result.isGitRepo && result.isInsideWorktree;
      } catch {
        return false;
      }
    },
  });
}

export async function findLiveLinkedWorktreeLive(
  sessionId: string,
  options?: LiveGitProbeOptions,
): Promise<{ workdir: string; branch: string | null } | null> {
  const detect = options?.detect ?? detectCwd;
  const signal = options?.signal;
  try {
    return await findLiveLinkedWorktree(sessionId, {
      authorizeDir: options?.authorizeDir,
      recentToolUseContents: async (sid) => {
        try {
          return await queryLinkedWorktreeTelemetryContents(sid, signal);
        } catch (error) {
          if (signal?.aborted) throw error;
          return [];
        }
      },
      resolveLinkedWorktreeRoot: async (dir) => {
        if (signal?.aborted) return null;
        try {
          if (!(await authorized(options?.authorizeDir, dir))) return null;
          if (!(await mayBeInsideLinkedWorktree(dir))) return null;
          const detected = await detect(dir);
          if (!detected.isInsideWorktree) return null;
          return detected.repoRoot ?? path.resolve(dir);
        } catch {
          return null;
        }
      },
      probeGitDir: async (dir) => {
        if (signal?.aborted) return null;
        if (!(await authorized(options?.authorizeDir, dir))) return null;
        return readGitHead(dir, { authorizeGitDir: options?.authorizeGitDir });
      },
      signal,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    log.warn('find live linked worktree failed', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export interface WorkerProjectProbe extends WorkerProjectInfo {
  commonDir: string | null;
  checkoutRoot: string | null;
  realDirectory: string | null;
}

export async function resolveWorkerInheritedDirectory(
  lead: { id: string; workingDir: string | null; worktreePath?: string | null },
  deps: {
    infer: typeof resolveSessionGitDirLive;
    probe: (dir: string) => Promise<WorkerProjectProbe>;
  },
): Promise<WorkerProjectProbe> {
  const recorded = await deps.probe(lead.workingDir ?? '');
  let inferred: SessionGitDirResult;
  try {
    inferred = await deps.infer({
      sessionId: lead.id,
      fallbackWorkingDir: lead.workingDir,
      fallbackWorktreePath: lead.worktreePath ?? null,
      preferSelectedWorktree: false,
    });
  } catch {
    return recorded;
  }
  if (
    inferred.source !== 'telemetry' ||
    !inferred.workdir ||
    inferred.workdir === recorded.directory ||
    !recorded.commonDir ||
    !recorded.checkoutRoot
  )
    return recorded;
  const samePath = (a: string, b: string) =>
    process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  const candidate = await deps.probe(inferred.workdir);
  if (
    !candidate.exists ||
    !candidate.commonDir ||
    !candidate.checkoutRoot ||
    !samePath(candidate.commonDir, recorded.commonDir) ||
    samePath(candidate.checkoutRoot, recorded.checkoutRoot)
  )
    return recorded;

  const checkout = { ...candidate, directory: candidate.checkoutRoot, realDirectory: candidate.checkoutRoot };
  if (!recorded.realDirectory) return checkout;
  const relative = path.relative(recorded.checkoutRoot, recorded.realDirectory);
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    return checkout;
  const corresponding = await deps.probe(path.join(candidate.checkoutRoot, relative));
  return corresponding.exists &&
    corresponding.checkoutRoot &&
    corresponding.commonDir &&
    samePath(corresponding.checkoutRoot, candidate.checkoutRoot) &&
    samePath(corresponding.commonDir, candidate.commonDir)
    ? corresponding
    : checkout;
}
