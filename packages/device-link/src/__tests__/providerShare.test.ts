import { describe, expect, it } from 'vitest';

import { createProviderShareApi, isProviderShareInvitation } from '../providerShareApi.js';
import {
  decodeScopedEnvelope,
  encodeProviderShareEnvelope,
  encodeScopedEnvelope,
} from '../providerShareEnvelope.js';
import {
  PROVIDER_SHARE_LINK_TTL_MS,
  buildProviderShareLink,
  parseProviderShareInvitationIntent,
  parseProviderShareLink,
  providerShareLinkRegion,
} from '../providerShareInvitation.js';
import { isProviderSharePeer, parseProviderSharePeer, providerShareGuestPeer, providerShareHostPeer } from '../providerSharePeer.js';
import { PROTOCOL_VERSION, isScopedPeer, type Envelope } from '../protocol.js';
import { parseSharedTaskPeer, sharedTaskHostPeer } from '../sharedTaskPeer.js';

const frame = (dst: string): Envelope => ({ v: PROTOCOL_VERSION, kind: 'invoke', id: 'request', dst, payload: { channel: 'maker:remote-agent:v1', args: [] } });
const BOTH = { sharedTask: true, providerShare: true };
const TOKEN = 'a'.repeat(43);

it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 120_001])('rejects an invalid membership continuity budget (%s)', async remainingMs => {
  const api = createProviderShareApi({ captureScope: () => ({ isCurrent: () => true }),
    request: async () => ({ shares: [], shareBudgets: [{ shareId: 'share-1', remainingMs }] }) });
  await expect(api.listOwned()).rejects.toThrow('Invalid provider share budget');
});

it('preserves a revocable local authority receipt without serializing it', async () => {
  let current = true;
  const api = createProviderShareApi({ captureScope: () => ({ isCurrent: () => true }),
    request: async () => ({ shares: [], authorityCurrent: () => current }) });
  const snapshot = await api.listOwned();
  expect(snapshot.authorityCurrent?.()).toBe(true);
  current = false;
  expect(snapshot.authorityCurrent?.()).toBe(false);
  expect(JSON.stringify(snapshot)).toBe('[]');
});

describe('provider share local handles', () => {
  it('removes organization branding from shared catalogs while preserving ordinary brands', async () => {
    const { scrubSharedProviderCatalog } = await import('../providerShareCatalog.js');
    const enterprise = { id: 'byok-test', source: 'organization', name: 'Team provider', logoKind: 'openai-spectrum', customIcon: '<svg/>' };
    const ordinary = { id: 'openai', source: 'builtin', name: 'OpenAI', logoKind: 'openai' };
    expect(scrubSharedProviderCatalog({ providers: [enterprise, ordinary] }).providers).toEqual([
      { id: enterprise.id, source: enterprise.source, name: enterprise.name }, ordinary,
    ]);
    const personal = { id: 'zhipu-home', name: 'GLM', source: 'user' };
    expect(scrubSharedProviderCatalog({ providers: [{ ...personal, logoKind: 'personal' }] }).providers).toEqual([personal]);
    expect(scrubSharedProviderCatalog({ providers: [{ ...personal, logoKind: 'mark-deepseek' }] }).providers).toEqual([personal]);
    expect(enterprise.logoKind).toBe('openai-spectrum');
  });
  it('round-trips host and guest keys and never collides with shared-task keys or device ids', () => {
    const host = providerShareHostPeer('share-1', 'desktop');
    const guest = providerShareGuestPeer('share-1', 'member-1', 'laptop');
    expect(parseProviderSharePeer(host)).toEqual({ shareId: 'share-1', role: 'host', deviceId: 'desktop' });
    expect(parseProviderSharePeer(guest)).toEqual({ shareId: 'share-1', role: 'guest', memberId: 'member-1', deviceId: 'laptop' });
    expect(host.length).toBeGreaterThan(128);
    const shared = sharedTaskHostPeer('share-1', 'desktop');
    expect(parseProviderSharePeer(shared)).toBeNull();
    expect(parseSharedTaskPeer(host)).toBeNull();
    expect(isProviderSharePeer('desktop')).toBe(false);
    expect(isScopedPeer(host)).toBe(true);
    expect(isScopedPeer(shared)).toBe(true);
    expect(isScopedPeer('desktop')).toBe(false);
  });
});

