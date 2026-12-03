/**
 * Owner-scoped local guard ledger for project automations (`owners/<owner-key>/project-automation-guards.json`).
 *
 * Tracks two machine-local blocking states that must survive restarts and project `reconcile` even
 * when no row exists in the SQLite `schedules` table:
 * - `pendingDelete`: cloud/local removal has started while `schedules.json` may still hold the entry.
 * - `restoreBlocked`: cloud restore failed for a definition whose local `schedules.json` entry is
 *   kept for repair and must not be auto-imported as active until a valid definition or user action clears it.
 *
 * Purely machine-local under `userData`: never written into project workspaces/Git snapshots,
 * never uploaded in cloud payloads, and contains only physical directory keys and config IDs.
 * Shared by Desktop and Node Host via cross-process file lock + atomic write with `.bak` recovery.
 */
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import path from 'node:path';

import type { Schedule, ScheduleRunner } from '@cindy/maker-scheduler';

import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';

export const PROJECT_AUTOMATION_GUARDS_FILENAME = 'project-automation-guards.json';
const MAX_GUARD_FILE_BYTES = 256 * 1024;
const GUARD_LOCK_WAIT_MS = 12_000;

export interface ProjectAutomationGuardStateConfig {
  filePath: () => string;
  scopeKey?: () => string;
}

export interface ProjectAutomationGuardEntry {
  pendingDelete?: string[];
  restoreBlocked?: string[];
}

interface ProjectAutomationGuardsFile {
  version: 1;
  projects: Record<string, ProjectAutomationGuardEntry>;
}

export type ProjectGuardReadResult =
  | { status: 'ready'; pendingDelete: Set<string>; restoreBlocked: Set<string> }
  | { status: 'unreadable' };

export type AllProjectGuardsReadResult =
  | { status: 'ready'; projects: Record<string, { pendingDelete: Set<string>; restoreBlocked: Set<string> }> }
  | { status: 'unreadable' };

export interface ProjectAutomationGuardStore {
  readProject(physicalDir: string): ProjectGuardReadResult;
  readAll(): AllProjectGuardsReadResult;
  addPendingDelete(physicalDir: string, configId: string, assertCurrent?: () => void): Promise<void>;
  addRestoreBlocked(physicalDir: string, configId: string, assertCurrent?: () => void): Promise<void>;
  clearConfig(physicalDir: string, configId: string): Promise<void>;
  clearPendingDeletes(physicalDir: string, configIds: Iterable<string>): Promise<void>;
  clearProject(physicalDir: string): Promise<void>;
}

interface ParsedFileResult {
  status: 'missing' | 'ready' | 'unreadable';
  projects: Record<string, { pendingDelete: Set<string>; restoreBlocked: Set<string> }>;
  recoveredFromBackup: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseIdArray(value: unknown): Set<string> | null {
  if (value === undefined) return new Set<string>();
  if (!Array.isArray(value)) return null;
  const out = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) return null;
    out.add(item);
  }
  return out;
}

function readBoundedUtf8(targetPath: string): 'missing' | 'unreadable' | { text: string } {
  try {
    const bytes = readBoundedFileNoFollowSync(targetPath, MAX_GUARD_FILE_BYTES);
    if (bytes === null) return 'unreadable';
    return { text: bytes.toString('utf8') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return 'missing';
    return 'unreadable';
  }
}

function normalizeProjectKey(physicalDir: string): string {
  return process.platform === 'win32' ? physicalDir.toLowerCase() : physicalDir;
}

function parseGuardsText(text: string): Record<string, { pendingDelete: Set<string>; restoreBlocked: Set<string> }> | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainRecord(raw)) return null;
  if (raw.version !== 1 || !isPlainRecord(raw.projects)) return null;
  const projects: Record<string, { pendingDelete: Set<string>; restoreBlocked: Set<string> }> = Object.create(null);
  for (const [dir, entry] of Object.entries(raw.projects)) {
    if (!dir || !isPlainRecord(entry)) return null;
    const pendingDelete = parseIdArray(entry.pendingDelete);
    const restoreBlocked = parseIdArray(entry.restoreBlocked);
    if (!pendingDelete || !restoreBlocked) return null;
    if (pendingDelete.size > 0 || restoreBlocked.size > 0) {
      const key = normalizeProjectKey(dir);
      const existing = projects[key];
      if (existing) {
        for (const id of pendingDelete) existing.pendingDelete.add(id);
        for (const id of restoreBlocked) existing.restoreBlocked.add(id);
      } else {
        projects[key] = { pendingDelete, restoreBlocked };
      }
    }
  }
  return projects;
}

