import { getImLocale, imText } from './imText';
import { createTurnRetryNotices } from './turnRetryNoticeCore';

export {
  extractRemoteAgentErrorCode,
  isQuotaExhaustionFailure,
  isRemoteAgentFailure,
  REMOTE_AGENT_LOGGABLE_ERROR_REASONS,
  remoteAgentFailureLogReason,
  type QuotaFailureNoticeOptions,
} from './turnRetryNoticeCore';

export const {
  turnRetryNotice,
  overloadRetryNotice,
  countsAsInTurnOverloadRetry,
  overloadFailureNotice,
  quotaFailureNoticePrefix,
  openAiSubscriptionReconnectNotice,
  subscriptionAccountErrorNotice,
  quotaFailureNotice,
  remoteAgentFailureNotice,
  terminalErrorNotice,
  terminalErrorText,
  actionRequiredNotice,
} = createTurnRetryNotices((...args) => imText(...args), () => getImLocale());
