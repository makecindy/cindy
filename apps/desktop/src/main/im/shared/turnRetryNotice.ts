import { imText } from './imText';
import { createTurnRetryNotices } from './turnRetryNoticeCore';

export { isQuotaExhaustionFailure, type QuotaFailureNoticeOptions } from './turnRetryNoticeCore';

export const {
  turnRetryNotice,
  overloadRetryNotice,
  countsAsInTurnOverloadRetry,
  overloadFailureNotice,
  quotaFailureNoticePrefix,
  openAiSubscriptionReconnectNotice,
  quotaFailureNotice,
  terminalErrorText,
} = createTurnRetryNotices((...args) => imText(...args));
