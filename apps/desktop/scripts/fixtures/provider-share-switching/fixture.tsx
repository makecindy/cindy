import { BUNDLED_CATALOG, type ProviderView } from '@cindy/model-providers';
import type { ProviderShareReceived } from '@cindy/device-link';
import { ProvidersSection } from '../../../src/renderer/components/settings/ProvidersSection';
import { DEFAULT_REMOTE_AGENT_LIMITS } from '../../../src/shared/remoteAgentLimits';
import type { ProviderGroupMember } from '../../../src/shared/providerGroup';
import { ctx, forbid, mountPage, subscription } from '../../ui-page/harness';

const provider = (id: string, extra: Partial<ProviderView> = {}) => ({
  ...BUNDLED_CATALOG.providers.find(item => item.id === id)!,
  connected: true, remoteInvocationEnabled: true, ...extra,
} as ProviderView);
const providers = [
  provider('anthropic', { name: 'Claude' }),
  provider('openai', { name: 'ChatGPT' }),
  provider('xai', { name: 'Grok' }),
  provider('gemini', { name: 'Gemini', agents: [], models: {}, imageModels: [{ id: 'fixture-image', name: 'Fixture image' }] } as Partial<ProviderView>),
];
const snapshot = { providers, providerOrder: providers.map(item => item.id), ownerGeneration: 1, loading: false, error: null, refetch: async () => {} };
const received: ProviderShareReceived[] = [{
  shareId: 'fixture-received', memberId: 'fixture-member', providerId: 'anthropic', providerLabel: 'Team Claude',
  hostDeviceId: 'fixture-share-host', deviceName: 'Example computer', owner: { displayName: 'Alex', avatarUrl: null, region: 'global' },
  status: 'paused', hostOnline: true, hostCapable: true,
}];
const now = Date.now();
const day = (offset: number) => new Date(now - offset * 86_400_000).toISOString().slice(0, 10);
const days = (providerId: string, tokens: number) => [0, 1, 2, 4, 6, 10, 12, 17, 23].map(offset => ({
  day: day(offset), kind: 'claude-code', model: 'claude-sonnet-4-6', turns: 5, inputTokens: tokens + offset * 180,
  outputTokens: 3_000, cacheReadTokens: 15_000, cacheCreateTokens: 1_000, amount: { amount: 0.42, currency: 'USD' as const },
  providerId, memberKey: 'local',
}));
const crowded = ctx.case === 'tight';
const time = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
const groupMembers: ProviderGroupMember[] = ([
  ['local', null, 'anthropic', undefined],
  ['device', 'fixture-laptop', 'anthropic', 'Example laptop with a long name'],
  ['device', 'fixture-tower', 'anthropic', 'Example tower'],
  ['device', 'fixture-tower', 'anthropic-second', 'Example tower'],
] as const).map(([kind, agentDeviceId, providerId, label]) => ({
  key: kind === 'local' ? 'local' : `device:${agentDeviceId}:${providerId}`, kind, agentDeviceId, providerId, label, limit: 10, weight: 5, paused: false,
}));
const group = crowded ? {
  config: { strategy: 'weighted' as const, autoSwitch: true, members: groupMembers },
  members: groupMembers.map(member => ({ ...member, label: member.label ?? 'This computer', state: 'available' as const, running: 2, appVersion: '0.1.130' })),
} : { config: null, members: [] };
const person = { displayName: 'Alexandra Example', region: 'global' as const, avatarUrl: null };
Object.assign(window, { providerSourcesFixture: { snapshot, devices: [], catalogs: new Map() } });

const command = async (cmd: { action: string; providerId?: string }) => {
  const providerId = cmd.providerId ?? '';
  switch (cmd.action) {
    case 'received': return received;
    case 'get-credential-consent': return { skip: false };
    case 'shared-provider-ids': return { ready: true, providerIds: ['anthropic', 'openai'] };
    case 'owned': return { ready: true, shares: ['anthropic', 'openai'].map(id => ({
      shareId: `share-${id}`, providerId: id, providerLabel: id, createdAt: `${day(30)}T00:00:00Z`,
      requests: crowded ? [{ ...person, requestId: `request-${id}`, pairingCode: '482 913', createdAt: time(-5), expiresAt: time(60) }] : [],
      links: crowded ? [{ linkId: `link-${id}`, createdAt: time(-30), expiresAt: time(600) }] : [],
      members: [{ memberId: `member-${id}`, displayName: 'Lin', note: 'Team A', region: 'global', avatarUrl: null, status: 'active',
        joinedAt: `${day(20)}T00:00:00Z`, lastUsedAt: null, runningTasks: 0, models: [],
        reshares: crowded ? [{ id: `reshare-${id}`, name: 'Sam Example', avatarUrl: null, state: 'pending', requestedAt: now - 60_000, decidedAt: null }] : [] }],
    })) };
    case 'usage-history': return { providerId, todayKey: day(0), coverageStart: null, relays: [], members: [],
      self: { lastUsedAt: now, days: days(providerId, 42_000) } };
    case 'get-model-access': return { version: 1, models: null, providerModels: null, availableModels: [{ id: 'fixture-model', name: 'Fixture model' }] };
    case 'get-visibility': return { quota: true, usage: false };
    case 'get-fast-policy': return { supported: false, allowFast: false };
    case 'get-run-limits': return { value: { ...DEFAULT_REMOTE_AGENT_LIMITS }, defaults: { ...DEFAULT_REMOTE_AGENT_LIMITS },
      isCustomized: false, customizedKeys: [], usage: { total: 0, devices: 0, largestDevice: 0 } };
    default: throw new Error(`Unexpected share command ${cmd.action}`);
  }
};

mountPage({
  route: '/settings?tab=providers&connect=anthropic',
  host: {
    subscriptionAccounts: { command: async ({ providerId }: { providerId: string }) => ({ providerId, configured: false, strategy: 'expiring', accounts: [] }),
      onChanged: subscription('subscriptionAccountsChanged') },
    maker: {
      listProviders: async () => snapshot,
      scanLocalCli: async () => ({ detections: [] }),
      requestProviderModelsAutoRefresh: async () => ({ ok: true }),
      setProviderOrder: forbid('setProviderOrder'),
      listProviderPresets: async () => ({ presets: [] }),
      localModelList: async () => ({ status: { kind: 'ready' }, models: [], memoryGb: 0 }),
      localModelStatus: async () => ({ kind: 'ready' }),
      onLocalModelStatus: subscription('localModelStatus'),
      onProviderOAuthProgress: subscription('providerOAuthProgress'),
    },
    deviceLink: { listDevices: async () => ({ devices: [] }), getState: async () => ({ remoteControlEnabled: true }) },
    providerShare: {
      command, readReceivedNotes: async () => ({}), onReceivedNotesChanged: subscription('receivedNotesChanged'),
      onOwnedChanged: subscription('ownedChanged'), onReceivedChanged: subscription('receivedChanged'),
    },
    providerGroup: {
      command: async ({ action, providerId }: { action: string; providerId?: string }) => action === 'list' ? {} : { providerId, ...group },
      onChanged: subscription('groupChanged'),
    },
  },
  render: () => <div className="h-screen bg-[var(--surface)] p-5"><ProvidersSection routing={false} onRoutingChange={() => {}} /></div>,
});
