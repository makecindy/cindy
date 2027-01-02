import type { ContributionSessionSource } from '../../../../../desktop/src/main/mcp-integrations/ghost.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../../../desktop/src/shared/ipc-errors.js';
import type { ContributionSessionPublication } from './contributionExecutionCore.js';

type Summary = ReturnType<ReturnType<ContributionSessionSource['open']>['preparedSummary']>;

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original contribution executor unavailable');
}

export function createContributionSessionGatewayPorts(
  executor: () => ContributionSessionPublication | null,
  grantState: (sessionId: string, sessionInstanceId: string) => { isCurrent?(): boolean } | null | undefined,
) {
  const current = () => executor() ?? unavailable();
  const source: ContributionSessionSource = {
    open(caller) {
      const bind = (write: boolean) => ({
        sessionId: caller.sessionId,
        sessionInstanceId: caller.sessionInstanceId,
        assert: caller.assert,
        assertAccepted: caller.assertAccepted,
        current() {
          try {
            if (!caller.current()) return false;
            const live = grantState(caller.sessionId, caller.sessionInstanceId);
            return !!live && (!write || live.isCurrent?.() === true);
          }
          catch { return false; }
        },
      });
      const session = bind(true);
      const reader = bind(false);
      return {
        prepareContribution: async storagePart => current().prepare(session, storagePart),
        preparedSummary: preparedId => current().summary(session, preparedId) as Summary,
        submitContribution: async (preparedId, confirmed) => current().submit(session, preparedId, confirmed),
        contributionTransferStatus: transferId => current().status(session, transferId),
        cancelContribution: transferId => current().cancel(session, transferId),
        listMyPlugins: async input => current().list(reader, input),
        myPluginDetail: async (pluginId, cursor) => current().detail(reader, pluginId, cursor),
        myPluginSubmission: async (pluginId, submissionId) => current().submission(reader, pluginId, submissionId),
        readReviews: async query => current().readReviews(reader, query),
        markReviewRead: async input => current().markReviewRead(session, input),
        replyToReview: (input, approve) => current().replyToReview(session, input, approve),
        myPluginReviewTarget: async (pluginId, releaseId) => current().reviewTarget(reader, pluginId, releaseId),
        delistPlugin: async input => current().delist(session, input),
        cancelPluginReview: async (pluginId, release, confirmed) => current().cancelReview(session, pluginId, release, confirmed),
      };
    },
    mapContributionError(error) {
      const live = executor();
      if (live) return live.mapContributionError(error);
      if (isIpcError(error) && error.code !== 'INTERNAL') throw error;
      throwIpcError('INTERNAL', 'Community contribution action could not complete');
    },
  };
  return {
    contributionSource: source,
    contributionOwnerKey: () => current().ownerKey(),
    assertContributionOwner: (owner: string) => current().assertOwner(owner),
    contributionAccountAllowed: (sessionId: string, sessionInstanceId: string) =>
      executor()?.accountAllowed(sessionId, sessionInstanceId),
  };
}
