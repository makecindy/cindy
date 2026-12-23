import { useState } from 'react';
import { SUBAGENT_MODEL_SETTINGS_DEFAULTS } from '../../../src/shared/subagentModelSettings';
import { BUNDLED_CATALOG } from '@cindy/model-providers';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';
import { ProvidersSection } from '../../../src/renderer/components/settings/ProvidersSection';
import { mountPage, subscription, forbid } from '../../ui-page/harness';
import { SUBSCRIPTION_ACCOUNTS_CHANNEL, type SubscriptionAccountCommand } from '../../../src/shared/subscriptionAccounts';

if (!crypto.randomUUID) {
  let sequence = 0;
  crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
}

const provider = (id: string, name?: string) => ({
  ...BUNDLED_CATALOG.providers.find(item => item.id === id)!,
  connected: true, remoteInvocationEnabled: true,
  ...(name ? { name } : {}),
});
const providers = [provider('openai'), provider('anthropic')];
const group = {
  strategy: 'expiring', autoSwitch: true,
  members: [{ kind: 'local' }, { kind: 'device', agentDeviceId: 'fixture-executor', providerId: 'anthropic' }],
};
const entries = [provider('anthropic', 'Team Anthropic'), provider('openai', 'Private OpenAI')];
entries[0] = { ...entries[0], group } as typeof entries[0];
const snapshot = {
  providers, providerOrder: providers.map(item => item.id), ownerGeneration: 1,
  loading: false, error: null, refetch: () => {
    if (!refreshControl.defer) return Promise.resolve();
    refreshControl.pending = true;
    return new Promise<void>(resolve => { refreshControl.release = () => { refreshControl.pending = false; resolve(); }; });
  },
};
const refreshControl = { defer: false, pending: false, release: (): void => {} };
const keySaveControl = { pending: false, release: (): void => {} };
const accountUsage = (providerId: string, [session, week, model]: number[]) => {
  const now = Date.now();
  const window = (utilization: number, hours: number) => ({ utilization, resetsAt: Math.floor(now / 1000) + hours * 3600 });
  if (providerId === 'anthropic') return { claude: {
    source: 'oauth-endpoint' as const, updatedAt: now, fiveHour: window(session, 4), sevenDay: window(week, 121),
    scoped: [{ modelId: 'claude-fable', modelDisplayName: 'Fable', ...window(model, 121) }],
  } };
  const bucket = (usedPercent: number, windowMinutes: number, hours: number) =>
    ({ usedPercent, windowMinutes, resetsAt: Math.floor(now / 1000) + hours * 3600 });
  return { codex: {
    buckets: { codex: { limitId: 'codex', limitName: null, updatedAt: now, primary: bucket(session, 300, 4), secondary: bucket(week, 10_080, 121) } },
    credits: null,
  } };
};
const quotaHost = 'fixture-quota-host';
const quotaMember = 'fixture-quota-member';
const quotaRoute = {
  id: 'auto:fixture-quota', name: '演示用量路由', auto: true, strategy: 'expiring' as const,
  sources: [{ providerId: 'openai', agentDeviceId: quotaMember }, { providerId: 'openai', agentDeviceId: quotaHost }],
};
function quotaPool(deviceId: string) {
  const accounts = (deviceId === quotaHost ? [30] : [20, 60]).map((used, index) => ({
    id: index ? 'second' : 'default', directory: '/fixture/subscription', status: 'ready',
    identity: `account-${deviceId}-${index + 1}@example.com`, plan: 'Plus',
    accountKey: `openai:${deviceId}:${index}`, paused: false, limit: 4, weight: 1, running: 0,
    usage: accountUsage('openai', [10, used, 0]),
  }));
  return { providerId: 'openai', kind: 'openai', configured: true, strategy: 'expiring', accounts };
}
function ProviderRoutingFixture() {
  const [routing, setRouting] = useState(true);
  return <ProvidersSection routing={routing} onRoutingChange={setRouting} />;
}

const subscriptionControl = { connected: false, commands: [] as { action?: string; providerId: string; loginKey?: string }[], cancel: (): void => {}, pending: false, finish: (_ok: boolean): void => {} };
const unusedReceived = [{
  shareId: 'fixture-received', memberId: 'fixture-member', providerId: 'anthropic',
  providerLabel: 'Anthropic', hostDeviceId: 'fixture-share-host', deviceName: 'Example computer',
  owner: { displayName: 'Alex', avatarUrl: null, region: 'global' },
  status: 'paused', hostOnline: true, hostCapable: true,
}];
Object.assign(window, { providerSourcesFixture: {
  snapshot,
  refreshControl,
  keySaveControl,
  subscriptionControl,
  devices: [] as { deviceId: string; name: string; platform: string }[],
  catalogs: new Map<string, { providers: typeof entries; loading: boolean; error: null }>(),
  received: { received: [] as typeof unusedReceived, loaded: true },
} });

