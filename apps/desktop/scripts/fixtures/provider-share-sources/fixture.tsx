import { checkHostIpcArgs, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { BUNDLED_CATALOG, type ProviderView } from '@cindy/model-providers';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { ProvidersSection } from '../../../src/renderer/components/settings/ProvidersSection';
import { mountPage, subscription, forbid } from '../../ui-page/harness';
import { normalizeProviderGroupConfig, type ProviderGroupDisplayRead } from '../../../src/shared/providerGroup';
import type { SubscriptionAccountCommand } from '../../../src/shared/subscriptionAccounts';

if (!crypto.randomUUID) {
  let sequence = 0;
  crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
}

const provider = (id: string, name?: string) => ({
  ...BUNDLED_CATALOG.providers.find(item => item.id === id)!,
  connected: true, remoteInvocationEnabled: true,
  ...(name ? { name } : {}),
});
const providers: ProviderView[] = [provider('anthropic'), provider('openai')];
const group = {
  strategy: 'expiring', autoSwitch: true,
  members: [{ kind: 'local', label: 'Studio' }, { kind: 'device', label: 'Notebook', agentDeviceId: 'fixture-executor', providerId: 'anthropic' }],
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
const customMutationChecks: { action: 'disconnect' | 'delete'; scope: unknown; error: string | null }[] = [];
function customMutation(action: 'disconnect' | 'delete', args: unknown[]) {
  const entry = findHostIpcEntry('maker:provider:custom:' + action);
  if (!entry) throw new Error('Missing custom provider contract');
  const error = checkHostIpcArgs(entry, args);
  customMutationChecks.push({ action, scope: args[1], error });
  if (error) throw new Error(error);
  return { ok: true as const };
}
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
const subscriptionControl = { connected: false, commands: [] as { action?: string; providerId: string; loginKey?: string }[], cancel: (): void => {} };
const notes: Record<string, string> = {};
const received = [{
  shareId: 'fixture-received', memberId: 'fixture-member', providerId: 'anthropic',
  providerLabel: 'Anthropic', hostDeviceId: 'fixture-share-host', deviceName: 'Example computer',
  owner: { displayName: 'Alex', avatarUrl: null, region: 'global' },
  status: 'paused', hostOnline: true, hostCapable: true,
}];
const groupControl = { releaseMember: () => {}, releaseQuota: () => {} };
const slowMember = new Promise<void>(resolve => { groupControl.releaseMember = resolve; });
const slowQuota = new Promise<void>(resolve => { groupControl.releaseQuota = resolve; });
const remoteConfig = normalizeProviderGroupConfig(group, 'anthropic')!;

async function remoteGroupView(display?: ProviderGroupDisplayRead) {
  if (display === 'roster') return { config: remoteConfig, members: [], rosterOnly: true };
  const members = remoteConfig.members.filter(member => !display || member.key === display.memberKey);
  const statuses = await Promise.all(members.map(async member => {
    if (member.kind !== 'local') await slowMember;
    if (!display || display.details) await slowQuota;
    const exhausted = member.kind === 'local' && (!display || display.details);
    return { ...member, label: member.kind === 'local' ? 'Studio' : 'Notebook', running: 0,
      state: exhausted ? 'cooling' : 'available', ...(exhausted ? { usageLimit: { resetAtMs: null } } : {}) };
  }));
  return { config: remoteConfig, members: statuses };
}

Object.assign(window, { providerSourcesFixture: {
  snapshot,
  groupControl,
  refreshControl,
  customMutationChecks,
  keySaveControl,
  subscriptionControl,
  devices: [{ deviceId: 'fixture-host', name: 'Studio', platform: 'darwin' }],
  catalogs: new Map([['fixture-host', { providers: entries, loading: false, error: null }]]),
} });

mountPage({
  route: '/settings?tab=providers&connect=anthropic',
  host: ctx => {
    let sharedName = 'Anthropic';
    if (ctx.case === 'received-rename') {
      setDataOwnerGeneration('fixture-invitee');
      received[0].status = 'active';
      notes['fixture-received'] = '项目组';
    }
    if (ctx.case === 'received-note') {
      setDataOwnerGeneration('fixture-invitee');
      received.push({ ...received[0], shareId: 'fixture-second', memberId: 'second-member',
        hostDeviceId: 'second-host', deviceName: 'Private second computer' });
    }
    if (ctx.case === 'custom-owner-scope') {
      setDataOwnerGeneration('fixture-owner', 1);
      providers.push({
        ...provider('anthropic', 'Fixture API'),
        id: 'fixture-api', source: 'user', auth: { method: 'apiKey' },
        agents: ['codex'], models: { codex: [{ id: 'fixture-model', name: 'Fixture model', efforts: [], defaultEffort: null }] },
      });
      snapshot.providerOrder = providers.map(item => item.id);
    }
    refreshControl.defer = ctx.case === 'wizard-reopen';
    if (ctx.case.startsWith('legacy-upgrade')) providers.push(...['one', 'two'].map(suffix => ({
      ...provider('openai'), id: `legacy-openai-${suffix}`, name: `Old login ${suffix}`,
      source: 'user' as const, subscriptionPoolAlias: true as const,
      ...(ctx.case === 'legacy-upgrade-shared' && suffix === 'one' ? { connected: false, suspended: true } : {}),
      models: { codex: [{ id: 'fixture-model', name: 'Fixture model', efforts: [], defaultEffort: null }] },
    })));
    if (ctx.case === 'builtin-save-guard' || ctx.case.endsWith('-key-editor')) snapshot.providers.push({
      ...provider('anthropic'), id: 'gemini', name: 'Gemini', connected: false,
      removed: ctx.case.endsWith('-key-editor') ? false : undefined,
      agents: [], auth: { method: 'apiKey' }, audioModels: [{ id: 'fixture-media', name: 'Fixture' }],
    });
    if (ctx.case.startsWith('legacy-upgrade') || ctx.case.endsWith('-key-editor')) snapshot.providerOrder = providers.map(item => item.id);
    return {
      subscriptionAccounts: {
        command: async (command: SubscriptionAccountCommand) => {
          subscriptionControl.commands.push(command);
          if (command.action === 'cancel') subscriptionControl.cancel();
          if (command.action === 'add' || command.action === 'connect') {
            if (ctx.case === 'subscription-cancel') await new Promise<void>((_resolve, reject) => {
              subscriptionControl.cancel = () => reject(new Error('SUBSCRIPTION_LOGIN_CANCELLED'));
            });
            subscriptionControl.connected = true;
          }
          const configured = ctx.case === 'subscription-pool' || ctx.case.startsWith('legacy-upgrade') || subscriptionControl.connected;
          const directory = command.providerId === 'anthropic' ? '/Users/alex/.claude' : '/Users/alex/.codex';
          const defaultAccount = { id: ctx.case.startsWith('legacy-upgrade') ? 'imported-one' : 'default',
            identity: typeof ctx.data.identity === 'string' ? ctx.data.identity : 'alex@example.com',
            plan: command.providerId === 'anthropic' ? 'Max' : 'Plus', status: 'ready', directory,
            running: 0, paused: false, limit: 4, weight: 1 };
          return { providerId: command.providerId, configured, strategy: 'expiring',
            ...(command.action === 'preview' && ctx.case.endsWith('-added') ? { defaultAdded: true } : {}),
            accounts: configured ? [
            { ...defaultAccount, usage: accountUsage(command.providerId, [2, 86, 16]) },
            { ...defaultAccount, id: 'second', identity: 'work@example.com', plan: 'Pro', directory: directory + '-cindy-account', limit: 2,
              usage: accountUsage(command.providerId, [30, 40, 5]) },
          ] : command.action === 'preview' ? [defaultAccount] : [] };
        },
        onChanged: subscription('subscriptionAccountsChanged'),
      },
      builtinApiKeyStore: async () => {
        keySaveControl.pending = true;
        await new Promise<void>(resolve => { keySaveControl.release = () => { keySaveControl.pending = false; resolve(); }; });
      },
      maker: {
        listProviders: async () => ctx.case === 'custom-owner-scope'
          ? { providers, providerOrder: snapshot.providerOrder, dataOwnerId: 'fixture-owner', ownerGeneration: 1 }
          : snapshot,
        disconnectCustomProvider: async (...args: unknown[]) => customMutation('disconnect', args),
        deleteCustomProvider: async (...args: unknown[]) => customMutation('delete', args),
        scanLocalCli: async () => ({ detections: [] }),
        requestProviderModelsAutoRefresh: async () => ({ ok: true }),
        setProviderOrder: forbid('setProviderOrder'),
        listProviderPresets: async () => ({ presets: BUNDLED_CATALOG.presets ?? [] }),
        localModelList: async () => ({ status: { kind: 'ready' }, models: [], memoryGb: 0 }),
        localModelStatus: async () => ({ kind: 'ready' }),
        localModelEnsure: async () => ({ ok: true }),
        onLocalModelStatus: subscription('localModelStatus'),
        onProviderOAuthProgress: subscription('providerOAuthProgress'),
      },
      deviceLink: {
        listDevices: async () => ({ devices: [] }),
        getState: async () => ({ remoteControlEnabled: true }),
        invoke: async (deviceId: string, channel: string) => {
          if (deviceId === 'share:fixture-received' && channel === 'maker:provider:list') {
            return { providers: [provider('anthropic', sharedName)] };
          }
          throw new Error('Unexpected device catalog request');
        },
      },
      providerShare: {
        readReceivedNotes: async () => ({ ...notes }),
        setReceivedNote: async (owner: unknown, shareId: string, note: string) => {
          notes[shareId] = note;
          (window as unknown as { __uiPage: { emit(name: string, value: unknown): void } }).__uiPage.emit('receivedNotesChanged', owner);
        },
        onReceivedNotesChanged: subscription('receivedNotesChanged'),
        command: async ({ action }: { action: string }) => {
          if (action === 'received') return received;
          if (action === 'retry-model-catalog') sharedName = 'Studio Gateway';
          if (action === 'get-credential-consent') return { skip: false };
          return { ready: true, providerIds: ctx.case === 'no-outgoing-shares' ? []
            : ctx.case === 'legacy-upgrade-shared' ? ['legacy-openai-one'] : ['openai'] };
        },
        onOwnedChanged: subscription('ownedChanged'),
        onReceivedChanged: subscription('receivedChanged'),
      },
      providerGroup: {
        command: async (command: { action: string; display?: ProviderGroupDisplayRead }) => command.action === 'list' ? {}
          : command.action === 'remote-view' && ctx.case === 'slow-group' ? remoteGroupView(command.display)
          : { ready: true, providerIds: ctx.case === 'no-outgoing-shares' ? [] : ['anthropic'] },
        onChanged: subscription('groupChanged'),
      },
    };
  },
  render: () => <div className="h-screen p-5"><ProvidersSection /></div>,
});
