import { mountPage, subscription } from '../../ui-page/harness';
import { ProviderGroupSection } from '../../../src/renderer/features/provider-group/ProviderGroupSection';
import { RemoteProviderGroupMembers } from '../../../src/renderer/features/provider-group/RemoteProviderGroupMembers';
import type { ClaudeSubscriptionUsageSnapshot } from '../../../src/shared/claudeSubscriptionUsage';
import type { ProviderGroupView } from '../../../src/shared/providerGroup';
import type {
  SubscriptionAccountView,
  SubscriptionPoolView,
} from '../../../src/shared/subscriptionAccounts';

const now = Date.now();
const hours = (value: number) => Math.round(now / 1000 + value * 3600);
const claude = (
  fiveHour: number,
  sevenDay: number,
  fable: number | null,
): ClaudeSubscriptionUsageSnapshot => ({
  source: 'oauth-endpoint',
  updatedAt: now,
  subscriptionType: 'max',
  fiveHour: { utilization: fiveHour, resetsAt: hours(3.2) },
  sevenDay: { utilization: sevenDay, resetsAt: hours(46) },
  scoped:
    fable === null
      ? []
      : [
          {
            modelId: 'claude-fable',
            modelDisplayName: 'Fable',
            utilization: fable,
            resetsAt: hours(46),
          },
        ],
});
const defaultUsage = claude(0, 94, 16);
const account = (id: string, patch: Partial<SubscriptionAccountView>): SubscriptionAccountView => ({
  id,
  paused: false,
  limit: 4,
  weight: 1,
  directory: `/fixture/${id}`,
  status: 'ready',
  running: 0,
  ...patch,
});
const member = {
  key: 'local',
  kind: 'local' as const,
  agentDeviceId: null,
  providerId: 'anthropic',
  label: 'Mac mini',
  limit: 10,
  weight: 1,
  paused: false,
};
const view: ProviderGroupView = {
  providerId: 'anthropic',
  config: { strategy: 'expiring', autoSwitch: true, members: [member] },
  members: [{ ...member, state: 'available', running: 0, appVersion: '0.1.130' }],
};

type AccountScenario = {
  states?: boolean;
  long?: boolean;
  single?: boolean;
  missingUsage?: boolean;
  singleAdded?: 'paused' | 'signed-out';
  pending?: boolean;
  remote?: boolean;
  peerAccounts?: number;
};

function groupView(data: AccountScenario): ProviderGroupView {
  if (!data.peerAccounts) return view;
  const peer = {
    ...member,
    key: 'device:group-peer:anthropic',
    kind: 'device' as const,
    agentDeviceId: 'group-peer',
    label: 'Demo computer B',
  };
  return {
    ...view,
    config: { ...view.config!, members: [{ ...member, label: 'Demo computer A' }, peer] },
    members: [
      { ...view.members[0], label: 'Demo computer A' },
      { ...peer, state: 'available', running: 0 },
    ],
  };
}

function catalogAccountMetadata(data: AccountScenario, count: number) {
  return data.pending ? { subscriptionAccountPool: 'anthropic' as const } : {
    subscriptionAccountKeys: Array.from({ length: count }, (_, index) => `demo-${index + 1}`),
  };
}

async function readAccounts(data: AccountScenario): Promise<SubscriptionPoolView> {
  if (data.pending) {
    await new Promise<void>((resolve) => {
      const off = subscription('accountsReady')(() => { off(); resolve(); });
    });
  }
  return pool(data.peerAccounts ? { ...data, single: true } : data);
}

