import { captureOpenAiGroupApiResponse, settleOpenAiGroupAccountHealth } from '../provider-group/localOpenAiAccounts.js';
import { createSubscriptionAccountAgents } from './agentCore.js';
import { readLocalStandaloneCodexReserveHold } from './standaloneCodexReserve.js';
import {
  acquireSubscriptionAccount,
  codexSubscriptionAccountForHistoryHome,
  isOrphanedCodexAccount,
  isStandaloneApiKeyPoolConnection,
  observeSubscriptionAccountUsage,
  readLegacySubscriptionBelowReserve,
  readSubscriptionAccountReserveHold,
  rediscoverSubscriptionPoolCodexModels,
  refreshSubscriptionPoolClaudeModels,
} from './runtime.js';

export const { withSubscriptionAccounts, resolveSubscriptionPoolProvider } = createSubscriptionAccountAgents({
  acquireSubscriptionAccount,
  captureOpenAiGroupApiResponse,
  codexSubscriptionAccountForHistoryHome,
  isOrphanedCodexAccount,
  isStandaloneApiKeyPoolConnection,
  observeSubscriptionAccountUsage,
  readLegacySubscriptionBelowReserve,
  readStandaloneReserveHold: readLocalStandaloneCodexReserveHold,
  readSubscriptionAccountReserveHold,
  rediscoverSubscriptionPoolCodexModels,
  refreshSubscriptionPoolClaudeModels,
  settleOpenAiGroupAccountHealth,
});
