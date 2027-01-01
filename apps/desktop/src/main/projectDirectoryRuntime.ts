import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  validateProjectDirectoriesForRuntime,
  type SkippedProjectDirectory,
} from './projectDirectoryValidation.js';
import { sessionTaskProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { eq } from 'drizzle-orm';
import { LIBRARY_READ_ROOT, LOCAL_AGENT_CLIENT, type CreateSessionOptions, type Session } from '@cindy/maker-core';
import { resolveProjectDirectories } from '@cindy/maker-shared/project-alias-sync';
import { getDbClient } from './localDb/client/current.js';
import { sessions } from './localDb/schema.js';
import { readProjectDirectories } from './projectDirectoryStore.js';
import { getActiveDataOwnerPushStamp, getDataOwnerLifetime, isAppSessionBoundaryPending } from './appSessionState.js';
import {
  libraryRootFromSlot,
  libraryRootForRuntime,
  directoryGrantsForRuntime,
  excludeDirectoryGrantConflictsWithSlots,
} from './maker-ipc/extraDirsValidator.js';
import { createLogger } from './logger.js';
import { throwIpcError } from './utils/ipcValidate.js';

type LocalTurnWrites = { activeDirs: string[]; projectDirs: Set<string> };
type DroppedLegacyWriteDiagnostic = { dir: string; code: string };
const log = createLogger('project-directories');
const inheritedStartOwners = new WeakMap<Readonly<CreateSessionOptions>, number>();
const inheritedSessions = new WeakMap<Session, LocalTurnWrites | null>();
const reportedSkippedBySession = new WeakMap<Session, string>();
const reportedDroppedLegacyWritesBySession = new WeakMap<Session, string>();

function maskDirectoryPath(dir: string): string {
  const sep = dir.includes('\\') ? '\\' : '/';
  const parts = dir.split(sep).filter((segment) => segment.length > 0);
  if (parts.length <= 2) return dir;
  return `...${sep}${parts.slice(-2).join(sep)}`;
}

function skippedDirectoriesSignature(skipped: readonly SkippedProjectDirectory[]): string {
  return skipped
    .map((item) => `${item.access}:${item.code}:${item.path}`)
    .sort()
    .join('\0');
}

function summarizeSkippedDirectories(skipped: readonly SkippedProjectDirectory[]) {
  return skipped.map((item) => ({
    path: maskDirectoryPath(item.path),
    access: item.access,
    code: item.code,
  }));
}

function controlledLegacyWriteErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(code)) return code;
  }
  return 'UNKNOWN';
}

function droppedLegacyWritesSignature(dropped: readonly DroppedLegacyWriteDiagnostic[]): string {
  return dropped
    .map((item) => `${item.code}:${item.dir}`)
    .sort()
    .join('\0');
}

function summarizeDroppedLegacyWriteCodes(dropped: readonly DroppedLegacyWriteDiagnostic[]): string[] {
  return [...new Set(dropped.map((item) => item.code))].sort();
}

export function createTaskWritableDirsUpdater(session: Session) {
  let turn: LocalTurnWrites | null | undefined;
  let beforeEdit: string[] = [];
  return async (dirs: string[]) => {
    const current = inheritedSessions.get(session);
    if (!current) return session.setWritableDirs(dirs);
    if (turn !== current) {
      turn = current;
      beforeEdit = current.activeDirs;
    }
    const retained = beforeEdit.filter(dir => current.projectDirs.has(dir) || dirs.includes(dir));
    await session.setWritableDirs(retained);
    current.activeDirs = retained;
  };
}

const parseLegacy = (raw: string | null) => {
  try {
    const parsed: unknown = JSON.parse(raw ?? '[]');
    return Array.isArray(parsed) &&
      parsed.every((value): value is string => typeof value === 'string')
      ? parsed
      : [];
  } catch {
    return [];
  }
};

const resumeRole = (start: Readonly<CreateSessionOptions>) => {
  const role = start.vendorOptions?.orcaRole;
  return role === 'worker' || role === 'lead' ? role : null;
};