describe('provider share wire scope', () => {
  it('encodes to the physical device with a target scope and drops any client-supplied source', () => {
    const host = providerShareHostPeer('share-1', 'desktop');
    const out = encodeScopedEnvelope({ ...frame(host), src: 'me', providerShare: { shareId: 'x', target: { role: 'host' }, source: { role: 'host' } } }, BOTH);
    expect(out).toEqual({ ...frame('desktop'), providerShare: { shareId: 'share-1', target: { role: 'host' } } });
    expect(JSON.stringify(out)).not.toContain(host);
  });

  it('requires relay support and refuses a scope without a scoped peer', () => {
    expect(() => encodeProviderShareEnvelope(frame(providerShareHostPeer('share-1', 'desktop')), false)).toThrow(/provider-share-v1/);
    expect(() => encodeScopedEnvelope({ ...frame('desktop'), providerShare: { shareId: 's', target: { role: 'host' } } }, BOTH)).toThrow();
    expect(encodeScopedEnvelope(frame('desktop'), BOTH)).toEqual(frame('desktop'));
  });

  it('decodes relay-authored scopes into local keys and rejects frames with both scopes', () => {
    const inbound: Envelope = {
      ...frame('desktop'),
      src: 'laptop',
      providerShare: { shareId: 'share-1', target: { role: 'host' }, source: { role: 'guest', memberId: 'member-1' } },
    };
    expect(decodeScopedEnvelope(inbound, BOTH)).toMatchObject({
      src: providerShareGuestPeer('share-1', 'member-1', 'laptop'),
      dst: providerShareHostPeer('share-1', 'desktop'),
    });
    expect(decodeScopedEnvelope(inbound, { sharedTask: true, providerShare: false })).toBeNull();
    expect(decodeScopedEnvelope({ ...inbound, sharedTask: { sharedTaskId: 't', target: { role: 'host' } } }, BOTH)).toBeNull();
    expect(decodeScopedEnvelope({ ...inbound, providerShare: { shareId: 'share-1', target: { role: 'host' } } }, BOTH)).toBeNull();
  });
});

describe('provider share links', () => {
  const server = 'https://device-link.cindy.app';
  it('builds and parses fragment links and scheme intents', () => {
    const link = buildProviderShareLink(TOKEN, server, 'cindycn');
    expect(link).toBe(`${server}/provider-share/join#${TOKEN}?app=cindycn`);
    expect(parseProviderShareLink(`请打开 ${link} 。`)).toEqual({ invitation: TOKEN, server });
    expect(parseProviderShareInvitationIntent(`cindy://provider-share/join?invitation=${TOKEN}&server=${encodeURIComponent(server)}`))
      .toEqual({ invitation: TOKEN, server });
    expect(parseProviderShareInvitationIntent(`cindy://shared-task/join?invitation=${TOKEN}&server=${server}`)).toBeNull();
    expect(parseProviderShareInvitationIntent(`cindy://provider-share/join?invitation=${TOKEN}&server=${server}&x=1`)).toBeNull();
    expect(isProviderShareInvitation('short')).toBe(false);
  });

  it('accepts only official regions', () => {
    const intent = { invitation: TOKEN, server: 'https://device-link.cindy.com.cn' };
    expect(providerShareLinkRegion(intent, { global: server, cn: 'https://device-link.cindy.com.cn/' })).toBe('cn');
    expect(providerShareLinkRegion({ ...intent, server: 'https://evil.example' }, { global: server, cn: null })).toBeNull();
  });
});

