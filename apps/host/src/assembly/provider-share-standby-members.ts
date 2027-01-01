import type { StandbyGuestsScope } from '../agent/wave4/providerShareStandbyGuestsCore.js';
import type { StandbyFileIo } from '../agent/wave4/providerShareStandbyFileCore.js';
import { createStandbyMembers } from '../agent/wave4/providerShareStandbyMembersCore.js';

export function createHostStandbyMembers(io: StandbyFileIo) {
  if (!io || typeof io.stamp !== 'function' || typeof io.read !== 'function' || typeof io.write !== 'function') {
    throw new Error('Standby members require a file');
  }
  const members = createStandbyMembers(io);
  const ports: Pick<StandbyGuestsScope, 'read' | 'replace' | 'pending'> = {
    read: peer => members.read(peer),
    replace: (peer, version, member, beforeWrite) => members.replace(peer, version, member, beforeWrite),
    pending: () => members.pending(),
  };
  return { members, ports };
}