mountPage({
  route: '/settings?tab=providers&connect=openai',
  host: ctx => {
    const fixture = (window as unknown as { providerSourcesFixture: { devices: unknown[]; catalogs: Map<string, unknown> } }).providerSourcesFixture;
    if (ctx.case === 'remote-source-quota') {
      const remoteGroup = {
        strategy: 'expiring', autoSwitch: true,
        members: [
          { kind: 'local', label: '演示电脑 A', providerName: 'OpenAI' },
          { kind: 'device', agentDeviceId: quotaMember, providerId: 'openai', label: '演示电脑 B', providerName: 'OpenAI' },
        ],
      };
      fixture.devices.push(
        { deviceId: quotaHost, name: '演示电脑 A', platform: 'darwin', online: true },
        { deviceId: quotaMember, name: '演示电脑 B', platform: 'darwin', online: true },
      );
      fixture.catalogs.set(quotaHost, { providers: [{ ...provider('openai', '演示订阅组'), customName: true, group: remoteGroup }] });
      fixture.catalogs.set(quotaMember, { providers: [{ ...provider('openai'), subscriptionAccountKeys: ['account-a', 'account-b'] }] });
    } else if (ctx.case !== 'single-computer') {
      const remote = [provider('openai'), provider('anthropic')];
      fixture.devices.push({ deviceId: 'mbp', name: 'MBP-M5', platform: 'darwin' }, { deviceId: 'mini', name: 'Chris的Mac mini', platform: 'darwin' });
      for (const id of ['mbp', 'mini']) fixture.catalogs.set(id, { providers: remote, loading: false, error: null });
    }
    if (ctx.case.startsWith('local-management')) snapshot.providers[0] = { ...snapshot.providers[0], connected: false, subscriptionAccountPool: 'openai', runLocation: 'mbp' } as typeof snapshot.providers[0];
    if (ctx.case === 'empty-pool') Object.assign(snapshot.providers[0], { connected: false, removed: false, subscriptionAccountPool: 'openai' });
    if (ctx.case === 'image-login') Object.assign(snapshot.providers[0], { subscriptionAccountPool: 'openai', availableMediaModelIds: [] });
    if (ctx.case === 'borrowing') snapshot.providers[0] = { ...snapshot.providers[0], connected: false };
    if (ctx.case === 'never-signed-in') snapshot.providers[1] = { ...snapshot.providers[1], connected: false };
    if (ctx.page === 'provider-own-computers') {
      snapshot.providers[0] = { ...snapshot.providers[0], remoteInvocationEnabled: ctx.case === 'own-provider' || ctx.case === 'own-remote-off' };
    }
    if (ctx.case === 'merged-shared') {
      snapshot.providers.push({
        ...provider('openai', 'OpenAI · old connection'), id: 'openai-old',
        remoteInvocationEnabled: snapshot.providers[0].remoteInvocationEnabled,
        subscriptionPoolAlias: true, subscriptionPoolTarget: 'openai',
      } as typeof snapshot.providers[0]);
      snapshot.providerOrder.push('openai-old');
    }
    if (ctx.case === 'pinned' || ctx.case === 'recovery-pinned') snapshot.providers[0] = { ...snapshot.providers[0], runLocation: 'mbp' } as typeof snapshot.providers[0];
    refreshControl.defer = ctx.case === 'wizard-reopen';
    if (ctx.case === 'builtin-save-guard') snapshot.providers.push({
      ...provider('anthropic'), id: 'gemini', name: 'Gemini', connected: false,
      agents: [], auth: { method: 'apiKey' }, audioModels: [{ id: 'fixture-media', name: 'Fixture' }],
    });
    return {
      subscriptionAccounts: {
        command: async (command: SubscriptionAccountCommand) => {
          subscriptionControl.commands.push(command);
          if (command.action === 'login' && ctx.case.startsWith('recovery-')) {
            subscriptionControl.pending = true;
            try {
              await new Promise<void>((resolve, reject) => {
                subscriptionControl.cancel = () => reject(new Error('[SUBSCRIPTION_LOGIN_CANCELLED] Could not update the subscription account'));
                subscriptionControl.finish = ok => ok ? resolve() : reject(new Error('[SUBSCRIPTION_ACCOUNT_FAILED] Could not update the subscription account'));
              });
              const f = (window as any).providerSourcesFixture;
              f.snapshot = { ...f.snapshot, providers: f.snapshot.providers.map((p: any) => p.id === 'openai' ? { ...p, connected: true } : p) };
              window.dispatchEvent(new Event('repro-provider-change'));
              (window as any).__uiPage.emit('subscriptionAccountsChanged', { providerId: 'openai' });
            } finally { subscriptionControl.pending = false; }
          }
          if (command.action === 'cancel') subscriptionControl.cancel();
          if (command.action === 'add' || command.action === 'connect') {
            if (ctx.case === 'subscription-cancel') await new Promise<void>((_resolve, reject) => {
              subscriptionControl.cancel = () => reject(new Error('SUBSCRIPTION_LOGIN_CANCELLED'));
            });
            subscriptionControl.connected = true;
          }
          const configured = ctx.case !== 'borrowing' && !(ctx.case === 'never-signed-in' && command.providerId === 'anthropic');
          if (ctx.case === 'empty-pool' && command.providerId === 'openai') {
            if (!subscriptionControl.connected) {
              if (command.action === 'login') throw new Error('[SUBSCRIPTION_ACCOUNT_FAILED] Could not update the subscription account');
              return { providerId: 'openai', configured, strategy: 'expiring', accounts: [] };
            }
            if (command.action === 'add') (window as any).__uiPage.emit('subscriptionAccountsChanged', { providerId: 'openai' });
          }
          const directory = command.providerId === 'anthropic' ? '/Users/alex/.claude' : '/Users/alex/.codex';
          const defaultAccount = { id: 'default', identity: 'alex@example.com',
            plan: command.providerId === 'anthropic' ? 'Max' : 'Plus', status: ctx.case.startsWith('recovery-') && !(window as any).providerSourcesFixture.snapshot.providers[0].connected ? 'signed-out' : 'ready', directory,
            running: 0, paused: false, limit: 4, weight: 1 };
          if (ctx.case.startsWith('local-management') && command.providerId === 'openai') {
            return { providerId: 'openai', configured: true, strategy: 'expiring', accounts: Array.from({ length: 5 }, (_, index) => ({
              ...defaultAccount, id: index === 0 ? 'default' : `account-${index}`,
              identity: `account${index + 1}@example.com`,
              status: index === 1 ? 'unavailable' : 'signed-out',
            })) };
          }
          return { providerId: command.providerId, configured, strategy: 'expiring', accounts: configured ? [
            { ...defaultAccount, usage: accountUsage(command.providerId, [12, 34, 8]) },
          ] : command.action === 'preview' ? [defaultAccount] : [] };
        },
        onChanged: subscription('subscriptionAccountsChanged'),
      },
      builtinApiKeyStore: async () => {
        keySaveControl.pending = true;
        await new Promise<void>(resolve => { keySaveControl.release = () => { keySaveControl.pending = false; resolve(); }; });
      },
      maker: {
        ...(ctx.case === 'remote-source-quota' ? {
          auxiliaryModelHealthGet: async () => ({ status: 'ok' }),
          auxiliaryModelSettingsGet: async () => ({ models: [], defaults: { models: [] }, isCustomized: false, customizedKeys: [] }),
          subagentModelSettingsGet: async () => ({
            ...SUBAGENT_MODEL_SETTINGS_DEFAULTS, defaults: SUBAGENT_MODEL_SETTINGS_DEFAULTS, isCustomized: false, customizedKeys: [],
          }),
        } : {}),
        listProviders: async () => snapshot,
        scanLocalCli: async () => ({ detections: [] }),
        requestProviderModelsAutoRefresh: async () => ({ ok: true }),
        setProviderOrder: forbid('setProviderOrder'),
        setProviderRunLocation: async () => ({ ok: true }),
        listProviderPresets: async () => ({ presets: BUNDLED_CATALOG.presets ?? [] }),
        localModelList: async () => ({ status: { kind: 'ready' }, models: [], memoryGb: 0 }),
        localModelStatus: async () => ({ kind: 'ready' }),
        localModelEnsure: async () => ({ ok: true }),
        onLocalModelStatus: subscription('localModelStatus'),
        onProviderOAuthProgress: subscription('providerOAuthProgress'),
      },
      deviceLink: {
        getState: async () => ({ remoteControlEnabled: ctx.case !== 'own-remote-off' }),
        ...(ctx.case === 'remote-source-quota' ? {
          invoke: async (deviceId: string, channel: string) => channel === SUBSCRIPTION_ACCOUNTS_CHANNEL ? quotaPool(deviceId) : null,
          listDevices: async () => ({ devices: fixture.devices }),
        } : {}),
      },
      ...(ctx.case === 'remote-source-quota' ? {
        modelGroups: {
          get: async () => ({ routes: [], sourceRoutes: [quotaRoute] }),
          decisions: async () => [],
          set: forbid('modelGroups.set'),
        },
      } : {}),
      providerShare: {
        command: async () => ({ ready: true, providerIds: ctx.case === 'merged-shared' ? ['openai-old'] : [] }),
        onOwnedChanged: subscription('ownedChanged'),
      },
      providerGroup: {
        command: async (command: { action: string; providerId?: string; request?: { action: string; command?: { action: string } } }) => {
          if (command.action === 'list') return {};
          if (ctx.case !== 'remote-source-quota') return { ready: true, providerIds: [] };
          if (command.action === 'remote-view') return { members: [] };
          if (command.action === 'get' || (command.action === 'remote-manage'
            && command.request?.action === 'manage-group' && command.request.command?.action === 'get')) {
            return { providerId: command.providerId ?? 'openai', config: null, members: [] };
          }
          if (command.action === 'remote-manage' && command.request?.action === 'manage-share'
            && command.request.command?.action === 'shared-provider-ids') return { ready: true, providerIds: [] };
          return forbid(`providerGroup.command:${command.action}:${command.request?.command?.action ?? ''}`)();
        },
        onChanged: subscription('groupChanged'),
      },
    };
  },
  render: ctx => <div className="h-screen p-5">{ctx.case === 'remote-source-quota' ? <ProviderRoutingFixture /> : <ProvidersSection />}<ToastContainer /></div>,
});
