import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

import type { DbClient } from '../localDb/client/DbClient.js';

export type EngineSessionAgentKind = 'cc' | 'codex' | 'pi';

export interface EngineSessionUsageRow {
  sessionId: string;
  title: string;
  agentKind: EngineSessionAgentKind;
  status: 'active' | 'archived';
  lastActivityAt: number;
  bytes: number;
  fileCount: number;
  hasSharedFiles: boolean;
}

export interface EngineSessionUsageResult {
  success: boolean;
  error?: string;
  totalBytes: number;
  reclaimableBytes: number;
  sharedOrAmbiguousBytes: number;
  totalFiles: number;
  sessionCount: number;
  backups: { bytes: number; fileCount: number };
  sessions: EngineSessionUsageRow[];
}

export interface StatSummary {
  size: bigint;
  dev: bigint;
  ino: bigint;
  nlink: bigint;
  isFile(): boolean;
}

export interface ReadEngineSessionUsageDeps {
  db: Pick<DbClient, 'query'>;
  userDataDir: string;
  ownerId: string | null;
  dbFilePath: string | null;
  findClaudeSessionJsonl(sdkSessionId: string, workingDir: string | undefined, projectsRoot: string): Promise<string | null>;
  defaultClaudeConfigDirCandidates(): string[];
  readBoundClaudeConfigDir(sdkSessionId: string): string | undefined;
  locateCodexRolloutPath(threadId: string): Promise<string | null>;
  statFile?: (absPath: string) => Promise<StatSummary | null>;
  realpath?: (absPath: string) => Promise<string>;
  assertCurrent?: () => void;
}

export const MAX_ENGINE_USAGE_SESSIONS = 50;
const CLAUDE_SDK_ID_RE = /^[0-9a-fA-F-]{20,}$/;
const BACKUP_SIDECAR_SUFFIXES = ['', '-wal', '-shm', '-journal'] as const;

interface SessionRecord {
  id: string;
  title: string | null;
  workingDir: string | null;
  status: string;
  sdkSessionId: string | null;
  agentKind: EngineSessionAgentKind;
  userSendAt: number | null;
  createdAt: number;
  updatedAt: number;
}

interface TrackedFile {
  bytes: number;
  liveSessionIds: Set<string>;
  hasDeletedOrUnownedRef: boolean;
  hardlinked: boolean;
}

export function emptyEngineSessionUsage(error?: string): EngineSessionUsageResult {
  return {
    success: false, ...(error ? { error } : {}),
    totalBytes: 0, reclaimableBytes: 0, sharedOrAmbiguousBytes: 0,
    totalFiles: 0, sessionCount: 0, backups: { bytes: 0, fileCount: 0 }, sessions: [],
  };
}

const defaultStatFile = (absPath: string): Promise<StatSummary | null> =>
  fsp.stat(absPath, { bigint: true }).catch(() => null);
const defaultLstatFile = (absPath: string): Promise<StatSummary | null> =>
  fsp.lstat(absPath, { bigint: true }).catch(() => null);

async function fileIdentityKey(absPath: string, stat: StatSummary, realpath: (p: string) => Promise<string>): Promise<string> {
  if (stat.ino !== 0n) return `inode:${stat.dev.toString()}:${stat.ino.toString()}`;
  const resolved = await realpath(absPath).catch(() => path.resolve(absPath));
  return `path:${process.platform === 'win32' ? resolved.toLowerCase() : resolved}`;
}

const isSlimmingBackupPath = (filePath: string) =>
  path.isAbsolute(filePath) && path.basename(filePath).endsWith('.slimming-backup');

function parseIndexedBackupPaths(raw: string | null, ownerId: string): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; owners?: Record<string, { currentPath?: unknown; stalePaths?: unknown }> };
    const entry = parsed?.version === 1 ? parsed.owners?.[ownerId] : null;
    const indexed = [entry?.currentPath, ...(Array.isArray(entry?.stalePaths) ? entry.stalePaths : [])];
    return indexed.filter((p): p is string => typeof p === 'string' && isSlimmingBackupPath(p));
  } catch {
    return [];
  }
}

