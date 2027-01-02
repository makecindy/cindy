import type { RemoteAgentHostDeps } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import {
  createShareDirectJournalCore, type ShareDirectJournalScope,
} from '../agent/wave4/providerShareDirectJournalCore.js';

export function createHostShareDirectJournal(scope: ShareDirectJournalScope) {
  const { usage, forgetDirect, ...journal } = createShareDirectJournalCore(scope);
  return {
    direct: { usage } satisfies Pick<NonNullable<RemoteAgentHostDeps['directGuestExecution']>, 'usage'>,
    membership: { forgetDirect },
    journal,
  };
}
