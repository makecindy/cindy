import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { createClaudeNativeCli } from '../../../desktop/src/main/maker-host/claude-native-cli.js';
import { readCodexLocalAuthPreview } from '../../../desktop/src/main/maker-host/codex-local-auth-state.js';
import { isNativeProviderAuthBound, isNativeProviderAuthSharedSystemCredential } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { providerGroupCodexUsageFromReads } from '../../../desktop/src/main/provider-group/usage.js';
import { isAccountServiceUnreachable } from '../../../desktop/src/main/subscription-accounts/accountServiceError.js';
import { restoreCodexModelSnapshot } from '../../../desktop/src/main/subscription-accounts/codexModelSnapshot.js';
import { codexResetCreditExpiries } from '../../../desktop/src/main/subscription-accounts/codexResetCredits.js';
import { accountDirectory, readLegacyCodexProviderId, readPool } from '../../../desktop/src/main/subscription-accounts/store.js';
import { readStoredAccountUsage, readStoredLegacyAccountUsage } from '../../../desktop/src/main/usage/accountUsageStorage.js';
import { parseClaudeOAuthUsageResponse } from '../../../desktop/src/shared/claudeSubscriptionUsage.js';
import { codexResetScope, type SubscriptionProvider } from '../../../desktop/src/shared/subscriptionAccounts.js';
import type { HostCodexRateLimitsPorts } from '../agent/usage-service.js';
import { createHostSubscriptionAccountFacts, subscriptionCredentialFingerprint, type HostSubscriptionAccountFactsSource,
  type SubscriptionAccountFactsOwner } from '../agent/wave4/providerGroup/subscriptionAccountFactsCore.js';

type ClaudeNativeCli = ReturnType<typeof createClaudeNativeCli>;

export interface HostSubscriptionAccountFactsDeps extends SubscriptionAccountFactsOwner {
  codexHome(): string;
  claude: Pick<ClaudeNativeCli, 'refreshClaudeCliLoginStatus' | 'readClaudeCliPlanUsage'>;
  codexRateLimits: Pick<HostCodexRateLimitsPorts, 'readRateLimits'>;
  legacyCodexProvider?(providerId: string): { authenticated: boolean; errorReason?: string };
  discoverModels?(accountId: string, accountKey: string): Promise<readonly { id: string }[] | undefined>;
  signingIn(provider: SubscriptionProvider, accountId: string): boolean;
}

const bound = (provider: SubscriptionProvider) => isNativeProviderAuthBound(provider, { repair: false });
const sharedSystemCredential = () => isNativeProviderAuthSharedSystemCredential('openai', { repair: false });

function legacyCodexDefault(): boolean {
  const pool = readPool('openai');
  return pool ? pool.legacyCodexDefault === true : bound('openai') && !sharedSystemCredential();
}

async function codexCredential(directory: string): Promise<string | undefined> {
  try {
    const token = (JSON.parse(await readFile(path.join(directory, 'auth.json'), 'utf8')) as { tokens?: { access_token?: unknown } }).tokens?.access_token;
    return typeof token === 'string' && token ? subscriptionCredentialFingerprint(token) : undefined;
  } catch {
    return undefined;
  }
}

const claudeConfigDir = (directory: string) => directory === path.join(homedir(), '.claude') ? undefined : directory;

export function createHostSubscriptionAccountFactsSource(deps: HostSubscriptionAccountFactsDeps): HostSubscriptionAccountFactsSource {
  const now = () => deps.now?.() ?? Date.now();
  const directoryFor = (provider: SubscriptionProvider, accountId: string) =>
    provider === 'openai' && accountId === 'default' && legacyCodexDefault() ? deps.codexHome() : accountDirectory(provider, accountId);
  return createHostSubscriptionAccountFacts({
    pool: readPool,
    defaultBound: provider => bound(provider) && (provider !== 'openai' || legacyCodexDefault() || sharedSystemCredential()),
    signingIn: deps.signingIn,
    async readAuth(provider, accountId, { force }) {
      const directory = directoryFor(provider, accountId);
      if (provider === 'anthropic') {
        const configDir = claudeConfigDir(directory);
        const status = await deps.claude.refreshClaudeCliLoginStatus({
          ...(configDir ? { configDir } : {}), ...(force ? { force: true, requireFresh: true } : {}),
        });
        return { authenticated: status.loggedIn, identity: status.email, longLivedToken: status.loggedIn && !!status.longLivedToken,
          ...(status.subscriptionType ? { plan: status.subscriptionType } : {}) };
      }
      const legacy = readLegacyCodexProviderId(accountId);
      if (legacy) {
        const state = deps.legacyCodexProvider?.(legacy);
        if (!state || state.errorReason === 'provider_unavailable') throw new Error('Codex connection is not loaded');
        if (!state.authenticated) return { authenticated: false };
      }
      const [credential, preview] = await Promise.all([codexCredential(directory), readCodexLocalAuthPreview(directory)]);
      return { authenticated: preview.authenticated && preview.authSource === 'oauth', identity: preview.identity, accountKey: preview.accountKey,
        ...(credential ? { credential } : {}) };
    },
    async readUsage(provider, accountId) {
      if (provider === 'anthropic') {
        const usage = await deps.claude.readClaudeCliPlanUsage(claudeConfigDir(directoryFor(provider, accountId)));
        return { claudeUsage: usage ? parseClaudeOAuthUsageResponse(usage.rateLimits, now()) : null };
      }
      const raw = await deps.codexRateLimits.readRateLimits(readLegacyCodexProviderId(accountId) ?? codexResetScope(accountId));
      return { codexUsage: providerGroupCodexUsageFromReads(null, raw, now()), codexResetCreditExpiries: codexResetCreditExpiries(raw) };
    },
    savedUsage(provider, accountId) {
      const older = accountId === 'default' ? [provider === 'anthropic' ? 'claude-code' : 'codex'] : [];
      return Promise.all([readStoredAccountUsage, readStoredLegacyAccountUsage].map(read => read(provider, accountId, older)));
    },
    async readModels(accountId, accountKey) {
      const models = (await restoreCodexModelSnapshot(accountId, accountKey))?.models ?? await deps.discoverModels?.(accountId, accountKey);
      return models?.map(model => model.id);
    },
    unreachable: isAccountServiceUnreachable,
  }, deps);
}