async function measureDbBackups(options: {
  dbFilePath: string | null;
  userDataDir: string;
  ownerId: string | null;
  statFile: (absPath: string) => Promise<StatSummary | null>;
  realpath: (absPath: string) => Promise<string>;
  assertCurrent?: () => void;
}): Promise<{ bytes: number; fileCount: number }> {
  const candidates = new Set<string>();
  if (options.dbFilePath) {
    const dbDir = path.dirname(options.dbFilePath);
    const base = path.basename(options.dbFilePath);
    const slim = `${base}.slimming-backup`;
    for (const name of await fsp.readdir(dbDir).catch(() => [] as string[])) {
      if (BACKUP_SIDECAR_SUFFIXES.some((s) => name === `${slim}${s}`) || name.startsWith(`${base}.bak.`)) {
        candidates.add(path.join(dbDir, name));
      }
    }
    options.assertCurrent?.();
  }
  if (options.ownerId) {
    const raw = await fsp.readFile(path.join(options.userDataDir, 'db-slimming-backups.json'), 'utf8').catch(() => null);
    options.assertCurrent?.();
    for (const basePath of parseIndexedBackupPaths(raw, options.ownerId)) {
      for (const suffix of BACKUP_SIDECAR_SUFFIXES) candidates.add(`${basePath}${suffix}`);
    }
  }
  const seenKeys = new Set<string>();
  let bytes = 0;
  let fileCount = 0;
  for (const candidate of candidates) {
    const stat = await options.statFile(candidate);
    options.assertCurrent?.();
    if (!stat || !stat.isFile() || stat.size <= 0n) continue;
    const key = await fileIdentityKey(candidate, stat, options.realpath);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    bytes += Number(stat.size);
    fileCount += 1;
  }
  return { bytes, fileCount };
}