function readGuardsFile(filePath: string): ParsedFileResult {
  const main = readBoundedUtf8(filePath);
  if (main === 'unreadable') {
    return { status: 'unreadable', projects: Object.create(null), recoveredFromBackup: false };
  }
  if (main === 'missing') {
    const backup = readBoundedUtf8(`${filePath}.bak`);
    if (backup === 'missing') {
      return { status: 'missing', projects: Object.create(null), recoveredFromBackup: false };
    }
    if (backup === 'unreadable') {
      return { status: 'unreadable', projects: Object.create(null), recoveredFromBackup: false };
    }
    const parsedBackup = parseGuardsText(backup.text);
    if (!parsedBackup) {
      return { status: 'unreadable', projects: Object.create(null), recoveredFromBackup: false };
    }
    return { status: 'ready', projects: parsedBackup, recoveredFromBackup: true };
  }
  const parsedMain = parseGuardsText(main.text);
  if (!parsedMain) {
    return { status: 'unreadable', projects: Object.create(null), recoveredFromBackup: false };
  }
  return { status: 'ready', projects: parsedMain, recoveredFromBackup: false };
}

function serializeProjects(
  projects: Record<string, { pendingDelete: Set<string>; restoreBlocked: Set<string> }>,
): ProjectAutomationGuardsFile | null {
  const out: Record<string, ProjectAutomationGuardEntry> = {};
  for (const dir of Object.keys(projects).sort()) {
    const entry = projects[dir];
    if (!entry) continue;
    const pendingDelete = [...entry.pendingDelete].sort();
    const restoreBlocked = [...entry.restoreBlocked].sort();
    if (pendingDelete.length === 0 && restoreBlocked.length === 0) continue;
    out[dir] = {
      ...(pendingDelete.length > 0 ? { pendingDelete } : {}),
      ...(restoreBlocked.length > 0 ? { restoreBlocked } : {}),
    };
  }
  if (Object.keys(out).length === 0) return null;
  return { version: 1, projects: out };
}

