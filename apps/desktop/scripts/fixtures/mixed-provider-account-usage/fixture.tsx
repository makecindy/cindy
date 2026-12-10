import { BUNDLED_CATALOG, buildUserProvider, type ProviderView } from '@cindy/model-providers';
import { ProvidersSection } from '../../../src/renderer/components/settings/ProvidersSection';
import type { ProviderAccountUsageRequest, ProviderAccountUsageResult } from '../../../src/shared/providerAccountUsage';
import { mountPage, subscription, ctx } from '../../ui-page/harness';

const deepSeek = { baseUrl: 'https://api.deepseek.com/anthropic', models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }] };
const openCode = { baseUrl: 'https://opencode.ai/zen/go/v1', models: [{ id: 'opencode-go-demo', name: 'OpenCode Go Demo' }] };
const synthetic = (id: string, name: string, runtimes: Parameters<typeof buildUserProvider>[0]['runtimes']): ProviderView => ({
  ...buildUserProvider({ id, name, runtimes }), connected: true,
});
const providers = [
  synthetic('qa-mixed', 'QA mixed provider', { 'claude-code': deepSeek, pi: openCode }),
  synthetic('qa-deepseek', 'QA DeepSeek only', { 'claude-code': deepSeek }),
  synthetic('qa-opencode', 'QA OpenCode Go only', { pi: openCode }),
];
const snapshot = { providers, providerOrder: providers.map(p => p.id), ownerGeneration: 1, loading: false, error: null, refetch: async () => true };
const requests: ProviderAccountUsageRequest[] = [];
const refreshes = new Map<string, number>();
const replies: { providerId: string; forceRefresh: boolean; kind: string }[] = [];
let releaseRefresh: (() => void) | undefined;
const fixture = {
  snapshot, devices: [], catalogs: new Map(), received: { received: [], loaded: true },
  requests, replies, get refreshPending() { return Boolean(releaseRefresh); },
  releaseRefresh() { releaseRefresh?.(); releaseRefresh = undefined; },
};
Object.assign(window, { providerSourcesFixture: fixture });

async function fetchProviderAccountUsage(input: ProviderAccountUsageRequest): Promise<ProviderAccountUsageResult> {
  requests.push(input);
  const count = (refreshes.get(input.providerId) ?? 0) + (input.forceRefresh ? 1 : 0);
  refreshes.set(input.providerId, count);
  if (ctx.case === 'switch' && input.providerId === 'qa-mixed' && input.forceRefresh) {
    await new Promise<void>(resolve => { releaseRefresh = resolve; });
  }
  const fetchedAt = Date.now();
  replies.push({ providerId: input.providerId, forceRefresh: input.forceRefresh, kind: input.providerId === 'qa-opencode' ? 'opencode-go-quota' : 'deepseek-balance' });
  if (input.providerId === 'qa-opencode') return {
    status: 'ready', stale: false, agent: 'pi',
    snapshot: { kind: 'opencode-go-quota', fetchedAt, windows: [
      { id: 'rolling', usedPercent: count ? 40 : 30, limited: false, resetsAt: fetchedAt + 7200000 },
      { id: 'weekly', usedPercent: 45, limited: false, resetsAt: fetchedAt + 345600000 },
      { id: 'monthly', usedPercent: 10, limited: false, resetsAt: fetchedAt + 1728000000 },
    ] },
  };
  const totalBalance = count ? '180.00' : '194.06';
  return { status: 'ready', stale: false, agent: 'claude-code',
    snapshot: { kind: 'deepseek-balance', isAvailable: true, fetchedAt, balances: [
      { currency: 'CNY', totalBalance, grantedBalance: '0.00', toppedUpBalance: totalBalance },
    ] },
  };
}

void mountPage({
  route: '/settings?tab=providers',
  host: {
    maker: {
      listProviders: async () => snapshot,
      scanLocalCli: async () => ({ detections: [] }),
      requestProviderModelsAutoRefresh: async () => ({ ok: true }),
      listProviderPresets: async () => ({ presets: BUNDLED_CATALOG.presets ?? [] }),
      localModelList: async () => ({ status: { kind: 'ready' }, models: [], memoryGb: 0 }),
      localModelStatus: async () => ({ kind: 'ready' }),
      onLocalModelStatus: subscription('localModelStatus'),
      onProviderOAuthProgress: subscription('providerOAuthProgress'),
      onProvidersChanged: subscription('providersChanged'),
      getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }),
      fetchProviderAccountUsage,
    },
    deviceLink: { listDevices: async () => ({ devices: [] }), getState: async () => ({ remoteControlEnabled: true }) },
    providerShare: { command: async () => ({ ready: true, providerIds: [] }), onOwnedChanged: subscription('ownedChanged'), onReceivedChanged: subscription('receivedChanged') },
    providerGroup: { command: async () => ({}), onChanged: subscription('groupChanged') },
    subscriptionAccounts: { command: async () => ({ configured: false, strategy: 'expiring', accounts: [] }), onChanged: subscription('subscriptionAccountsChanged') },
  },
  render: () => <main className="h-screen p-4"><ProvidersSection /></main>,
});
