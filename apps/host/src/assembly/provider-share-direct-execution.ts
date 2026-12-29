import type { DirectAllocation, DirectGuest } from '../agent/wave4/providerShareDirectAllocationCore.js';
import type { DirectJournal } from '../agent/wave4/providerShareDirectJournalCore.js';
import { createShareDirectSwitchCore, type DirectSwitchPorts } from '../agent/wave4/providerShareDirectSwitchCore.js';

export function createHostShareDirectExecution(
  allocation: DirectAllocation,
  receipts: { journal: DirectJournal; direct: Pick<DirectGuest, 'usage'> },
  ports: DirectSwitchPorts,
): DirectGuest {
  if (allocation.state.journal !== receipts.journal) throw new Error('Direct execution requires one journal');
  const { delegation } = ports;
  if (![delegation?.sessionAllowed, delegation?.sessionDelegated, delegation?.delegate, delegation?.forget,
    delegation?.admitStandby, delegation?.releaseStandby, delegation?.prepareDelegatedOpen,
    delegation?.acceptDelegated, delegation?.beginDelegatedTurn, ports.plan, ports.issue, ports.account,
    ports.available, receipts.direct?.usage].every(fn => typeof fn === 'function')) {
    throw new Error('Direct execution requires all ports');
  }
  return {
    ...allocation.direct,
    usage: receipts.direct.usage,
    ...createShareDirectSwitchCore(allocation, ports),
  };
}