export async function readEngineSessionUsage(deps: ReadEngineSessionUsageDeps): Promise<EngineSessionUsageResult> {
  const statFile = deps.statFile ?? defaultStatFile;
  const realpath = deps.realpath ?? ((p: string) => fsp.realpath(p));
  deps.assertCurrent?.();

  const [sessions, metaRows] = await Promise.all([
    deps.db.query<SessionRecord>(
      `SELECT id, title, working_dir AS workingDir, status, sdk_session_id AS sdkSessionId,
        agent_kind AS agentKind, user_send_at AS userSendAt, created_at AS createdAt, updated_at AS updatedAt
       FROM sessions
       WHERE (remote_host_id IS NULL OR TRIM(remote_host_id) = '')
         AND (agent_device_id IS NULL OR TRIM(agent_device_id) = '')
         AND agent_kind IN ('cc', 'codex', 'pi')`,
    ),
    deps.db.query<{ sessionId: string; sdkSessionId: string | null }>(
      `SELECT DISTINCT session_id AS sessionId, json_extract(agent_meta, '$.sdkSessionId') AS sdkSessionId
       FROM messages
       WHERE agent_meta IS NOT NULL AND json_valid(agent_meta) AND json_extract(agent_meta, '$.sdkSessionId') IS NOT NULL`,
    ),
  ]);
  deps.assertCurrent?.();

  const metaIdsBySession = new Map<string, string[]>();
  for (const row of metaRows) {
    const trimmed = typeof row.sdkSessionId === 'string' ? row.sdkSessionId.trim() : '';
    if (!trimmed) continue;
    const list = metaIdsBySession.get(row.sessionId);
    if (list) list.push(trimmed);
    else metaIdsBySession.set(row.sessionId, [trimmed]);
  }

  const uniqueFiles = new Map<string, TrackedFile>();
  const liveSessionFileKeys = new Map<string, Set<string>>();
  const liveSessionsById = new Map<string, SessionRecord>();
  const defaultClaudeDirs = deps.defaultClaudeConfigDirCandidates();

  const registerFile = async (session: SessionRecord, absPath: string): Promise<void> => {
    const stat = await statFile(absPath);
    deps.assertCurrent?.();
    if (!stat || !stat.isFile() || stat.size <= 0n) return;
    const key = await fileIdentityKey(absPath, stat, realpath);
    let tracked = uniqueFiles.get(key);
    if (!tracked) {
      tracked = { bytes: Number(stat.size), liveSessionIds: new Set(), hasDeletedOrUnownedRef: false, hardlinked: stat.nlink > 1n };
      uniqueFiles.set(key, tracked);
    } else if (stat.nlink > 1n) {
      tracked.hardlinked = true;
    }
    if (session.status === 'deleted') {
      tracked.hasDeletedOrUnownedRef = true;
      return;
    }
    tracked.liveSessionIds.add(session.id);
    const keys = liveSessionFileKeys.get(session.id) ?? new Set<string>();
    keys.add(key);
    liveSessionFileKeys.set(session.id, keys);
  };

  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i];
    if (session.status !== 'deleted') liveSessionsById.set(session.id, session);
    const rawIds = new Set<string>(metaIdsBySession.get(session.id) ?? []);
    if (typeof session.sdkSessionId === 'string' && session.sdkSessionId.trim()) rawIds.add(session.sdkSessionId.trim());

    if (session.agentKind === 'cc') {
      for (const sid of rawIds) {
        if (!CLAUDE_SDK_ID_RE.test(sid)) continue;
        const boundDir = deps.readBoundClaudeConfigDir(sid);
        let jsonl: string | null = null;
        for (const dir of boundDir ? [boundDir] : defaultClaudeDirs) {
          jsonl = await deps.findClaudeSessionJsonl(sid, session.workingDir ?? undefined, path.join(dir, 'projects')).catch(() => null);
          deps.assertCurrent?.();
          if (jsonl) break;
        }
        if (jsonl) await registerFile(session, jsonl);
      }
    } else if (session.agentKind === 'codex') {
      for (const threadId of rawIds) {
        const rolloutPath = await deps.locateCodexRolloutPath(threadId).catch(() => null);
        deps.assertCurrent?.();
        if (rolloutPath) await registerFile(session, rolloutPath);
      }
    } else {
      for (const candidate of rawIds) {
        if (path.isAbsolute(candidate)) await registerFile(session, candidate);
      }
    }
    if ((i + 1) % 25 === 0) {
      await yieldToEventLoop();
      deps.assertCurrent?.();
    }
  }

  let totalBytes = 0;
  let reclaimableBytes = 0;
  for (const file of uniqueFiles.values()) {
    totalBytes += file.bytes;
    if (file.liveSessionIds.size === 1 && !file.hasDeletedOrUnownedRef && !file.hardlinked) reclaimableBytes += file.bytes;
  }

  const rows: EngineSessionUsageRow[] = [];
  for (const [sessionId, keys] of liveSessionFileKeys) {
    const session = liveSessionsById.get(sessionId);
    if (!session || keys.size === 0) continue;
    let bytes = 0;
    let hasSharedFiles = false;
    for (const key of keys) {
      const file = uniqueFiles.get(key);
      if (!file) continue;
      bytes += file.bytes;
      if (file.liveSessionIds.size > 1 || file.hasDeletedOrUnownedRef || file.hardlinked) hasSharedFiles = true;
    }
    if (bytes <= 0) continue;
    rows.push({
      sessionId: session.id,
      title: (session.title ?? '').trim(),
      agentKind: session.agentKind,
      status: session.status === 'archived' ? 'archived' : 'active',
      lastActivityAt: session.userSendAt ?? session.updatedAt ?? session.createdAt,
      bytes,
      fileCount: keys.size,
      hasSharedFiles,
    });
  }
  rows.sort((a, b) => b.bytes - a.bytes || b.lastActivityAt - a.lastActivityAt || (a.sessionId < b.sessionId ? -1 : 1));

  const backups = await measureDbBackups({
    dbFilePath: deps.dbFilePath,
    userDataDir: deps.userDataDir,
    ownerId: deps.ownerId,
    statFile: deps.statFile ?? defaultLstatFile,
    realpath,
    assertCurrent: deps.assertCurrent,
  });
  deps.assertCurrent?.();

  return {
    success: true,
    totalBytes,
    reclaimableBytes,
    sharedOrAmbiguousBytes: Math.max(0, totalBytes - reclaimableBytes),
    totalFiles: uniqueFiles.size,
    sessionCount: rows.length,
    backups,
    sessions: rows.slice(0, MAX_ENGINE_USAGE_SESSIONS),
  };
}
