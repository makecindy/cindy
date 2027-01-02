import { describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers/registry';

import {
  ShareManagementError,
  classifyShareManagementError,
  createShareLink,
  decideShareRequest,
  parseCreatedShareLink,
  parseShareGroupView,
  parseShareQuotaAccounts,
  readOwnedShares,
  revokeShareLink,
  setShareMemberStatus,
  type ShareGroupMember,
  type ShareManagementInvoke,
} from '@/provider-share/providerShareManagement';
import {
  formatShareCountdown,
  formatShareExpiry,
  pluginEngineShareLinkGate,
  shareLinkGate,
  shareMemberStatus,
  shareablePluginEngines,
  shareableProviderOptions,
  shareableProviders,
  sharedProviderRows,
  sharesClaudeLoginEmail,
} from '@/provider-share/providerShareManagementPresentation';
import type { MobilePluginEngine } from '@/session/pluginEngines';

const LINK_ID = 'a'.repeat(64);
const request = (overrides: Record<string, unknown> = {}) => ({
  requestId: 'req-1',
  displayName: 'Mallory',
  avatarUrl: 'https://cdn.example.invalid/a.png',
  region: 'global',
  pairingCode: '4821',
  linkId: LINK_ID,
  createdAt: '2026-11-24T08:00:00.000Z',
  expiresAt: '2026-11-25T08:00:00.000Z',
  ...overrides,
});
const owned = (requests: unknown[], members: unknown[] = []) => ({
  result: {
    ready: true,
    shares: [{ shareId: 'share-1', providerId: 'anthropic', providerLabel: 'Anthropic', createdAt: '2026-11-01T00:00:00.000Z', members, requests }],
  },
  respondedAt: 1,
});
const people = (count: number) => Array.from({ length: count }, (_, index) => ({
  memberId: `m-${index}`, displayName: `Person ${index}`, avatarUrl: null, region: 'global', status: 'active', joinedAt: '2026-11-02T00:00:00.000Z',
}));
const replying = (reply: unknown) => vi.fn(async () => reply) as unknown as ShareManagementInvoke & ReturnType<typeof vi.fn>;
const failing = (error: unknown) => vi.fn(async () => { throw error; }) as unknown as ShareManagementInvoke;
const codeOf = (promise: Promise<unknown>) => promise.then(
  () => 'resolved',
  (error: unknown) => (error instanceof ShareManagementError ? error.code : `unexpected: ${String(error)}`),
);

describe('reading shares from the provider computer', () => {
  it('asks for the snapshot without usage and keeps requests in arrival order', async () => {
    const invoke = replying(owned(
      [request({ requestId: 'late', createdAt: '2026-11-24T09:00:00.000Z' }), request({ avatarUrl: 'http://insecure.example.invalid/a.png' })],
      [{ memberId: 'm-1', displayName: 'Bob', avatarUrl: null, region: 'global', status: 'paused', joinedAt: '2026-11-02T00:00:00.000Z', note: 'QA', runningTasks: 2 }],
    ));
    const [share] = await readOwnedShares(invoke, 'host-1');
    expect(invoke).toHaveBeenCalledWith('host-1', 'provider-group:remote', [
      { action: 'manage-share', command: { action: 'owned', range: '7d', includeUsage: false } },
    ], undefined);
    expect(share.requests.map((entry) => entry.requestId)).toEqual(['req-1', 'late']);
    expect(share.requests[0]).toMatchObject({ pairingCode: '4821', linkId: LINK_ID, avatarUrl: null });
    expect(share.members).toEqual([{ memberId: 'm-1', displayName: 'Bob', avatarUrl: null, status: 'paused', note: 'QA', runningTasks: 2 }]);
  });

  it('accepts rosters as large as the sharing protocol allows', async () => {
    const [share] = await readOwnedShares(replying(owned([request()], people(10_000))), 'host-1');
    expect(share.members).toHaveLength(10_000);
    const shares = Array.from({ length: 300 }, (_, index) => ({
      shareId: `share-${index}`, providerId: `provider-${index}`, providerLabel: `Provider ${index}`, createdAt: '2026-11-01T00:00:00.000Z', members: [], requests: [],
    }));
    expect(await readOwnedShares(replying({ result: { ready: true, shares }, respondedAt: 1 }), 'host-1')).toHaveLength(300);
  });

  it.each([
    ['a pairing code that is not four digits', owned([request({ pairingCode: '48a1' })]), 'failed'],
    ['a roster beyond what the sharing protocol accepts', owned([], people(10_001)), 'failed'],
    ['a link id that is not a digest', owned([request({ linkId: 'short' })]), 'failed'],
    ['a reply without the response time', { result: { ready: true, shares: [] } }, 'failed'],
    ['a sharing service that is not ready yet', { result: { ready: false, shares: [] }, respondedAt: 1 }, 'not-ready'],
  ])('rejects the whole snapshot for %s', async (_case, reply, code) => {
    expect(await codeOf(readOwnedShares(replying(reply), 'host-1'))).toBe(code);
  });

  it.each([
    [Object.assign(new Error("channel 'provider-group:remote' not allowed"), { code: 'CHANNEL_NOT_ALLOWED' }), 'needs-update'],
    [new Error('[INVALID_PARAMS] Unknown command'), 'needs-update'],
    [new Error('[INVALID_PARAMS] unknown provider group action'), 'needs-update'],
    [new Error('[UNSUPPORTED_CAPABILITY] Remote share links require an update to the provider share server'), 'needs-update'],
    [new Error('[NOT_FOUND] The share request or member is no longer on this computer'), 'not-found'],
    [new Error('[UNAVAILABLE] provider groups are not ready yet'), 'not-ready'],
    [Object.assign(new Error('device offline'), { code: 'DEVICE_OFFLINE' }), 'offline'],
    [Object.assign(new Error('timed out'), { code: 'INVOKE_TIMEOUT' }), 'offline'],
    [new Error('[PRECONDITION_FAILED] The account changed during provider management'), 'failed'],
  ])('classifies %s', (error, code) => {
    expect(classifyShareManagementError(error)).toBe(code);
  });
});

describe('creating a share link', () => {
  it('converts 24h and legacy 5m expiry to the phone clock without truncating 24h links', () => {
    const hostNow = Date.parse('2026-11-24T09:00:00.000Z');
    const phoneNow = Date.parse('2026-11-24T08:00:00.000Z');
    const created24h = parseCreatedShareLink({
      result: { link: 'https://cindy.example.invalid/share#secret', linkId: LINK_ID, expiresAt: new Date(hostNow + 24 * 60 * 60_000).toISOString() },
      respondedAt: hostNow,
    }, phoneNow);
    expect(created24h).toEqual({ link: 'https://cindy.example.invalid/share#secret', linkId: LINK_ID, expiresAtMs: phoneNow + 24 * 60 * 60_000 });
    const createdLegacy = parseCreatedShareLink({
      result: { link: 'https://cindy.example.invalid/share#secret', linkId: LINK_ID, expiresAt: new Date(hostNow + 295_000).toISOString() },
      respondedAt: hostNow,
    }, phoneNow);
    expect(createdLegacy).toEqual({ link: 'https://cindy.example.invalid/share#secret', linkId: LINK_ID, expiresAtMs: phoneNow + 295_000 });
  });

  it('parses optional unused links, revokes links, and updates member status', async () => {
    const [withLinks] = await readOwnedShares(replying({
      result: {
        ready: true,
        shares: [{
          shareId: 'share-1', providerId: 'anthropic', providerLabel: 'Anthropic', createdAt: '2026-11-01T00:00:00.000Z',
          members: [], requests: [],
          links: [{ linkId: LINK_ID, createdAt: '2026-11-24T08:00:00.000Z', expiresAt: '2026-11-25T08:00:00.000Z' }],
        }],
      },
      respondedAt: 1,
    }), 'host-1');
    expect(withLinks.links).toEqual([{
      linkId: LINK_ID,
      createdAtMs: Date.parse('2026-11-24T08:00:00.000Z'),
      expiresAtMs: Date.parse('2026-11-25T08:00:00.000Z'),
    }]);

    const invoke = replying({ result: { ok: true }, respondedAt: 1 });
    await revokeShareLink(invoke, 'host-1', LINK_ID);
    expect(invoke).toHaveBeenLastCalledWith('host-1', 'provider-group:remote', [
      { action: 'manage-share', command: { action: 'revoke-link', linkId: LINK_ID } },
    ], undefined);

    await setShareMemberStatus(invoke, 'host-1', 'm-1', 'pause');
    expect(invoke).toHaveBeenLastCalledWith('host-1', 'provider-group:remote', [
      { action: 'manage-share', command: { action: 'set-member', memberId: 'm-1', status: 'pause' } },
    ], undefined);

    const t = (key: string, opts?: Record<string, unknown>) => opts ? `${key}:${JSON.stringify(opts)}` : key;
    expect(formatShareCountdown(24 * 60 * 60_000)).toBe('24:00:00');
    expect(formatShareExpiry(24 * 60 * 60_000, t)).toBe('providerShare.manage.link.expiresInHours:{"hours":24}');
    expect(formatShareExpiry(295_000, t)).toBe('providerShare.manage.link.expiresIn:{"time":"4:55"}');
  });

  it.each([
    ['no link id', { link: 'https://cindy.example.invalid/share#secret', expiresAt: '2026-11-24T08:05:00.000Z' }, 'needs-update'],
    ['an empty link', { link: '', linkId: LINK_ID, expiresAt: '2026-11-24T08:05:00.000Z' }, 'failed'],
    ['an unreadable expiry', { link: 'https://cindy.example.invalid/share#secret', linkId: LINK_ID, expiresAt: 'soon' }, 'failed'],
  ])('reports %s', async (_case, result, code) => {
    expect(await codeOf(createShareLink(replying({ result, respondedAt: Date.now() }), 'host-1', 'anthropic'))).toBe(code);
  });
});

describe('deciding a request', () => {
  it('sends the decision once, fenced right before sending', async () => {
    const invoke = replying({ result: { ok: true }, respondedAt: 1 });
    const preSend = vi.fn();
    await decideShareRequest(invoke, 'host-1', 'req-1', 'approve', preSend);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('host-1', 'provider-group:remote', [
      { action: 'manage-share', command: { action: 'approve', requestId: 'req-1' } },
    ], { preSend });
  });

  it('does not report success for a reply that is not an acknowledgement', async () => {
    expect(await codeOf(decideShareRequest(replying({ result: null, respondedAt: 1 }), 'host-1', 'req-1', 'reject'))).toBe('failed');
    expect(await codeOf(decideShareRequest(failing(new Error('[NOT_FOUND] gone')), 'host-1', 'req-1', 'reject'))).toBe('not-found');
  });
});

describe('group view and quota', () => {
  const status = (key: string, kind: string, extra: Record<string, unknown> = {}) => ({
    key, kind, label: `computer ${key}`, state: 'available', running: 0, limit: 4, weight: 1, paused: false, ...extra,
  });
  const member = (key: string, kind: string, agentDeviceId: string | null, providerId: string) => ({
    key, kind, agentDeviceId, providerId, limit: 4, weight: 1, paused: false,
  });

  it('reads each computer quota from where its account lives', () => {
    const view = parseShareGroupView({
      providerId: 'anthropic',
      config: {
        strategy: 'least',
        autoSwitch: true,
        members: [
          member('local', 'local', null, 'anthropic'),
          member('device:macbook:anthropic-2', 'device', 'macbook', 'anthropic-2'),
          member('share:s9:anthropic', 'share', 'share:s9', 'anthropic'),
        ],
      },
      members: [
        status('local', 'local', { state: 'full', running: 6 }),
        status('device:macbook:anthropic-2', 'device', { state: 'cooling', usageLimit: { resetAtMs: 9_000 } }),
        status('share:s9:anthropic', 'share', { ownerName: 'Taylor' }),
        status('device:removed:x', 'device'),
      ],
    }, 'studio');
    expect(view?.grouped).toBe(true);
    expect(view?.members.map((entry) => [entry.key, entry.quotaTarget])).toEqual([
      ['local', { deviceId: 'studio', providerId: 'anthropic' }],
      ['device:macbook:anthropic-2', { deviceId: 'macbook', providerId: 'anthropic-2' }],
      ['share:s9:anthropic', null],
    ]);
    expect(view?.members[1]).toMatchObject({ quotaExhausted: true, quotaResetAtMs: 9_000 });
  });

  it('keeps a shared-in computer the provider computer cannot name, and the rest of the group', () => {
    const view = parseShareGroupView({
      providerId: 'anthropic',
      config: {
        members: [
          member('local', 'local', null, 'anthropic'),
          member('share:gone:anthropic', 'share', 'share:gone', 'anthropic'),
          member('share:slow:anthropic', 'share', 'share:slow', 'anthropic'),
        ],
      },
      members: [
        status('local', 'local'),
        status('share:gone:anthropic', 'share', { label: '', state: 'unavailable', reason: 'share-removed' }),
        status('share:slow:anthropic', 'share', { label: '', state: 'offline' }),
      ],
    }, 'studio');
    expect(view?.members.map((entry) => [entry.key, entry.label, entry.ownerName, entry.state, entry.reason])).toEqual([
      ['local', 'computer local', null, 'available', null],
      ['share:gone:anthropic', '', null, 'unavailable', 'share-removed'],
      ['share:slow:anthropic', '', null, 'offline', null],
    ]);
  });

  it.each([
    ['a provider without a group', { providerId: 'anthropic', config: null, members: [] }, { grouped: false, members: [] }],
    ['a state this version does not know', {
      providerId: 'anthropic',
      config: { members: [member('local', 'local', null, 'anthropic')] },
      members: [status('local', 'local', { state: 'hibernating' })],
    }, null],
    ['a computer of this account without a name', {
      providerId: 'anthropic',
      config: { members: [member('device:macbook:anthropic', 'device', 'macbook', 'anthropic')] },
      members: [status('device:macbook:anthropic', 'device', { label: '' })],
    }, null],
  ])('handles %s', (_case, raw, expected) => {
    expect(parseShareGroupView(raw, 'studio')).toEqual(expected);
  });

  it('lists every pooled account, or the single account an older computer returns', () => {
    const account = (remainingPercent: number) => ({
      state: 'ready', updatedAt: 1, balance: null,
      windows: [{ kind: 'week', label: null, remainingPercent, resetsAt: 5_000, windowMinutes: 10_080 }],
    });
    expect(parseShareQuotaAccounts({ ...account(40), accounts: [account(40), account(140)] })?.map((entry) => entry.windows[0].remainingPercent))
      .toEqual([40, 100]);
    expect(parseShareQuotaAccounts(account(12))).toHaveLength(1);
    expect(parseShareQuotaAccounts({ state: 'offline', updatedAt: null, windows: [], balance: null }))
      .toEqual([{ state: 'offline', windows: [], balance: null }]);
    expect(parseShareQuotaAccounts({ state: 'plenty', windows: [] })).toBeNull();
  });
});

describe('what the phone lists and allows', () => {
  const provider = (overrides: Partial<ProviderView> = {}) => ({
    id: 'anthropic', name: 'Anthropic', source: 'builtin', connected: true, remoteInvocationEnabled: true,
    auth: { method: 'oauth' }, ...overrides,
  }) as unknown as ProviderView;
  const share = (providerId: string, members: number, requests: number) => ({
    shareId: `share-${providerId}`, providerId, providerLabel: providerId,
    members: Array.from({ length: members }, (_, index) => ({
      memberId: `m-${index}`, displayName: 'Bob', avatarUrl: null, status: 'active' as const, note: null, runningTasks: 0,
    })),
    requests: Array.from({ length: requests }, (_, index) => ({
      requestId: `r-${index}`, linkId: null, displayName: 'Eve', avatarUrl: null, pairingCode: '0000', createdAtMs: index,
    })),
  });

  const pluginEngine = (overrides: Partial<MobilePluginEngine> = {}): MobilePluginEngine => ({
    key: '_root__cindy-antigravity-acp:agy',
    providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
    name: 'Antigravity',
    availability: { state: 'available' },
    remoteUse: { supported: true, enabled: true, shareSupported: true },
    models: [],
    permissionModes: [{ id: 'ask', displayName: 'Default permissions' }],
    defaultPermissionMode: 'ask',
    ...overrides,
  });

  it('lists shares that have people or pending requests, including plugin providers, with pending first', () => {
    expect(sharedProviderRows([
      share('openai', 2, 0),
      share('link-only', 0, 0),
      share('acp-plugin:demo:engine', 3, 1),
      share('anthropic', 0, 1),
    ]).map((entry) => entry.providerId)).toEqual(['acp-plugin:demo:engine', 'anthropic', 'openai']);
  });

  it.each([
    [{ catalogReady: false, provider: provider() }, 'checking'],
    [{ catalogReady: true, provider: undefined }, 'missing'],
    [{ catalogReady: true, provider: provider({ connected: false }) }, 'disconnected'],
    [{ catalogReady: true, provider: provider({ suspended: true }) }, 'disconnected'],
    [{ catalogReady: true, provider: provider({ remoteInvocationEnabled: false }) }, 'invocation-off'],
    [{ catalogReady: true, provider: provider() }, 'ready'],
  ])('gates link creation %#', (input, gate) => {
    expect(shareLinkGate(input)).toBe(gate);
  });

  it.each([
    [{ catalogReady: false, engine: pluginEngine() }, 'checking'],
    [{ catalogReady: true, engine: undefined }, 'missing'],
    [{ catalogReady: true, engine: pluginEngine({ availability: { state: 'unavailable' } }) }, 'disconnected'],
    [{ catalogReady: true, engine: pluginEngine({ remoteUse: { supported: true, enabled: true, shareSupported: false } }) }, 'unsupported'],
    [{ catalogReady: true, engine: pluginEngine({ remoteUse: { supported: true, enabled: false, shareSupported: true } }) }, 'invocation-off'],
    [{ catalogReady: true, engine: pluginEngine() }, 'ready'],
  ])('gates plugin engine link creation %#', (input, gate) => {
    expect(pluginEngineShareLinkGate(input)).toBe(gate);
  });

  it('offers only providers and plugin engines that can be shared right now', () => {
    expect(shareableProviders([
      provider(),
      provider({ id: 'openai', remoteInvocationEnabled: false }),
      provider({ id: 'acp-plugin:demo:engine' }),
      provider({ id: 'legacy', subscriptionPoolAlias: true }),
    ]).map((entry) => entry.id)).toEqual(['anthropic']);

    const engines = [
      pluginEngine(),
      pluginEngine({ providerId: 'acp-plugin:demo:off', remoteUse: { supported: true, enabled: false, shareSupported: true } }),
      pluginEngine({ providerId: 'acp-plugin:demo:noshare', remoteUse: { supported: true, enabled: true, shareSupported: false } }),
      pluginEngine({ providerId: 'acp-plugin:demo:suspended', availability: { state: 'unavailable' } }),
      pluginEngine({ providerId: 'acp-plugin:demo:agy~12345678', accountProviderOf: 'demo:agy' }),
    ];
    expect(shareablePluginEngines(engines).map((entry) => entry.providerId)).toEqual([
      'acp-plugin:_root__cindy-antigravity-acp:agy',
    ]);
    expect(shareableProviderOptions([provider()], engines)).toEqual([
      { id: 'anthropic', name: 'Anthropic' },
      { id: 'acp-plugin:_root__cindy-antigravity-acp:agy', name: 'Antigravity' },
    ]);
  });

  it('warns about the Claude sign-in email only for Claude subscription logins', () => {
    expect(sharesClaudeLoginEmail(provider())).toBe(true);
    expect(sharesClaudeLoginEmail(provider({ id: 'claude-second', auth: { method: 'oauth', native: 'claude' } } as unknown as Partial<ProviderView>))).toBe(true);
    expect(sharesClaudeLoginEmail(provider({ id: 'openai' }))).toBe(false);
    expect(sharesClaudeLoginEmail(provider({ auth: { method: 'apiKey' } } as unknown as Partial<ProviderView>))).toBe(false);
    expect(sharesClaudeLoginEmail(undefined)).toBe(false);
  });

  it.each([
    [{ state: 'available', running: 0 }, { key: 'status.idle', tone: 'ready' }],
    [{ state: 'available', running: 3 }, { key: 'runningCount', count: 3, tone: 'busy' }],
    [{ state: 'cooling', quotaExhausted: false }, { key: 'status.cooling', tone: 'muted' }],
    [{ state: 'cooling', quotaExhausted: true, quotaResetAtMs: 5_000 }, { key: 'status.quotaExhausted', resetAtMs: 5_000, tone: 'muted' }],
    [{ state: 'cooling', quotaExhausted: true, quotaResetAtMs: 500 }, { key: 'status.quotaExhausted', tone: 'muted' }],
    [{ state: 'unavailable', reason: 'provider-off' }, { key: 'status.unavailable.provider-off', tone: 'off' }],
  ])('words a computer status %#', (overrides, expected) => {
    const base: ShareGroupMember = {
      key: 'local', kind: 'local', label: 'studio', providerName: null, ownerName: null, state: 'available', reason: null,
      running: 0, coolingUntilMs: null, quotaExhausted: false, quotaResetAtMs: null, quotaTarget: null,
    };
    expect(shareMemberStatus({ ...base, ...overrides } as ShareGroupMember, 1_000)).toEqual(expected);
  });
});