function createGuardError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export function createProjectAutomationGuardStore(
  config?: ProjectAutomationGuardStateConfig,
): ProjectAutomationGuardStore {
  if (!config) {
    const memory = new Map<string, { pendingDelete: Set<string>; restoreBlocked: Set<string> }>();
    const getOrCreate = (dir: string) => {
      let entry = memory.get(dir);
      if (!entry) {
        entry = { pendingDelete: new Set<string>(), restoreBlocked: new Set<string>() };
        memory.set(dir, entry);
      }
      return entry;
    };
    const prune = (dir: string) => {
      const entry = memory.get(dir);
      if (entry && entry.pendingDelete.size === 0 && entry.restoreBlocked.size === 0) {
        memory.delete(dir);
      }
    };
    return {
      readProject(physicalDir) {
        const entry = memory.get(normalizeProjectKey(physicalDir));
        return {
          status: 'ready',
          pendingDelete: new Set(entry?.pendingDelete),
          restoreBlocked: new Set(entry?.restoreBlocked),
        };
      },
      readAll() {
        const projects: Record<string, { pendingDelete: Set<string>; restoreBlocked: Set<string> }> = Object.create(null);
        for (const [dir, entry] of memory.entries()) {
          projects[dir] = {
            pendingDelete: new Set(entry.pendingDelete),
            restoreBlocked: new Set(entry.restoreBlocked),
          };
        }
        return { status: 'ready', projects };
      },
      async addPendingDelete(physicalDir, configId, assertCurrent) {
        assertCurrent?.();
        getOrCreate(normalizeProjectKey(physicalDir)).pendingDelete.add(configId);
      },
      async addRestoreBlocked(physicalDir, configId, assertCurrent) {
        assertCurrent?.();
        getOrCreate(normalizeProjectKey(physicalDir)).restoreBlocked.add(configId);
      },
      async clearConfig(physicalDir, configId) {
        const key = normalizeProjectKey(physicalDir);
        const entry = memory.get(key);
        if (!entry) return;
        entry.pendingDelete.delete(configId);
        entry.restoreBlocked.delete(configId);
        prune(key);
      },
      async clearPendingDeletes(physicalDir, configIds) {
        const key = normalizeProjectKey(physicalDir);
        const entry = memory.get(key);
        if (!entry) return;
        for (const id of configIds) entry.pendingDelete.delete(id);
        prune(key);
      },
      async clearProject(physicalDir) {
        memory.delete(normalizeProjectKey(physicalDir));
      },
    };
  }

  async function mutate(
    physicalDir: string,
    updater: (entry: { pendingDelete: Set<string>; restoreBlocked: Set<string> }) => boolean,
    assertCurrent?: () => void,
  ): Promise<void> {
    assertCurrent?.();
    const projectKey = normalizeProjectKey(physicalDir);
    const file = config!.filePath();
    const scope = config!.scopeKey?.();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await withCrossProcessLock(
      `${file}.lock`,
      { label: 'project-automation-guards', waitMs: GUARD_LOCK_WAIT_MS },
      async (lock) => {
        if (!lock.held) {
          throw createGuardError('PROJECT_AUTOMATION_GUARDS_BUSY', 'Project automation guard file is busy');
        }
        if (config!.filePath() !== file || config!.scopeKey?.() !== scope) {
          throw createGuardError('PROJECT_AUTOMATION_GUARDS_SCOPE_CHANGED', 'Owner scope changed while updating project automation guards');
        }
        assertCurrent?.();
        const current = readGuardsFile(file);
        if (current.status === 'unreadable') {
          throw createGuardError('PROJECT_AUTOMATION_GUARDS_UNREADABLE', 'Project automation guard file is unreadable');
        }
        const entry = current.projects[projectKey] ?? {
          pendingDelete: new Set<string>(),
          restoreBlocked: new Set<string>(),
        };
        const changed = updater(entry);
        if (!changed && !current.recoveredFromBackup) return;
        if (entry.pendingDelete.size > 0 || entry.restoreBlocked.size > 0) {
          current.projects[projectKey] = entry;
        } else {
          delete current.projects[projectKey];
        }
        const nextFile = serializeProjects(current.projects);
        const serialized = nextFile ? `${JSON.stringify(nextFile, null, 2)}\n` : null;
        if (serialized !== null && Buffer.byteLength(serialized, 'utf8') > MAX_GUARD_FILE_BYTES) {
          throw createGuardError('PROJECT_AUTOMATION_GUARDS_TOO_LARGE', `Project automation guard file exceeds ${MAX_GUARD_FILE_BYTES} byte limit`);
        }
        assertCurrent?.();
        if (serialized === null) {
          fs.rmSync(file, { force: true, maxRetries: 3, retryDelay: 20 });
          fs.rmSync(`${file}.bak`, { force: true, maxRetries: 3, retryDelay: 20 });
          return;
        }
        atomicWriteFileSync(file, serialized, { preserveExistingBackup: current.recoveredFromBackup });
      },
    );
  }

  return {
    readProject(physicalDir) {
      const current = readGuardsFile(config.filePath());
      if (current.status === 'unreadable') return { status: 'unreadable' };
      const entry = current.projects[normalizeProjectKey(physicalDir)];
      return {
        status: 'ready',
        pendingDelete: new Set(entry?.pendingDelete),
        restoreBlocked: new Set(entry?.restoreBlocked),
      };
    },
    readAll() {
      const current = readGuardsFile(config.filePath());
      if (current.status === 'unreadable') return { status: 'unreadable' };
      const projects: Record<string, { pendingDelete: Set<string>; restoreBlocked: Set<string> }> = Object.create(null);
      for (const [dir, entry] of Object.entries(current.projects)) {
        projects[dir] = {
          pendingDelete: new Set(entry.pendingDelete),
          restoreBlocked: new Set(entry.restoreBlocked),
        };
      }
      return { status: 'ready', projects };
    },
    async addPendingDelete(physicalDir, configId, assertCurrent) {
      await mutate(physicalDir, (entry) => {
        if (entry.pendingDelete.has(configId)) return false;
        entry.pendingDelete.add(configId);
        return true;
      }, assertCurrent);
    },
    async addRestoreBlocked(physicalDir, configId, assertCurrent) {
      await mutate(physicalDir, (entry) => {
        if (entry.restoreBlocked.has(configId)) return false;
        entry.restoreBlocked.add(configId);
        return true;
      }, assertCurrent);
    },
    async clearConfig(physicalDir, configId) {
      // Fast path when no file exists and no guard is recorded: avoid creating a lock file unnecessarily.
      const quick = readGuardsFile(config.filePath());
      if (quick.status === 'missing') return;
      const key = normalizeProjectKey(physicalDir);
      if (quick.status === 'ready' && !quick.recoveredFromBackup) {
        const entry = quick.projects[key];
        if (!entry || (!entry.pendingDelete.has(configId) && !entry.restoreBlocked.has(configId))) return;
      }
      await mutate(physicalDir, (entry) => {
        const removedDelete = entry.pendingDelete.delete(configId);
        const removedBlock = entry.restoreBlocked.delete(configId);
        return removedDelete || removedBlock;
      });
    },
    async clearPendingDeletes(physicalDir, configIds) {
      const ids = [...configIds];
      if (ids.length === 0) return;
      await mutate(physicalDir, (entry) => {
        let changed = false;
        for (const id of ids) {
          if (entry.pendingDelete.delete(id)) changed = true;
        }
        return changed;
      });
    },
    async clearProject(physicalDir) {
      const quick = readGuardsFile(config.filePath());
      if (quick.status === 'missing') return;
      if (quick.status === 'ready' && !quick.recoveredFromBackup && !quick.projects[normalizeProjectKey(physicalDir)]) return;
      await mutate(physicalDir, (entry) => {
        if (entry.pendingDelete.size === 0 && entry.restoreBlocked.size === 0) return false;
        entry.pendingDelete.clear();
        entry.restoreBlocked.clear();
        return true;
      });
    },
  };
}