function pool(data: AccountScenario): SubscriptionPoolView {
  const first = account('default', {
    identity: data.long
      ? 'a-very-long-account-name-for-the-default-subscription@example.com'
      : 'first@example.com',
    usage: { claude: defaultUsage },
  });
  const second = account('work', {
    identity: data.long
      ? 'another-very-long-account-name-for-work@example.com'
      : 'second@example.com',
    paused: data.states || data.singleAdded === 'paused',
    status: data.singleAdded === 'signed-out' ? 'signed-out' : 'ready',
    usage:
      data.missingUsage || data.singleAdded === 'signed-out'
        ? undefined
        : { claude: claude(12, 40, null) },
  });
  return {
    providerId: 'anthropic',
    configured: !data.single,
    strategy: 'expiring',
    accounts: data.singleAdded
      ? [account('default', { status: 'signed-out' }), second]
      : data.single
        ? [first]
        : data.states
          ? [
              first,
              second,
              account('home', { identity: 'third@example.com', status: 'signed-out' }),
            ]
          : [first, second],
  };
}

void mountPage({
  host: (ctx) => ({
    providerGroup: {
      command: async (command: { action: string }) => {
        if (command.action === 'list') return { anthropic: groupView(ctx.data).config };
        if (command.action === 'get' || command.action === 'remote-view') return groupView(ctx.data);
        throw new Error(`Unexpected group write: ${command.action}`);
      },
      onChanged: subscription('groupChanged'),
    },
    subscriptionAccounts: {
      command: () => readAccounts(ctx.data as AccountScenario),
      onChanged: subscription('subscriptionAccounts'),
    },
    maker: {
      usage: {
        getClaudeSubscription: async () => defaultUsage,
        onClaudeSubscriptionChanged: subscription('claudeUsage'),
      },
    },
    deviceLink: {
      listDevices: async () => ({ devices: ['group-host', 'group-peer'].map((deviceId, index) => ({
        deviceId, name: `Demo computer ${index === 0 ? 'A' : 'B'}`, platform: 'darwin', isSelf: false,
        online: true, remoteControlEnabled: true, controlEnabled: true, appVersion: '0.1.130',
      })) }),
      getState: async () => ({ linkStatus: 'online' }),
      invoke: async (deviceId: string, channel: string) => {
        if (deviceId !== 'group-host' && deviceId !== 'group-peer') throw new Error(`Unexpected device: ${deviceId}`);
        const data = ctx.data as AccountScenario;
        const peerCount = deviceId === 'group-peer' ? data.peerAccounts : undefined;
        const count = peerCount ?? (data.peerAccounts ? 1 : pool(data).accounts.length);
        if (channel === 'maker:provider:list') return { providers: [{
          id: 'anthropic', name: 'Anthropic', source: 'builtin', connected: true,
          agents: ['claude'], models: {}, auth: { method: 'oauth', native: 'claude' }, routing: {},
          ...catalogAccountMetadata(data, count),
        }] };
        if (channel === 'maker:usage:claude-subscription') return defaultUsage;
        if (channel === 'maker:subscription-accounts') {
          if (!peerCount) return readAccounts(data);
          return {
            ...pool({}),
            accounts: Array.from({ length: peerCount }, (_, index) => account(`demo-${index + 1}`, {
              identity: `demo-${index + 1}@example.com`,
              usage: { claude: claude(15 + index * 15, 34 + index * 12, null) },
            })),
          };
        }
        throw new Error(`Unexpected remote read: ${channel}`);
      },
      onRemotePush: subscription('devicePush'),
      onPresenceChanged: subscription('devicePresence'),
      onStatusChanged: subscription('deviceStatus'),
      onControlTargetChanged: subscription('deviceControl'),
    },
    providerShare: {
      command: async (command: { action: string; favoriteRecovery?: { ownerStamp: unknown } }) =>
        command.action === 'received-snapshot'
          ? { ownerStamp: command.favoriteRecovery?.ownerStamp, received: [], confirmedRegions: [] }
          : [],
      onReceivedChanged: subscription('receivedShares'),
    },
  }),
  render: (ctx) => (
    <main data-pending-accounts={ctx.data.pending || undefined} data-peer-accounts={ctx.data.peerAccounts} className="mx-auto w-full min-w-0 max-w-[900px] p-4">
      {ctx.data.remote ? (
        <RemoteProviderGroupMembers deviceId="group-host" providerId="anthropic" config={groupView(ctx.data).config!} />
      ) : <ProviderGroupSection providerId="anthropic" providerName="Anthropic" />}
    </main>
  ),
});