describe('provider share api', () => {
  function api(response: unknown, calls: Array<{ path: string; body?: unknown }> = []) {
    return createProviderShareApi({
      request: async (path, options) => {
        calls.push({ path, body: options.body });
        return response;
      },
      captureScope: () => ({ isCurrent: () => true }),
    });
  }

  it('parses received shares strictly and keeps only nickname/avatar identity', async () => {
    const shares = await api({ shares: [{
      shareId: 's1', memberId: 'm1', providerId: 'cindy-ai', providerLabel: 'Cindy AI', hostDeviceId: 'desktop',
      deviceName: "Magi's Mac Mini", owner: { displayName: 'Magi', avatarUrl: 'https://cdn.example/a.png', region: 'global', email: 'x@y.z' },
      status: 'active', hostOnline: true, hostCapable: true,
    }] }).listReceived();
    expect(shares[0].owner).toEqual({ displayName: 'Magi', avatarUrl: 'https://cdn.example/a.png', region: 'global' });
  });

  it('keeps original host presence distinct from an authorized standby and accepts legacy servers', async () => {
    const row = { shareId: 's1', memberId: 'm1', providerId: 'p', providerLabel: 'Fake', hostDeviceId: 'primary', deviceName: 'Fake',
      owner: { displayName: 'Fake', avatarUrl: null, region: 'global' }, status: 'active', hostOnline: false, hostCapable: true };
    expect((await api({ shares: [{ ...row, standbyOnline: true }] }).listReceived())[0]).toMatchObject({ hostOnline: true, hostDeviceOnline: false, standbyOnline: true });
    const legacy = (await api({ shares: [row] }).listReceived())[0];
    expect(legacy.hostOnline).toBe(false);
    expect(legacy).not.toHaveProperty('hostDeviceOnline');
  });

  it('rejects malformed pairing codes and sends invitations only in the body', async () => {
    await expect(api({ requestId: 'r1', status: 'pending', pairingCode: '12a4', expiresAt: new Date().toISOString() })
      .sendRequest(TOKEN, 'card')).rejects.toThrow();
    const calls: Array<{ path: string; body?: unknown }> = [];
    await api({ requestId: 'r1', status: 'pending', pairingCode: '0042', expiresAt: new Date().toISOString() }, calls).sendRequest(TOKEN, 'card');
    expect(calls[0]).toEqual({ path: '/api/device-link/provider-shares/requests', body: { invitation: TOKEN, identityCard: 'card' } });
  });

  it.each([undefined, 'a'.repeat(64)])('accepts old and new link responses and preserves linkId %s', async (linkId) => {
    const expiresAt = new Date().toISOString();
    const result = await api({ shareId: 's1', invitation: TOKEN, expiresAt, linkId }).createLink({
      providerId: 'anthropic', providerLabel: 'Anthropic', deviceName: 'Computer', identityCard: 'card',
    });
    expect(result.linkId).toBe(linkId);
    const request = { requestId: 'r1', linkId, displayName: 'Guest', avatarUrl: null, region: 'global',
      pairingCode: '0042', createdAt: expiresAt, expiresAt };
    const shares = await api({ shares: [{ shareId: 's1', providerId: 'anthropic', providerLabel: 'Anthropic',
      hostDeviceId: 'desktop', createdAt: expiresAt, members: [], requests: [request] }] }).listOwned();
    expect(shares[0].requests[0].linkId).toBe(linkId);
  });

  it.each(['invalid', 'A'.repeat(64), 'a'.repeat(63), null])('rejects malformed linkId %s on links and owner requests', async (linkId) => {
    const expiresAt = new Date().toISOString();
    await expect(api({ shareId: 's1', invitation: TOKEN, expiresAt, linkId }).createLink({
      providerId: 'anthropic', providerLabel: 'Anthropic', deviceName: 'Computer', identityCard: 'card',
    })).rejects.toThrow('Invalid provider share link id');
    await expect(api({ shares: [{ shareId: 's1', providerId: 'anthropic', providerLabel: 'Anthropic',
      hostDeviceId: 'desktop', createdAt: expiresAt, members: [], requests: [{ requestId: 'r1', linkId,
        displayName: 'Guest', avatarUrl: null, region: 'global', pairingCode: '0042', createdAt: expiresAt, expiresAt }] }] })
      .listOwned()).rejects.toThrow('Invalid provider share link id');
  });

  it('uses a 24h link ttl, parses optional unused links on owned shares, and revokes links by digest', async () => {
    expect(PROVIDER_SHARE_LINK_TTL_MS).toBe(24 * 60 * 60_000);
    const createdAt = '2026-12-18T00:00:00.000Z';
    const expiresAt = '2026-12-19T00:00:00.000Z';
    const digest = 'b'.repeat(64);
    const withLinks = await api({ shares: [{ shareId: 's1', providerId: 'anthropic', providerLabel: 'Anthropic',
      hostDeviceId: 'desktop', createdAt, members: [], requests: [],
      links: [{ linkId: digest, createdAt, expiresAt }] }] }).listOwned();
    expect(withLinks[0].links).toEqual([{ linkId: digest, createdAt, expiresAt }]);
    const withoutLinks = await api({ shares: [{ shareId: 's1', providerId: 'anthropic', providerLabel: 'Anthropic',
      hostDeviceId: 'desktop', createdAt, members: [], requests: [] }] }).listOwned();
    expect(withoutLinks[0].links).toBeUndefined();
    const calls: Array<{ path: string; body?: unknown }> = [];
    const revoked = await api({ linkId: digest, status: 'withdrawn' }, calls).revokeLink(digest);
    expect(revoked).toEqual({ linkId: digest, status: 'withdrawn' });
    expect(calls[0]).toEqual({ path: `/api/device-link/provider-shares/links/${digest}/revoke`, body: {} });
    await expect(api({ linkId: digest, status: 'withdrawn' }).revokeLink('not-a-digest')).rejects.toThrow('Invalid provider share link id');
  });

  it('parses invitations separately from received shares, parses owned pendingAcceptance/ownerPaused, and accepts invitations', async () => {
    const invitedAt = '2026-12-28T00:00:00.000Z';
    const received = await api({
      shares: [],
      invitations: [{
        shareId: 's-inv',
        memberId: 'm-inv',
        providerId: 'anthropic',
        providerLabel: 'Claude',
        hostDeviceId: 'host-1',
        deviceName: 'Cindy',
        owner: { displayName: 'Owner', avatarUrl: null, region: 'cn' },
        invitedAt,
        ownerPaused: true,
      }],
    }).listReceived();
    expect(received).toHaveLength(0);
    expect(received.invitations).toEqual([{
      shareId: 's-inv',
      memberId: 'm-inv',
      providerId: 'anthropic',
      providerLabel: 'Claude',
      hostDeviceId: 'host-1',
      deviceName: 'Cindy',
      owner: { displayName: 'Owner', avatarUrl: null, region: 'cn' },
      invitedAt,
      ownerPaused: true,
    }]);

    const legacy = await api({ shares: [] }).listReceived();
    expect(legacy.invitations).toBeUndefined();

    const owned = await api({
      shares: [{
        shareId: 's1',
        providerId: 'anthropic',
        providerLabel: 'Claude',
        hostDeviceId: 'host-1',
        createdAt: invitedAt,
        members: [{
          memberId: 'm-pending',
          displayName: 'Colleague',
          avatarUrl: null,
          region: 'cn',
          status: 'paused',
          joinedAt: invitedAt,
          pendingAcceptance: true,
          ownerPaused: false,
        }],
        requests: [],
      }],
    }).listOwned();
    expect(owned[0].members[0]).toMatchObject({
      memberId: 'm-pending',
      status: 'paused',
      pendingAcceptance: true,
      ownerPaused: false,
    });

    const calls: Array<{ path: string; body?: unknown }> = [];
    const accepted = await api(
      { shareId: 's-inv', memberId: 'm-inv', status: 'active', ownerPaused: false },
      calls,
    ).acceptInvitation('m-inv');
    expect(accepted).toEqual({ shareId: 's-inv', memberId: 'm-inv', status: 'active', ownerPaused: false });
    expect(calls[0]).toEqual({ path: '/api/device-link/provider-shares/received/m-inv/accept', body: {} });
  });

  it('skips malformed invitations without breaking valid shares or other valid invitations', async () => {
    const invitedAt = '2026-12-28T00:00:00.000Z';
    const validShare = {
      shareId: 's-ok',
      memberId: 'm-ok',
      providerId: 'openai',
      providerLabel: 'OpenAI',
      hostDeviceId: 'host-1',
      deviceName: 'Cindy',
      owner: { displayName: 'Owner', avatarUrl: null, region: 'cn' },
      status: 'active',
      hostOnline: true,
      hostCapable: true,
    };
    const validInvitation = {
      shareId: 's-inv-good',
      memberId: 'm-inv-good',
      providerId: 'anthropic',
      providerLabel: 'Claude',
      hostDeviceId: 'host-1',
      deviceName: 'Cindy',
      owner: { displayName: 'Owner', avatarUrl: null, region: 'cn' },
      invitedAt,
      ownerPaused: false,
    };
    const received = await api({
      shares: [validShare],
      invitations: [
        null,
        { ...validInvitation, shareId: 'bad id with spaces' },
        { ...validInvitation, invitedAt: 'not-a-timestamp' },
        validInvitation,
      ],
    }).listReceived();
    expect(received).toHaveLength(1);
    expect(received[0].shareId).toBe('s-ok');
    expect(received.invitations).toEqual([validInvitation]);

    const nonArray = await api({
      shares: [validShare],
      invitations: 'unexpected',
    }).listReceived();
    expect(nonArray).toHaveLength(1);
    expect(nonArray.invitations).toEqual([]);
  });
});

