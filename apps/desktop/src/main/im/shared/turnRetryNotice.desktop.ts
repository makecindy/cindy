import { imText } from './imText.desktop';
import { createTurnRetryNotices } from './turnRetryNoticeCore';

export { isQuotaExhaustionFailure, type QuotaFailureNoticeOptions } from './turnRetryNoticeCore';

export const {
  turnRetryNotice,
  overloadRetryNotice,
  overloadFailureNotice,
  quotaFailureNoticePrefix,
  openAiSubscriptionReconnectNotice,
  quotaFailureNotice,
  terminalErrorText,
} = createTurnRetryNotices((...args) => imText(...args));
