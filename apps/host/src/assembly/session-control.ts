import { eq } from 'drizzle-orm';
import { getCurrentDbClientSnapshot, getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import type { Maker } from '@cindy/maker-core';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { readSessionExtraDirsFromDb, readSessionWritableDirsFromDb, readSessionWorkingDirFromDb } from '../../../desktop/src/main/maker-host/session-storage.js';
import { createTaskWritableDirsUpdater } from '../../../desktop/src/main/projectDirectoryRuntime.js';
import { extraDirsForRuntime, libraryRootForRuntime, replaceUserExtraDirs, validateExtraDirs, validateSessionDirectoryGrants, excludeDirectoryGrantConflictsWithSlots } from '../../../desktop/src/main/maker-ipc/extraDirsValidator.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { applyRemoteDirectoryGrantUpdate } from '../../../desktop/src/main/maker-ipc/remoteDirectoryGrantUpdate.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

import { captureSessionControlLease, type SessionControlAdmission } from '../agent/session-control-admission.js';

async function readCommittedDirectoryGrants(id: string) {
  const [row] = await getDbClient().drizzle.select({ extraDirs: sessions.extraDirs, writableDirs: sessions.writableDirs })
    .from(sessions).where(eq(sessions.id, id)).limit(1);
  if (!row) throwIpcError('NOT_FOUND', 'Session does not exist');
  function decode(raw: string): string[] {
    try {
      const value: unknown = JSON.parse(raw);
      if (Array.isArray(value) && value.every(dir => typeof dir === 'string')) return value;
    } catch { }
    throwIpcError('PRECONDITION_FAILED', 'Committed directory grants are unavailable');
  }
  return { extraDirs: decode(row.extraDirs), writableDirs: decode(row.writableDirs) };
}

interface DirectoryPorts {
  getMaker(): Maker | null | undefined;
  profileHoldReason(): string | null;
  profileHoldGeneration(): number;
  persistSessionFields(id: string, patch: { extraDirs?: string[]; writableDirs?: string[] }, beforeCommit?: () => void): Promise<void>;
  admission?: SessionControlAdmission;
  captureWritableGrant?(sessionId: string): WritableGrantAuthority;
  readCommitted?(sessionId: string): ReturnType<typeof readCommittedDirectoryGrants>;
}

export function createLegacyHostExtraDirs(ports: Omit<DirectoryPorts, 'admission' | 'captureWritableGrant'>) {
  return extraDirsUpdater(ports, () => undefined);
}

export function createHostSessionDirectories(ports: DirectoryPorts) {
  const setExtraDirs = extraDirsUpdater(ports, () => captureSessionControlLease(ports.admission));
  const setWritableDirs = ports.captureWritableGrant
    ? createHostWritableDirectoryControl({ admission: ports.admission, capture: ports.captureWritableGrant,
        readCommitted: ports.readCommitted ?? readCommittedDirectoryGrants })
    : undefined;
  return { setExtraDirs, setWritableDirs };
}

function extraDirsUpdater(ports: DirectoryPorts, captureWriter: () => (() => void) | undefined) {
  const readCommitted = ports.readCommitted ?? readCommittedDirectoryGrants;
  return async function setExtraDirs(sessionId: string, requestedDirs: string[]): Promise<string[] | void> {
    const owner = activeOwnerScopeKey();
    const dbOwner = getCurrentDbClientSnapshot();
    const generation = ports.profileHoldGeneration();
    const assertAdmission = captureWriter();
    const assertWriteAllowed = () => {
      assertAdmission?.();
      if ((assertAdmission && (!dbOwner || getCurrentDbClientSnapshot() !== dbOwner))
          || owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
        throwIpcError('PRECONDITION_FAILED', 'Host account changed');
      }
      const held = ports.profileHoldReason();
      if (held || generation !== ports.profileHoldGeneration()) {
        throwIpcError('PRECONDITION_FAILED', held ?? 'Host profile ownership changed');
      }
    };
    assertWriteAllowed();
    return withSendToSessionLock(sessionId, async () => {
      assertWriteAllowed();
      const session = ports.getMaker()?.getSession(sessionId);
      if (session && !session.capabilities.extraDirs.supported) return;
      const workDir = session?.workDir || await readSessionWorkingDirFromDb(sessionId);
      const runtime = session
        ? {
            setExtraDirs: (dirs: string[], options?: { rollback: true }) => {
              const roots = extraDirsForRuntime(dirs);
              const library = libraryRootForRuntime(dirs);
              if (!assertAdmission) return session.setExtraDirs(roots, library);
              assertWriteAllowed();
              return session.setExtraDirs(roots, library, undefined, { ...options, assertCurrent: assertWriteAllowed });
            },
            setWritableDirs: createTaskWritableDirsUpdater(session),
          }
        : { setExtraDirs: async () => {}, setWritableDirs: async () => {} };
      const committed = assertAdmission && await readCommitted(sessionId);
      const persisted = committed?.extraDirs ?? await readSessionExtraDirsFromDb(sessionId);
      const dirs = replaceUserExtraDirs(requestedDirs, persisted);
      const result = await applyRemoteDirectoryGrantUpdate('extraDirs', dirs, runtime, {
        assertWriteAllowed,
        validate: dirs => validateExtraDirs(dirs, workDir),
        readExtraDirs: async () => persisted,
        readWritableDirs: async () => committed?.writableDirs ?? readSessionWritableDirsFromDb(sessionId),
        excludeConflicts: excludeDirectoryGrantConflictsWithSlots,
        persist: patch => ports.persistSessionFields(sessionId, patch, assertAdmission && assertWriteAllowed),
        terminate: async () => {
          if (session) await ports.getMaker()?.closeSessionIfCurrent(session, 'runtime-refresh');
        },
      });
      return result.dirs;
    });
  };
}

interface WritableGrantAuthority {
  assertCurrent(): void;
  assertDirectories(dirs: readonly string[]): void;
  workingDir: string | undefined;
  apply(dirs: string[], beforeMutation: () => void): Promise<void>;
  persist(dirs: string[], beforeCommit: () => void): Promise<void>;
  terminate(): Promise<unknown>;
}

function createHostWritableDirectoryControl(ports: {
  admission?: SessionControlAdmission;
  capture(sessionId: string): WritableGrantAuthority;
  readCommitted: typeof readCommittedDirectoryGrants;
}) {
  return async (sessionId: string, requested: readonly string[]) => {
    const checkLease = captureSessionControlLease(ports.admission);
    const authority = ports.capture(sessionId);
    const check = () => { checkLease(); authority.assertCurrent(); };
    const allowed = (dirs: string[]) => () => { check(); authority.assertDirectories(dirs); };
    const desired = [...requested];
    check();
    return withSendToSessionLock(sessionId, async () => {
      check();
      const previous = await ports.readCommitted(sessionId);
      check();
      return applyRemoteDirectoryGrantUpdate('writableDirs', desired, {
        setExtraDirs: async () => { throw new Error('Unexpected extra directory update'); },
        setWritableDirs: dirs => {
          const beforeMutation = allowed(dirs);
          beforeMutation();
          return authority.apply(dirs, beforeMutation);
        },
      }, {
        assertWriteAllowed: check,
        validate: dirs => validateSessionDirectoryGrants('writableDirs', dirs, authority.workingDir),
        readExtraDirs: async () => previous.extraDirs,
        readWritableDirs: async () => previous.writableDirs,
        excludeConflicts: async (candidates, blocked) => {
          const accepted = await excludeDirectoryGrantConflictsWithSlots(candidates, blocked);
          allowed(accepted)();
          return accepted;
        },
        persist: patch => {
          const dirs = patch.writableDirs!;
          const beforeCommit = allowed(dirs);
          beforeCommit();
          return authority.persist(dirs, beforeCommit);
        },
        terminate: () => authority.terminate(),
      });
    });
  };
}