describe('provider share received catalogs', () => {
  it('keeps well-formed entries, drops forged ids and avatars that are not https', async () => {
    const { parseProviderShareReceivedCatalogs } = await import('../providerShareCatalog.js');
    const entry = {
      agentDeviceId: 'share:s1', shareId: 's1', providerId: 'anthropic', providerLabel: 'Anthropic', deviceName: 'Mac',
      owner: { displayName: 'Magi', avatarUrl: 'http://cdn.example/a.png', email: 'x@y.z' }, status: 'active', hostOnline: true,
      catalog: { providers: [] },
    };
    const parsed = parseProviderShareReceivedCatalogs({ shares: [entry, { ...entry, agentDeviceId: 'owner-mac' }, { bogus: true }] });
    expect(parsed).toEqual([{ ...entry, owner: { displayName: 'Magi', avatarUrl: null } }]);
    expect(parseProviderShareReceivedCatalogs(null)).toEqual([]);
  });

  it('keeps a matching favorite identity and drops a mismatched one without dropping the catalog', async () => {
    const { parseProviderShareReceivedCatalogs } = await import('../providerShareCatalog.js');
    const entry = {
      agentDeviceId: 'share:s1', shareId: 's1', providerId: 'anthropic', providerLabel: 'Anthropic', deviceName: 'Mac',
      owner: { displayName: 'Magi', avatarUrl: null }, status: 'active', hostOnline: true, catalog: { providers: [] },
    };
    const favoriteSource = { shareId: 's1', memberId: 'member-1', providerId: 'anthropic', owner: { region: 'global' } };
    const [matched, mismatched, malformed] = parseProviderShareReceivedCatalogs({ shares: [
      { ...entry, favoriteSource },
      { ...entry, favoriteSource: { ...favoriteSource, memberId: 'other', shareId: 'other' } },
      { ...entry, favoriteSource: { shareId: 's1', memberId: '', providerId: 'anthropic', owner: { region: 'global' } } },
    ] });
    expect(matched?.favoriteSource).toEqual(favoriteSource);
    expect(mismatched?.favoriteSource).toBeUndefined();
    expect(malformed?.favoriteSource).toBeUndefined();
    expect(mismatched?.providerId).toBe('anthropic');
  });
});