async function resolvePhysicalDir(workingDir: string): Promise<string> {
  let physical: string;
  try {
    physical = await fsp.realpath(workingDir);
  } catch {
    physical = path.resolve(workingDir);
  }
  return process.platform === 'win32' ? physical.toLowerCase() : physical;
}

export type ProjectAutomationDispatchBlockReason = 'pending-delete' | 'restore-blocked' | 'unreadable';

/** Base retry delay when the guard file is temporarily unreadable (escalates in Scheduler). */
export const PROJECT_AUTOMATION_GUARD_UNREADABLE_RETRY_MS = 30_000;

/**
 * Enforces persisted project automation guards (`pendingDelete` / `restoreBlocked`) right before
 * dispatch so a schedule whose guard was persisted before `scheduler.pause` completed (or by
 * another process) can never fire before startup reconcile runs.
 * Fails closed if the guard file is temporarily unreadable using Scheduler defer/retry semantics
 * so an unguarded one-shot schedule is never consumed and expired before the file recovers.
 */
export function withProjectAutomationGuard(
  runner: ScheduleRunner,
  guardStore: ProjectAutomationGuardStore,
  onBlocked?: (
    schedule: Schedule,
    reason: ProjectAutomationDispatchBlockReason,
    runId: string,
  ) => void | Promise<void>,
): ScheduleRunner {
  return {
    fire: async (schedule, ctx) => {
      if (schedule.source === 'project' && schedule.workingDir && schedule.projectConfigId) {
        const physicalDir = await resolvePhysicalDir(schedule.workingDir);
        const state = guardStore.readProject(physicalDir);
        if (state.status === 'unreadable') {
          await onBlocked?.(schedule, 'unreadable', ctx.runId);
          return {
            sessionId: '',
            deferred: true,
            deferRetryMs: PROJECT_AUTOMATION_GUARD_UNREADABLE_RETRY_MS,
            deferReason: 'project-automation-guards-unreadable',
            resultText: 'Deferred: project automation guard state is unreadable',
          };
        }
        if (state.pendingDelete.has(schedule.projectConfigId)) {
          await onBlocked?.(schedule, 'pending-delete', ctx.runId);
          return { sessionId: '', skipped: true, resultText: 'Skipped: this automation is pending deletion' };
        }
        if (state.restoreBlocked.has(schedule.projectConfigId)) {
          await onBlocked?.(schedule, 'restore-blocked', ctx.runId);
          return { sessionId: '', skipped: true, resultText: 'Skipped: this automation could not be restored' };
        }
      }
      return runner.fire(schedule, ctx);
    },
  };
}
