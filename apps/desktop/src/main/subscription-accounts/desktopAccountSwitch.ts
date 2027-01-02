import type { SubscriptionAccountSwitchRuntime } from './accountSwitchRuntime.js';
import { subscriptionRouteAllowsModel } from './legacyAccountAccess.js';
import {
  acquireSubscriptionAccount,
  codexSubscriptionAccountForHistoryHome,
  isOrphanedCodexAccount,
  prepareClaudeUsageRefreshForFailover,
  readRemoteSubscriptionAccountHandoff,
  readRemoteSubscriptionAccountSwitch,
  readSubscriptionAccountBlockReason,
  readSubscriptionAccountReserveHold,
} from './runtime.js';

export const desktopAccountSwitchRuntime = (): SubscriptionAccountSwitchRuntime => ({
  acquireSubscriptionAccount,
  codexSubscriptionAccountForHistoryHome,
  isOrphanedCodexAccount,
  prepareClaudeUsageRefreshForFailover,
  readSubscriptionAccountBlockReason,
  readSubscriptionAccountReserveHold,
  subscriptionRouteAllowsModel,
  remote: { readRemoteSubscriptionAccountHandoff, readRemoteSubscriptionAccountSwitch },
});