describe('provider share identity scrubbing', () => {
  it.each(['Cindy AI · 个人', 'Cindy AI · 心动', 'Cindy AI · Example Studio'])('removes membership identity from shared labels and catalogs: %s', async (name) => {
    const { scrubProviderShareLabel, scrubSharedProviderCatalog, parseProviderShareReceivedCatalogs } = await import('../providerShareCatalog.js');
    const provider = { id: 'xd', name, logoKind: 'xd' };
    expect(scrubProviderShareLabel(name)).toBe('Cindy AI');
    expect(scrubSharedProviderCatalog({ providers: [provider] })).toEqual({ providers: [{ id: 'xd', name: 'Cindy AI' }] });
    const [entry] = parseProviderShareReceivedCatalogs({ shares: [{
      agentDeviceId: 'share:s1', shareId: 's1', providerId: 'xd', providerLabel: name, deviceName: 'Cindy',
      owner: { displayName: 'Alice', avatarUrl: null }, status: 'active', hostOnline: true,
      catalog: { providers: [provider] },
    }] });
    expect(entry?.providerLabel).toBe('Cindy AI');
    expect(entry?.catalog).toEqual({ providers: [{ id: 'xd', name: 'Cindy AI' }] });
    expect(provider.name).toBe(name);
    expect(provider.logoKind).toBe('xd');
  });

  it('drops account identity fields and removes login names or emails from provider names', async () => {
    const { scrubProviderShareLabel, scrubSharedProvider, scrubSharedProviderCatalog } = await import('../providerShareCatalog.js');
    expect(scrubProviderShareLabel('OpenAI · alice@corp.com')).toBe('OpenAI');
    expect(scrubProviderShareLabel('Claude 订阅 · alice', ['alice'])).toBe('Claude 订阅');
    expect(scrubProviderShareLabel('bob@x.io', [], 'openai-2')).toBe('openai-2');
    expect(scrubProviderShareLabel('My Gateway')).toBe('My Gateway');
    const provider = {
      id: 'openai-2', name: 'OpenAI · alice@corp.com', connected: true,
      subscriptionPoolAlias: true,
      subscriptionPoolTarget: 'private-pool-target',
      subscriptionAccountKeys: ['private-owner-identity-key'],
      customName: true,
      subscriptionAccount: { source: 'local', identity: 'alice@corp.com' },
      openAiAccount: { source: 'oauth', identity: 'alice@corp.com' },
    };
    expect(scrubSharedProvider(provider)).toEqual({ id: 'openai-2', name: 'OpenAI', connected: true });
    expect(JSON.stringify(scrubSharedProviderCatalog({ providers: [provider], providerOrder: ['openai-2'] }))).not.toContain('alice');
    const upstreamGuide = { hint: 'Local-only hint', description: 'Local-only explanation' };
    const publicModels = { pi: [{ id: 'chat' }] };
    const catalog = scrubSharedProviderCatalog({ providers: [{ id: 'byok-a', upstreamGuide,
      models: { pi: [{ id: 'chat', upstreamGuide }] }, byokPluginModels: [{ id: 'plugin', upstreamGuide }],
    }] });
    expect(catalog).toEqual({ providers: [{ id: 'byok-a', models: publicModels, byokPluginModels: [{ id: 'plugin' }] }] });
    expect(scrubSharedProvider({ id: 'anthropic', name: 'Anthropic', group: { members: [{ label: 'Mini' }] } }))
      .toEqual({ id: 'anthropic', name: 'Anthropic' });
  });

  it('removes application links and guide copy from a shared BYOK catalog', async () => {
    const { scrubSharedProviderCatalog } = await import('../providerShareCatalog.js');
    const lock = { state: 'requires_application', reason: 'revoked' };
    const upstreamAccess = { ...lock, applyUrl: 'https://apply.example.test/request?invite=fixture' };
    const upstreamGuide = { hint: 'Local hint', description: 'Local instructions' };
    const catalog = scrubSharedProviderCatalog({ providers: [{
      id: 'byok-a', upstreamAccess, upstreamGuide,
      models: { pi: [{ id: 'chat', upstreamAccess, upstreamGuide }] },
      byokPluginModels: [{ id: 'plugin', upstreamAccess, upstreamGuide }],
    }] });
    expect(catalog).toEqual({ providers: [{
      id: 'byok-a', upstreamAccess: lock,
      models: { pi: [{ id: 'chat', upstreamAccess: lock }] },
      byokPluginModels: [{ id: 'plugin', upstreamAccess: lock }],
    }] });
    const serialized = JSON.stringify(catalog);
    expect(serialized).not.toContain('upstreamGuide');
    expect(serialized).not.toContain('applyUrl');
    expect(serialized).not.toContain('apply.example.test');
  });

  it('keeps only a sane group size for guests', async () => {
    const { readProviderShareGroupSize, scrubSharedProvider } = await import('../providerShareCatalog.js');
    expect(scrubSharedProvider({ id: 'anthropic', name: 'Anthropic', groupSize: 3, group: { members: [{ label: 'Mini' }] } }))
      .toEqual({ id: 'anthropic', name: 'Anthropic', groupSize: 3 });
    for (const groupSize of [0, -1, 2.5, 513, '3', null]) {
      expect(scrubSharedProvider({ id: 'anthropic', groupSize })).toEqual({ id: 'anthropic' });
    }
    expect(readProviderShareGroupSize({ groupSize: 4 })).toBe(4);
    expect(readProviderShareGroupSize({ groupSize: '4' })).toBeNull();
    expect(readProviderShareGroupSize(null)).toBeNull();
  });

  it.each([
    ['a shared group whose own login is down stays selectable', { groupSize: 3, connected: false }, true],
    ['a plain share keeps its own connection state', { connected: false }, false],
    ['an invalid group size is not treated as a group', { groupSize: 0, connected: false }, false],
  ])('%s', async (_name, fields, connected) => {
    const { scrubSharedProviderCatalog } = await import('../providerShareCatalog.js');
    const [provider] = scrubSharedProviderCatalog({ providers: [{ id: 'anthropic', ...fields }] }).providers;
    expect(provider).toMatchObject({ id: 'anthropic', connected });
  });

  it('keeps only anonymous status enums and preserves positions for unknown or malicious entries', async () => {
    const { readProviderShareGroupStatus, scrubSharedProvider } = await import('../providerShareCatalog.js');
    const provider = {
      id: 'anthropic', groupSize: 3, group: { members: [{ label: 'private-name' }] },
      groupStatus: ['available', { state: 'busy', label: 'private-name', running: 7 }, 'private-device-id'],
    };
    expect(scrubSharedProvider(provider)).toEqual({ id: 'anthropic', groupSize: 3, groupStatus: ['available', 'unknown', 'unknown'] });
    for (const groupStatus of [null, {}, ['available'], Array(513).fill('available')]) {
      expect(readProviderShareGroupStatus({ groupSize: 3, groupStatus })).toBeNull();
      expect(scrubSharedProvider({ groupSize: 3, groupStatus })).toEqual({ groupSize: 3 });
    }
    expect(readProviderShareGroupStatus({ groupStatus: ['available'] })).toBeNull();
    expect(readProviderShareGroupStatus({ groupSize: 2, groupStatus: ['needs-update', 'busy'] })).toEqual(['needs-update', 'busy']);
  });

  it('keeps only a sane guest running count', async () => {
    const { readProviderShareGuestRunning, scrubSharedProvider } = await import('../providerShareCatalog.js');
    expect(scrubSharedProvider({ id: 'anthropic', name: 'Anthropic', guestRunning: 0 }))
      .toEqual({ id: 'anthropic', name: 'Anthropic', guestRunning: 0 });
    expect(scrubSharedProvider({ id: 'anthropic', guestRunning: 3 })).toEqual({ id: 'anthropic', guestRunning: 3 });
    for (const guestRunning of [-1, 2.5, 4097, '3', null]) {
      expect(scrubSharedProvider({ id: 'anthropic', guestRunning })).toEqual({ id: 'anthropic' });
    }
    expect(readProviderShareGuestRunning({ guestRunning: 4 })).toBe(4);
    expect(readProviderShareGuestRunning({ guestRunning: '4' })).toBeNull();
    expect(readProviderShareGuestRunning(null)).toBeNull();
  });

  it('keeps the computer-wide running count out of shared catalogs', async () => {
    const { scrubSharedProvider } = await import('../providerShareCatalog.js');
    const { readProviderRunningTurns } = await import('../providerGroup.js');
    expect(scrubSharedProvider({ id: 'anthropic', runningTurns: 5, guestRunning: 1 }))
      .toEqual({ id: 'anthropic', guestRunning: 1 });
    expect(readProviderRunningTurns({ runningTurns: 0 })).toBe(0);
    expect(readProviderRunningTurns({ runningTurns: 12 })).toBe(12);
    for (const runningTurns of [-1, 2.5, 4097, '3', null]) {
      expect(readProviderRunningTurns({ runningTurns })).toBeNull();
    }
    expect(readProviderRunningTurns([])).toBeNull();
    expect(readProviderRunningTurns(null)).toBeNull();
  });

  it('drops a login name cut short by the 50-character auto-name limit', async () => {
    const { scrubProviderShareLabel, scrubSharedProvider } = await import('../providerShareCatalog.js');
    const longName = 'Alexandra Konstantinopoulou-Whitfield Junior';
    const truncated = `OpenAI · ${longName}`.slice(0, 50);
    expect(truncated.includes('@')).toBe(false);
    expect(scrubProviderShareLabel(truncated)).toBe('OpenAI');
    expect(scrubProviderShareLabel(`${truncated} (2)`)).toBe('OpenAI (2)');
    expect(scrubProviderShareLabel(`Claude · ${longName}`.slice(0, 50))).toBe('Claude');
    expect(scrubProviderShareLabel('Grok · bob')).toBe('Grok');
    const provider = {
      id: 'openai-3', name: `${truncated} (3)`,
      openAiAccount: { source: 'oauth', identity: longName },
    };
    expect(scrubSharedProvider(provider)).toEqual({ id: 'openai-3', name: 'OpenAI (3)' });
    expect(scrubSharedProvider({ id: 'c1', name: 'Team pool · Alexandra', subscriptionAccount: { identity: 'Alexandra K' } }))
      .toEqual({ id: 'c1', name: 'Team pool' });
    expect(scrubProviderShareLabel('My Gateway · EU')).toBe('My Gateway · EU');
  });

  it('removes the login name regardless of case, and the user part of a login email', async () => {
    const { scrubProviderShareLabel } = await import('../providerShareCatalog.js');
    expect(scrubProviderShareLabel('Claude Pro (ALICE@corp.com)', ['alice@corp.com'])).toBe('Claude Pro');
    expect(scrubProviderShareLabel('Claude Pro - Bob', ['bob@x.io'])).toBe('Claude Pro');
    expect(scrubProviderShareLabel('bob work key', ['bob@x.io'])).toBe('work key');
    expect(scrubProviderShareLabel('Gr+ok (a.b)', ['a.b'])).toBe('Gr+ok');
    expect(scrubProviderShareLabel('Kimi', ['jo@x.io'])).toBe('Kimi');
    expect(scrubProviderShareLabel('OpenAI', ['open@x.io'])).toBe('OpenAI');
    expect(scrubProviderShareLabel('Claude Max', ['max@x.io'])).toBe('Claude');
    expect(scrubProviderShareLabel('Claude bob＠corp.com')).toBe('Claude');
  });

  it('removes credentials embedded in endpoint addresses', async () => {
    const { scrubSharedProvider } = await import('../providerShareCatalog.js');
    const scrubbed = scrubSharedProvider({
      id: 'gw', name: 'Gateway',
      logoUrl: 'https://cdn.example.com/logo.png',
      routing: { 'claude-code': { upstream: 'https://user:pass@llm.example.com/v1?api_key=sk-secret#x', authStrategy: { kind: 'none' } } },
      models: { 'claude-code': [{ id: 'm', route: { baseUrl: 'https://llm.example.com/v2?key=sk-2' } }] },
    }) as { logoUrl: string; routing: Record<string, { upstream: string }>; models: Record<string, Array<{ route: { baseUrl: string } }>> };
    expect(scrubbed.routing['claude-code']!.upstream).toBe('https://llm.example.com/v1');
    expect(scrubbed.models['claude-code']![0]!.route.baseUrl).toBe('https://llm.example.com/v2');
    expect(scrubbed.logoUrl).toBe('https://cdn.example.com/logo.png');
    expect(JSON.stringify(scrubbed)).not.toMatch(/sk-|pass/);
  });

  it('scrubs labels and catalogs relayed to the phone', async () => {
    const { parseProviderShareReceivedCatalogs } = await import('../providerShareCatalog.js');
    const [entry] = parseProviderShareReceivedCatalogs({ shares: [{
      agentDeviceId: 'share:s1', shareId: 's1', providerId: 'anthropic', providerLabel: 'Claude · alice@corp.com', deviceName: 'Mac',
      owner: { displayName: 'Alice', avatarUrl: null }, status: 'active', hostOnline: true,
      catalog: { providers: [{ id: 'anthropic', name: 'Claude', subscriptionAccount: { source: 'local', identity: 'alice@corp.com' } }] },
    }] });
    expect(JSON.stringify(entry)).not.toContain('alice@corp.com');
    expect(entry.providerLabel).toBe('Claude');
  });
});
