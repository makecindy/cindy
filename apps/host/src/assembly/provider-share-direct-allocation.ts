import {
  createShareDirectAllocationCore, type DirectAllocationPorts,
} from '../agent/wave4/providerShareDirectAllocationCore.js';
import type { DirectJournal } from '../agent/wave4/providerShareDirectJournalCore.js';

export function createHostShareDirectAllocation(journal: DirectJournal, ports: DirectAllocationPorts,
  limits?: Parameters<typeof createShareDirectAllocationCore>[2]) {
  return createShareDirectAllocationCore(journal, ports, limits);
}