async function resolveSessionDirectories(sessionId: string, inherited: boolean, start?: CreateSessionOptions) {
  const owner = getActiveDataOwnerPushStamp();
  const [row] = await getDbClient()
    .drizzle.select({
      orcaRole: sessions.orcaRole,
      sdkSessionId: sessions.sdkSessionId,
      agentDeviceId: sessions.agentDeviceId,
      projectDir: sessions.projectDir,
      workingDir: sessions.workingDir,
      remoteHostId: sessions.remoteHostId,
      workspaceKind: sessions.workspaceKind,
      source: sessions.source,
      extraDirs: sessions.extraDirs,
      writableDirs: sessions.writableDirs,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!row || row.source === 'review') return;
  if (start && (row.remoteHostId || row.agentDeviceId || (row.orcaRole ?? null) !== resumeRole(start)
    || row.sdkSessionId !== start.resumeSessionId || row.workingDir !== start.workingDir)) return;
  if (row.workspaceKind !== 'project' && !inherited) return;
  const directory = sessionTaskProjectDirectory(row);
  if (!directory && !inherited) return;
  const key = row.remoteHostId
    ? `remote:${encodeURIComponent(row.remoteHostId)}:${directory}`
    : `local:${directory}`;
  const defaults = directory
    ? resolveProjectDirectories(
        { aliases: [], platform: process.platform, directories: readProjectDirectories() },
        key,
      )
    : undefined;
  if (!defaults && !inherited) return;
  const { directories: projectDefaults, skipped: skippedProjectDefaults } =
    await validateProjectDirectoriesForRuntime(
      key,
      row.workspaceKind === 'project' ? (defaults ?? []) : [],
    );
  const legacyRead = parseLegacy(row.extraDirs);
  const legacyWrite = parseLegacy(row.writableDirs);
  if (start && (!isDeepStrictEqual(directoryGrantsForRuntime(legacyRead).extraDirs, start.extraDirs ?? [])
    || libraryRootForRuntime(legacyRead) !== (start[LIBRARY_READ_ROOT] ?? null)
    || !isDeepStrictEqual(legacyWrite, start.writableDirs ?? []))) return;
  const read = [
    ...new Set([
      ...legacyRead,
      ...projectDefaults.filter((item) => item.access === 'read').map((item) => item.path),
    ]),
  ];
  const skippedReadPaths = skippedProjectDefaults
    .filter((item) => item.access === 'read')
    .map((item) => item.path);
  const blockedForWrite = skippedReadPaths.length
    ? [...new Set([...read, ...skippedReadPaths])]
    : read;
  const projectWrites = new Set(projectDefaults.filter(item => item.access === 'write').map(item => item.path));
  const droppedLegacyWriteErrors: DroppedLegacyWriteDiagnostic[] = [];
  const localLegacyWrite = !row.remoteHostId && skippedReadPaths.length
    ? (
        await Promise.all(
          [...new Set(legacyWrite)].map(async (dir) => {
            try {
              await fs.realpath(libraryRootFromSlot(dir));
              return dir;
            } catch (error) {
              const code = controlledLegacyWriteErrorCode(error);
              if (code !== 'ENOENT' && code !== 'ENOTDIR')
                droppedLegacyWriteErrors.push({ dir, code });
              return null;
            }
          }),
        )
      ).filter((dir): dir is string => dir !== null)
    : [...new Set(legacyWrite)];
  const write = row.remoteHostId
    ? [...new Set([...legacyWrite, ...projectWrites])].filter(
        (item) =>
          !blockedForWrite.some((blocked) => {
            const within = (parent: string, child: string) => {
              const relative = path.posix.relative(parent, child);
              return (
                !relative ||
                (relative !== '..' &&
                  !relative.startsWith('../') &&
                  !path.posix.isAbsolute(relative))
              );
            };
            return within(item, blocked) || within(blocked, item);
          }),
      )
    : await excludeDirectoryGrantConflictsWithSlots(localLegacyWrite, blockedForWrite, [...projectWrites]);
  const assertCurrent = () => {
    const current = getActiveDataOwnerPushStamp();
    if (
      isAppSessionBoundaryPending() ||
      current.dataOwnerId !== owner.dataOwnerId ||
      current.ownerGeneration !== owner.ownerGeneration
    )
      throwIpcError('PRECONDITION_FAILED', 'Project account changed');
  };
  return {
    row,
    read,
    write,
    projectDefaults,
    skippedProjectDefaults,
    droppedLegacyWriteErrors,
    projectWrites,
    assertCurrent,
  };
}

export async function prepareClaudeWorkerProjectDirectories(sessionId: string, start: CreateSessionOptions) {
  const role = start.vendorOptions?.orcaRole;
  if (start.agentKind !== 'claude-code' || !start.resumeSessionId
    || (role != null && role !== 'worker' && role !== 'lead')
    || start.remoteHostId || start.agentDeviceId || start.deviceHosted || start.reviewMode || start.readOnlyTools
    || start.imProjectQuery || start.botRuntimeProfile || start[LOCAL_AGENT_CLIENT]
    || start.vendorOptions?.forkSession || start.vendorOptions?.resumeSessionAt) return;
  const grants = await resolveSessionDirectories(sessionId, false, start);
  if (grants?.skippedProjectDefaults.length) {
    log.warn('Skipping missing project directories for session startup', {
      sessionId,
      remote: false,
      skippedCount: grants.skippedProjectDefaults.length,
      skipped: summarizeSkippedDirectories(grants.skippedProjectDefaults),
    });
  }
  if (grants?.droppedLegacyWriteErrors.length) {
    log.warn('Dropping unresolvable legacy writable directories for session startup', {
      sessionId,
      droppedCount: grants.droppedLegacyWriteErrors.length,
      codes: summarizeDroppedLegacyWriteCodes(grants.droppedLegacyWriteErrors),
    });
  }
  if (
    !grants ||
    (!grants.projectDefaults.length && isDeepStrictEqual(grants.write, start.writableDirs ?? []))
  )
    return;
  grants.assertCurrent();
  Object.assign(start, directoryGrantsForRuntime(grants.read), { writableDirs: grants.write });
  inheritedStartOwners.set(start, getDataOwnerLifetime());
}

export async function applyProjectDirectoriesForTurn(session: Session, start?: Readonly<CreateSessionOptions>): Promise<void> {
  if (session.imProjectQuery && !session.imProjectQuery.snapshot?.activated) return;
  const startOwner = start && inheritedStartOwners.get(start);
  if (startOwner !== undefined && (startOwner !== getDataOwnerLifetime() || isAppSessionBoundaryPending()))
    throwIpcError('PRECONDITION_FAILED', 'Project account changed');
  const grants = await resolveSessionDirectories(session.id, startOwner !== undefined || inheritedSessions.has(session));
  const startRole = start ? resumeRole(start) : null;
  if (startOwner !== undefined && (!grants || grants.row.remoteHostId || grants.row.agentDeviceId
    || (grants.row.orcaRole === 'worker') !== (startRole === 'worker')
    || grants.row.workingDir !== session.workDir))
    throwIpcError('PRECONDITION_FAILED', 'Project session changed');
  if (!grants) return;
  const {
    row,
    read,
    write,
    projectDefaults,
    skippedProjectDefaults,
    droppedLegacyWriteErrors,
    projectWrites,
    assertCurrent,
  } = grants;
  assertCurrent();
  if (skippedProjectDefaults.length > 0) {
    const signature = skippedDirectoriesSignature(skippedProjectDefaults);
    if (reportedSkippedBySession.get(session) !== signature) {
      reportedSkippedBySession.set(session, signature);
      log.warn('Skipping missing project directories for session turn', {
        sessionId: session.id,
        remote: Boolean(row.remoteHostId),
        skippedCount: skippedProjectDefaults.length,
        skipped: summarizeSkippedDirectories(skippedProjectDefaults),
      });
    }
  } else if (reportedSkippedBySession.delete(session)) {
    log.info('Previously missing project directories restored for session turn', {
      sessionId: session.id,
      remote: Boolean(row.remoteHostId),
    });
  }
  if (droppedLegacyWriteErrors.length > 0) {
    const signature = droppedLegacyWritesSignature(droppedLegacyWriteErrors);
    if (reportedDroppedLegacyWritesBySession.get(session) !== signature) {
      reportedDroppedLegacyWritesBySession.set(session, signature);
      log.warn('Dropping unresolvable legacy writable directories for session turn', {
        sessionId: session.id,
        droppedCount: droppedLegacyWriteErrors.length,
        codes: summarizeDroppedLegacyWriteCodes(droppedLegacyWriteErrors),
      });
    }
  } else if (reportedDroppedLegacyWritesBySession.delete(session)) {
    log.info('Previously unresolvable legacy writable directories recovered for session turn', {
      sessionId: session.id,
    });
  }
  const runtime = directoryGrantsForRuntime(read);
  if (session.capabilities.writableDirs?.supported)
    await session.setWritableDirs(write, row.remoteHostId ? {
      hostId: row.remoteHostId,
      directories: write.filter(dir => projectDefaults.some(item => item.access === 'write' && item.path === dir)),
    } : undefined);
  assertCurrent();
  if (session.capabilities.extraDirs.supported)
    await session.setExtraDirs(runtime.extraDirs, libraryRootForRuntime(read), row.remoteHostId ? {
      hostId: row.remoteHostId,
      directories: read.filter(dir => projectDefaults.some(item => item.access === 'read' && item.path === dir)),
    } : undefined);
  assertCurrent();
  inheritedSessions.set(
    session,
    !row.remoteHostId && (projectDefaults.length > 0 || skippedProjectDefaults.length > 0)
      ? {
          activeDirs: write,
          projectDirs: projectWrites,
        }
      : null,
  );
}
