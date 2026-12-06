import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createProfileHostKeyStore } from '../../../desktop/src/main/remote-ssh/profileHostKeyStore.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { holdError, type ProfileHold } from '../agent/profile-hold.js';

/** A store is scoped to one owner runtime. Each pin attempt also captures the hold generation. */
export function createHostSshTrustStore(ports: {
  profileDir: string;
  owner(): HostIpcOwnerStamp;
  db(): { userId: string } | null;
  isOwnerBoundaryPending(): boolean;
  profileHold(): ProfileHold | null;
  holdGeneration(): number;
}) {
  const { dataOwnerId, ownerGeneration } = ports.owner();
  const db = ports.db();
  return createProfileHostKeyStore(ports.profileDir, () => {
    const generation = ports.holdGeneration();
    const assertWritable = () => {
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
      const hold = ports.profileHold();
      if (hold) throw holdError(hold);
      if (ports.holdGeneration() !== generation) throw holdError('Profile hold changed');
    };
    assertWritable();
    return assertWritable;
  });
}
