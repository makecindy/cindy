import { realpathSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { getCurrentDbClientSnapshot, getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import type { Maker } from '@cindy/maker-core';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { isLibrarySlotRevoked, readVerifiedRevokedLibrarySlotsSync } from '../../../desktop/src/main/cindy-brain/libraryGrantRevocationCore.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { readSessionWorkingDirFromDb } from '../../../desktop/src/main/maker-host/session-storage.js';
import { createTaskWritableDirsUpdater } from '../../../desktop/src/main/projectDirectoryRuntime.js';
import { extraDirsForRuntime, isLibraryExtraDirSlot, libraryRootForRuntime, replaceUserExtraDirs, validateExtraDirs, validateSessionDirectoryGrants, excludeDirectoryGrantConflictsWithSlots } from '../../../desktop/src/main/maker-ipc/extraDirsValidator.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { applyRemoteDirectoryGrantUpdate } from '../../../desktop/src/main/maker-ipc/remoteDirectoryGrantUpdate.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

import { captureSessionControlLease, type SessionControlAdmission } from '../agent/session-control-admission.js';

function createLibraryRevocationVerifier(
  capturedDbOwner: ReturnType<typeof getCurrentDbClientSnapshot>,
  admissionProfile: string | undefined,
) {
  function resolveOwnerScope() {
    const currentDbOwner = getCurrentDbClientSnapshot();
    if (!capturedDbOwner || !currentDbOwner || !currentDbOwner.userId || currentDbOwner !== capturedDbOwner) {
      throwIpcError('PRECONDITION_FAILED', 'Library revocation owner context is unavailable');
    }
    let realUserDataDir: string;
    try {
      realUserDataDir = realpathSync.native(getUserDataDir());
    } catch {
      throwIpcError('PRECONDITION_FAILED', 'Library revocation profile directory is unavailable');
    }
    if (admissionProfile !== undefined) {
      let realAdmissionProfile: string;
      try {
        realAdmissionProfile = realpathSync.native(admissionProfile);
      } catch {
        throwIpcError('PRECONDITION_FAILED', 'Library revocation admission profile is unavailable');
      }
      if (realAdmissionProfile !== realUserDataDir) {
        throwIpcError('PRECONDITION_FAILED', 'Library revocation admission profile mismatch');
      }
    }
    return {
      ownerBaseDir: ownerScopedPath(realUserDataDir, currentDbOwner.userId),
      ownerId: currentDbOwner.userId,
      profileDir: realUserDataDir,
    };
  }

  function readVerifiedSlots() {
    const { ownerBaseDir, ownerId, profileDir } = resolveOwnerScope();
    const result = readVerifiedRevokedLibrarySlotsSync(ownerBaseDir, ownerId, profileDir);
    if (result.kind === 'unverified') {
      throwIpcError('PRECONDITION_FAILED', 'Library revocation state cannot be verified');
    }
    return result;
  }

  function filterCommittedExtraDirs(rawExtraDirs: readonly string[]): { dirs: string[]; removedRevoked: boolean } {
    if (!rawExtraDirs.some(isLibraryExtraDirSlot)) {
      return { dirs: [...rawExtraDirs], removedRevoked: false };
    }
    const result = readVerifiedSlots();
    if (result.kind === 'none') {
      return { dirs: [...rawExtraDirs], removedRevoked: false };
    }
    const filtered = rawExtraDirs.filter(dir => !isLibrarySlotRevoked(dir, result.slots));
    return { dirs: filtered, removedRevoked: filtered.length !== rawExtraDirs.length };
  }

  function assertExtraDirsAllowed(dirs: readonly string[], requireProof = false): void {
    if (!requireProof && !dirs.some(isLibraryExtraDirSlot)) return;
    const result = readVerifiedSlots();
    if (result.kind === 'slots' && dirs.some(dir => isLibrarySlotRevoked(dir, result.slots))) {
      throwIpcError('PRECONDITION_FAILED', 'Library directory grant has been revoked');
    }
  }

  return { filterCommittedExtraDirs, assertExtraDirsAllowed };
}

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
    const revocations = createLibraryRevocationVerifier(dbOwner, ports.admission?.profile);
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
      const committed = await readCommitted(sessionId);
      assertWriteAllowed();
      const rawHadLibrarySlot = committed.extraDirs.some(isLibraryExtraDirSlot);
      const verified = revocations.filterCommittedExtraDirs(committed.extraDirs);
      const persisted = verified.dirs;
      const runtime = {
        setExtraDirs: async (dirs: string[], options?: { rollback: true }) => {
          const assertDirsAllowed = () => {
            assertWriteAllowed();
            revocations.assertExtraDirsAllowed(dirs, rawHadLibrarySlot);
          };
          assertDirsAllowed();
          if (!session) return;
          const roots = extraDirsForRuntime(dirs);
          const library = libraryRootForRuntime(dirs);
          return session.setExtraDirs(roots, library, undefined, { ...options, assertCurrent: assertDirsAllowed });
        },
        setWritableDirs: session ? createTaskWritableDirsUpdater(session) : async () => {},
      };
      const dirs = replaceUserExtraDirs(requestedDirs, persisted);
      const result = await applyRemoteDirectoryGrantUpdate('extraDirs', dirs, runtime, {
        assertWriteAllowed,
        validate: dirs => validateExtraDirs(dirs, workDir),
        readExtraDirs: async () => persisted,
        readWritableDirs: async () => committed.writableDirs,
        excludeConflicts: excludeDirectoryGrantConflictsWithSlots,
        persist: patch => {
          const assertCommitAllowed = () => {
            assertWriteAllowed();
            revocations.assertExtraDirsAllowed(patch.extraDirs ?? persisted, rawHadLibrarySlot);
          };
          return ports.persistSessionFields(sessionId, patch, assertCommitAllowed);
        },
        terminate: async () => {
          if (session) await ports.getMaker()?.closeSessionIfCurrent(session, 'runtime-refresh');
        },
      });
      if (verified.removedRevoked && !result.changed) {
        const assertCleanCommit = () => {
          assertWriteAllowed();
          revocations.assertExtraDirsAllowed(result.dirs, true);
        };
        assertCleanCommit();
        try {
          await ports.persistSessionFields(sessionId, { extraDirs: result.dirs }, assertCleanCommit);
        } catch (error) {
          if (session) await ports.getMaker()?.closeSessionIfCurrent(session, 'runtime-refresh');
          throw error;
        }
      }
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
    const dbOwner = getCurrentDbClientSnapshot();
    const checkLease = captureSessionControlLease(ports.admission);
    const authority = ports.capture(sessionId);
    const revocations = createLibraryRevocationVerifier(dbOwner, ports.admission?.profile);
    const check = () => { checkLease(); authority.assertCurrent(); };
    const desired = [...requested];
    check();
    return withSendToSessionLock(sessionId, async () => {
      check();
      const previous = await ports.readCommitted(sessionId);
      check();
      const rawHadLibrarySlot = previous.extraDirs.some(isLibraryExtraDirSlot);
      const effectiveExtraDirs = revocations.filterCommittedExtraDirs(previous.extraDirs).dirs;
      const assertExtraProof = () => revocations.assertExtraDirsAllowed(effectiveExtraDirs, rawHadLibrarySlot);
      const allowed = (dirs: string[]) => () => {
        check();
        assertExtraProof();
        authority.assertDirectories(dirs);
      };
      return applyRemoteDirectoryGrantUpdate('writableDirs', desired, {
        setExtraDirs: async () => { throw new Error('Unexpected extra directory update'); },
        setWritableDirs: dirs => {
          const beforeMutation = allowed(dirs);
          beforeMutation();
          return authority.apply(dirs, beforeMutation);
        },
      }, {
        assertWriteAllowed: () => { check(); assertExtraProof(); },
        validate: dirs => validateSessionDirectoryGrants('writableDirs', dirs, authority.workingDir),
        readExtraDirs: async () => effectiveExtraDirs,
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
