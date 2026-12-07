import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createProfileHostKeyStore } from '../../../desktop/src/main/remote-ssh/profileHostKeyStore.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { holdError, type ProfileHold } from '../agent/profile-hold.js';

export interface HostSshTrustPorts {
  profileDir: string;
  owner(): HostIpcOwnerStamp;
  db(): { userId: string } | null;
  isOwnerBoundaryPending(): boolean;
  profileHold(): ProfileHold | null;
  holdGeneration(): number;
}

export function captureHostSshReplyIdentity(ports: HostSshTrustPorts) {
  const { dataOwnerId, ownerGeneration } = ports.owner();
  const db = ports.db();
  return () => {
    const current = ports.owner();
    if (
      ports.isOwnerBoundaryPending()
      || !dataOwnerId
      || db?.userId !== dataOwnerId
      || current.dataOwnerId !== dataOwnerId
      || current.ownerGeneration !== ownerGeneration
      || ports.db() !== db
    ) {
      throw createIpcError('OWNER_CHANGED', 'Active account changed');
    }
  };
}

/** Bind each operation to the owner runtime and the hold generation at its start. */
export function createHostSshAdmission(ports: HostSshTrustPorts) {
  const assertOwner = captureHostSshReplyIdentity(ports);
  return () => {
    const generation = ports.holdGeneration();
    const assertWritable = () => {
      assertOwner();
      const hold = ports.profileHold();
      if (hold) throw holdError(hold);
      if (ports.holdGeneration() !== generation) throw holdError('Profile hold changed');
    };
    assertWritable();
    return assertWritable;
  };
}

export function createHostSshTrustStore(ports: HostSshTrustPorts) {
  return createProfileHostKeyStore(ports.profileDir, createHostSshAdmission(ports));
}
