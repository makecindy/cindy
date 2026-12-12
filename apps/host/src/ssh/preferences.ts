import {
  normalizeAgentProxyInput, readSshHostPrefsSnapshot, SshHostPrefsConflictError,
  type SshHostPref, type SshHostPrefsPatch,
} from '../../../desktop/src/main/remote-ssh/sshHostPrefsCore.js';
import { createIpcError, isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { captureReplyIdentity } from '../assembly/reply-scope.js';
import { checkSshDirectoryLocation, SshDirectoryWriteUnavailableError, withSshDirectoryWriteLease } from './directory-write-lease.js';
import { captureHostSshReplyIdentity, createHostSshAdmission, type HostSshTrustPorts } from './host-key-store.js';
import type { createHostSshPool } from './pool.js';

export interface SshPreferencePorts extends HostSshTrustPorts {
  homeDir: string;
  accountInfo?: Parameters<typeof withSshDirectoryWriteLease>[0]['accountInfo'];
  pool: Pick<ReturnType<typeof createHostSshPool>, 'capturePreferenceTarget'>;
  authorization(): object | null;
  captureLaunchFence: NonNullable<Parameters<typeof withSshDirectoryWriteLease>[0]['captureLaunchFence']>;
  prepareNotification(id: string): (() => void) | Promise<() => void>;
}

const quiet = { warn() {} };

export function createHostSshPreferences(ports: SshPreferencePorts) {
  const captureAdmission = createHostSshAdmission(ports);
  const captureReplyScope = () => captureReplyIdentity(() => ports.db(), () => ports.authorization());
  const captureOwnerScope = () => {
    const assertOwner = captureHostSshReplyIdentity(ports);
    const isCurrent = captureReplyScope();
    if (!ports.authorization()) throw createIpcError('PERMISSION_DENIED', 'SSH preference writing is unavailable');
    return () => {
      assertOwner();
      if (!isCurrent()) throw createIpcError('OWNER_CHANGED', 'SSH preference authorization changed');
    };
  };

  const readSnapshot = (location: Awaited<ReturnType<typeof checkSshDirectoryLocation>>) => {
    location.assertCurrent();
    const snapshot = readSshHostPrefsSnapshot(ports.profileDir, quiet, true);
    location.assertCurrent();
    return snapshot;
  };

  async function save(id: string, patch: SshHostPrefsPatch, signal: AbortSignal) {
    const assertOwner = captureOwnerScope();
    const assertAdmission = captureAdmission();
    const assertWritable = () => {
      signal.throwIfAborted();
      assertOwner();
      assertAdmission();
    };
    assertWritable();
    let saved: SshHostPref;
    try {
      const assertTarget = await ports.pool.capturePreferenceTarget(id);
      const assertBeforeCommit = () => {
        assertWritable();
        assertTarget();
      };
      assertBeforeCommit();
      const location = await checkSshDirectoryLocation(ports);
      assertBeforeCommit();
      const { revision } = readSnapshot(location);
      const prefs = await location.withWriteLease(assertBeforeCommit, lease => lease.commitPreferences({ type: 'patch', hostId: id, patch }, quiet, revision));
      saved = prefs[id]!;
    } catch (error) {
      if (isIpcError(error) || signal.aborted) throw error;
      if (error instanceof SshDirectoryWriteUnavailableError || error instanceof SshHostPrefsConflictError
          || (error as NodeJS.ErrnoException).code === 'EBUSY') {
        throw createIpcError('PRECONDITION_FAILED', 'SSH preferences could not be saved; reload before editing');
      }
      throw createIpcError('PRECONDITION_FAILED', 'Cannot verify the SSH preferences file');
    }
    try {
      assertOwner();
      const publish = await ports.prepareNotification(id);
      assertOwner();
      publish();
    } catch { }
    return saved;
  }

  return {
    captureReplyScope,
    async read(id: string) {
      const assertOwner = captureOwnerScope();
      const assertTarget = await ports.pool.capturePreferenceTarget(id);
      assertOwner();
      assertTarget();
      try {
        const location = await checkSshDirectoryLocation(ports);
        assertOwner();
        assertTarget();
        return readSnapshot(location).prefs[id] ?? { autoConnect: false };
      } catch (error) {
        if (error instanceof SshDirectoryWriteUnavailableError) {
          throw createIpcError('PRECONDITION_FAILED', 'Cannot verify the SSH preferences location');
        }
        throw error;
      }
    },
    async setAutoConnect(id: string, autoConnect: boolean, signal: AbortSignal) {
      const saved = await save(id, { autoConnect }, signal);
      return { ok: true as const, autoConnect: saved.autoConnect };
    },
    update(id: string, input: { displayName?: string; agentProxy?: unknown }, signal: AbortSignal) {
      const { displayName } = input;
      const agentProxy = normalizeAgentProxyInput(input.agentProxy);
      if (displayName === undefined && agentProxy === undefined) {
        throw createIpcError('INVALID_PARAMS', 'Specify an SSH preference to update');
      }
      return save(id, { displayName, agentProxy }, signal);
    },
  };
}
