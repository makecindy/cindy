import path from 'node:path';
import fsp from 'node:fs/promises';

import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

export const DIALOGUES_DIR_NAME = 'dialogues';

export interface DialogueWorkspacePathMatch {
  dayKey: string;
  sessionIdSegment: string;
}

export function matchDialogueWorkspacePath(
  workingDir: string,
  dialoguesRoot: string,
): DialogueWorkspacePathMatch | null {
  if (!workingDir || !dialoguesRoot) return null;
  const rel = path.relative(dialoguesRoot, workingDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const segments = rel.split(path.sep);
  if (segments.length !== 2) return null;
  const [dayKey, sessionIdSegment] = segments;
  if (!DAY_KEY_RE.test(dayKey)) return null;
  if (!sessionIdSegment || sessionIdSegment === '.' || sessionIdSegment === '..') return null;
  return { dayKey, sessionIdSegment };
}

export function isManagedDialogueWorkspacePath(workingDir: string, root: string): boolean {
  if (!workingDir || !root) return false;
  return matchDialogueWorkspacePath(workingDir, root) !== null
    || /^[a-f0-9]{64}$/.test(path.relative(path.join(root, 'dialogue-recovery'), workingDir));
}

export function buildLegacyDialogueRoots(
  userDataDir: string,
  legacyUserDataDirNames: readonly string[],
): string[] {
  const parent = path.dirname(userDataDir);
  return legacyUserDataDirNames
    .map((name) => path.join(parent, name, DIALOGUES_DIR_NAME))
    .filter((root) => root !== path.join(userDataDir, DIALOGUES_DIR_NAME));
}

export interface HealMissingDialogueWorkdirDeps {
  mkdirp?: (dir: string) => Promise<void>;
}

export async function healMissingDialogueWorkdir(
  workingDir: string,
  dialoguesRoot: string,
  deps: HealMissingDialogueWorkdirDeps = {},
): Promise<boolean> {
  const match = matchDialogueWorkspacePath(workingDir, dialoguesRoot);
  if (!match) return false;
  const mkdirp =
    deps.mkdirp ??
    (async (dir: string) => {
      await fsp.mkdir(dir, { recursive: true });
    });
  try {
    await mkdirp(workingDir);
    return true;
  } catch {
    return false;
  }
}

export interface DialogueSweepDb {
  query<T = unknown>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string, params?: unknown[]): Promise<{ changes: number; lastInsertRowid: number | bigint }>;
}

export interface SweepLegacyDialogueWorkingDirsDeps {
  db: DialogueSweepDb;
  userDataDir: string;
  legacyUserDataDirNames: readonly string[];
  currentDialoguesRoot?: string;
  additionalLegacyDialogueRoots?: readonly string[];
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
  pathExists?: (p: string) => Promise<boolean>;
  copyDir?: (src: string, dest: string) => Promise<void>;
}

export interface SweepLegacyDialogueWorkingDirsResult {
  scanned: number;
  rewritten: number;
  deferred: number;
  background: Promise<{ copied: number; rewritten: number }>;
}

type LegacySessionRow = { id: string; working_dir: string };

export async function sweepLegacyDialogueWorkingDirs(
  deps: SweepLegacyDialogueWorkingDirsDeps,
): Promise<SweepLegacyDialogueWorkingDirsResult> {
  const pathExists =
    deps.pathExists ??
    (async (p: string) => {
      try {
        await fsp.access(p);
        return true;
      } catch {
        return false;
      }
    });
  const copyDir =
    deps.copyDir ??
    (async (src: string, dest: string) => {
      await fsp.cp(src, dest, { recursive: true, force: false, errorOnExist: false });
    });
  const rewriteRow = async (row: LegacySessionRow, healedDir: string): Promise<number> => {
    try {
      const result = await deps.db.exec(
        'UPDATE sessions SET working_dir = ? WHERE id = ?',
        [healedDir, row.id],
      );
      return result.changes;
    } catch (err) {
      deps.log.warn('dialogue workdir sweep: rewrite failed (non-fatal)', {
        sessionId: row.id,
        workingDir: row.working_dir,
        error: err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
  };

  const currentRoot = deps.currentDialoguesRoot ?? path.join(deps.userDataDir, DIALOGUES_DIR_NAME);
  const legacyRoots = [
    ...buildLegacyDialogueRoots(deps.userDataDir, deps.legacyUserDataDirNames),
    ...(deps.additionalLegacyDialogueRoots ?? []),
  ].filter((root, index, roots) => root !== currentRoot && roots.indexOf(root) === index);
  let scanned = 0;
  let rewritten = 0;
  const needsCopy: Array<{ row: LegacySessionRow; healedDir: string }> = [];
  for (const legacyRoot of legacyRoots) {
    const legacyRootStored = normalizeWorkingDirForStorage(legacyRoot);
    if (!legacyRootStored) continue;
    const rows = await deps.db.query<LegacySessionRow>(
      `SELECT id, working_dir FROM sessions
        WHERE remote_host_id IS NULL AND working_dir LIKE ?`,
      [`${legacyRootStored}/%`],
    );
    scanned += rows.length;
    for (const row of rows) {
      const match = matchDialogueWorkspacePath(row.working_dir, legacyRoot);
      if (!match) continue;
      const healedDir = normalizeWorkingDirForStorage(
        path.join(currentRoot, match.dayKey, match.sessionIdSegment),
      );
      if (!healedDir) continue;
      if (!(await pathExists(healedDir)) && (await pathExists(row.working_dir))) {
        needsCopy.push({ row, healedDir });
        continue;
      }
      rewritten += await rewriteRow(row, healedDir);
    }
  }
  const background = (async () => {
    let copied = 0;
    let bgRewritten = 0;
    for (const { row, healedDir } of needsCopy) {
      try {
        await copyDir(row.working_dir, healedDir);
        copied += 1;
      } catch (err) {
        deps.log.warn('dialogue workdir sweep: content copy failed, skip row this round', {
          sessionId: row.id,
          workingDir: row.working_dir,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      bgRewritten += await rewriteRow(row, healedDir);
    }
    if (copied > 0 || bgRewritten > 0) {
      deps.log.info('dialogue workdir sweep: background content moves completed', {
        deferred: needsCopy.length,
        copied,
        rewritten: bgRewritten,
      });
    }
    return { copied, rewritten: bgRewritten };
  })();
  if (rewritten > 0 || needsCopy.length > 0) {
    deps.log.info('dialogue workdir sweep: legacy paths processed', {
      scanned,
      rewritten,
      deferred: needsCopy.length,
      legacyRoots,
    });
  }
  return { scanned, rewritten, deferred: needsCopy.length, background };
}
