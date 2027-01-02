import type { AgentKind } from '@cindy/model-providers';
import type * as runtime from './runtime.js';

export type AccountSwitchLease = Pick<runtime.SubscriptionAccountLease, 'accountId' | 'assertDispatchable' | 'bind' | 'reserveForTask' | 'release'>;

export interface AccountSwitchAcquireOptions {
  includeApiKeys?: true;
  agent: AgentKind;
  exclude?: ReadonlySet<string>;
  resuming?: false;
  planQuotaOnly?: boolean;
  reservePercent?: number;
  dryRun?: true;
}

export interface SubscriptionAccountSwitchRuntime extends Pick<typeof runtime, 'codexSubscriptionAccountForHistoryHome'
  | 'isOrphanedCodexAccount' | 'prepareClaudeUsageRefreshForFailover' | 'readSubscriptionAccountBlockReason' | 'readSubscriptionAccountReserveHold'> {
  acquireSubscriptionAccount(providerId: string, model: string | undefined, keys: string[], control: false,
    options: AccountSwitchAcquireOptions): Promise<AccountSwitchLease | null>;
  subscriptionRouteAllowsModel(providerId: string, model: string | undefined): boolean;
  remote?: Pick<typeof runtime, 'readRemoteSubscriptionAccountSwitch' | 'readRemoteSubscriptionAccountHandoff'>;
}
