const ENABLED = typeof __DEV__ !== 'undefined' && __DEV__ && process.env.EXPO_PUBLIC_CINDY_PROVIDER_SHARE_DEMO === '1';

const PROVIDER_ID = 'anthropic';
const LINK_ID = 'f'.repeat(64);
const UNUSED_LINK_ID = 'e'.repeat(64);

interface DemoPerson { displayName: string; avatarUrl: null; region: 'global' }
const person = (displayName: string): DemoPerson => ({ displayName, avatarUrl: null, region: 'global' });

let members = [
  { ...person('Abu'), memberId: 'demo-member-abu', status: 'active', joinedAt: '2026-11-02T03:00:00.000Z', note: null, runningTasks: 2 },
  { ...person('Dash'), memberId: 'demo-member-dash', status: 'active', joinedAt: '2026-11-08T09:30:00.000Z', note: '设计组', runningTasks: 0 },
  { ...person('LiZi'), memberId: 'demo-member-lizi', status: 'paused', joinedAt: '2026-11-15T12:00:00.000Z', note: null, runningTasks: 0 },
];
interface DemoRequest extends DemoPerson { requestId: string; linkId?: string; pairingCode: string; createdAt: string; expiresAt: string }
interface DemoUnusedLink { linkId: string; createdAt: string; expiresAt: string }
let requests: DemoRequest[] = [];
let unusedLinks: DemoUnusedLink[] = [
  {
    linkId: UNUSED_LINK_ID,
    createdAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 22 * 60 * 60_000).toISOString(),
  },
];

function pendingRequests() {
  return requests;
}

const groupMembers = [
  { key: 'local', kind: 'local', agentDeviceId: null, providerId: PROVIDER_ID, label: 'Mac Studio', state: 'full', running: 6 },
  { key: 'device:demo-macbook:anthropic', kind: 'device', agentDeviceId: 'demo-macbook', providerId: PROVIDER_ID, label: 'MacBook Pro', state: 'available', running: 3 },
  { key: 'device:demo-mini:anthropic', kind: 'device', agentDeviceId: 'demo-mini', providerId: PROVIDER_ID, label: 'Mac mini', state: 'cooling', running: 0,
    usageLimit: { resetAtMs: Date.now() + 26 * 3_600_000 } },
  { key: 'share:demo-share:anthropic', kind: 'share', agentDeviceId: 'share:demo-share', providerId: PROVIDER_ID, label: 'Shared computer', state: 'available', running: 1,
    ownerName: 'Taylor' },
];

function quota(deviceId: string) {
  const window = (kind: 'session' | 'week', remainingPercent: number, hours: number, windowMinutes: number) => ({
    kind, label: null, remainingPercent, resetsAt: Date.now() + hours * 3_600_000, windowMinutes,
  });
  const account = (session: number, week: number) => ({
    state: 'ready', updatedAt: Date.now(), balance: null,
    windows: [window('session', session, 2.5, 300), window('week', week, 74, 10_080)],
  });
  if (deviceId === 'demo-mini') return account(0, 6);
  if (deviceId === 'demo-macbook') return { ...account(64, 41), accounts: [account(64, 41), account(88, 23)] };
  return account(18, 72);
}

export function providerShareVisualProviders(): unknown[] {
  if (!ENABLED) return [];
  return [{
    id: PROVIDER_ID,
    name: 'Anthropic',
    source: 'builtin',
    agents: ['claude-code'],
    models: [],
    auth: { method: 'oauth' },
    connected: true,
    remoteInvocationEnabled: true,
    group: { strategy: 'least', autoSwitch: true, members: groupMembers.map(({ key, kind, agentDeviceId, providerId }) => ({ key, kind, agentDeviceId, providerId, limit: 6, weight: 1, paused: false })) },
  }];
}

export function providerShareVisualInvoke(deviceId: string, raw: unknown): unknown | undefined {
  if (!ENABLED || !raw || typeof raw !== 'object') return undefined;
  const request = raw as {
    action?: string;
    providerId?: string;
    command?: { action?: string; providerId?: string; requestId?: string; linkId?: string; memberId?: string; status?: 'pause' | 'resume' | 'remove' };
  };
  if (request.action === 'view') {
    return {
      providerId: request.providerId,
      config: { strategy: 'least', autoSwitch: true, members: groupMembers.map(({ key, kind, agentDeviceId, providerId }) => ({ key, kind, agentDeviceId, providerId, limit: 6, weight: 1, paused: false })) },
      members: groupMembers.map(({ agentDeviceId: _agent, providerId: _provider, ...status }) => ({ ...status, limit: 6, limitSet: true, weight: 1, paused: false })),
    };
  }
  if (request.action !== 'manage-share' || !request.command) return undefined;
  const command = request.command;
  const reply = (result: unknown) => ({ result, respondedAt: Date.now() });
  switch (command.action) {
    case 'owned':
      return reply({
        ready: true,
        includeUsage: false,
        shares: [{
          shareId: 'demo-share-anthropic',
          providerId: PROVIDER_ID,
          providerLabel: 'Anthropic',
          createdAt: '2026-11-01T00:00:00.000Z',
          members,
          requests: pendingRequests(),
          links: unusedLinks,
        }],
      });
    case 'quota-account':
      return reply(quota(deviceId));
    case 'create-link': {
      const expiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
      const createdAt = new Date().toISOString();
      unusedLinks = [{ linkId: LINK_ID, createdAt, expiresAt }, ...unusedLinks.filter((entry) => entry.linkId !== LINK_ID)];
      return reply({ link: 'https://cindy.example.invalid/provider-share#demo-link-not-usable', linkId: LINK_ID, expiresAt });
    }
    case 'revoke-link':
      unusedLinks = unusedLinks.filter((entry) => entry.linkId !== command.linkId);
      return reply({ ok: true });
    case 'set-member': {
      if (command.status === 'remove') {
        members = members.filter((entry) => entry.memberId !== command.memberId);
      } else if (command.status === 'pause' || command.status === 'resume') {
        members = members.map((entry) => entry.memberId === command.memberId
          ? { ...entry, status: command.status === 'pause' ? 'paused' : 'active' }
          : entry);
      }
      return reply({ ok: true });
    }
    case 'approve':
    case 'reject': {
      const target = requests.find((entry) => entry.requestId === command.requestId);
      if (!target) throw new Error('[NOT_FOUND] The share request or member is no longer on this computer');
      requests = requests.filter((entry) => entry !== target);
      if (command.action === 'approve') {
        members = [...members, { ...person(target.displayName), memberId: `demo-member-${target.requestId}`, status: 'active', joinedAt: new Date().toISOString(), note: null, runningTasks: 0 }];
      }
      return reply({ ok: true });
    }
    default:
      throw new Error('[INVALID_PARAMS] Unknown command');
  }
}
