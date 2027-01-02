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

  it('scrubs identities and generated suffixes from shared separate plugin engine labels', async () => {
    const { scrubSharedPluginEngineLabel } = await import('../providerShareCatalog.js');
    expect(scrubSharedPluginEngineLabel('Google Gemini · Alice Smith', ['Alice Smith'], 'acp-plugin:agy:agy~abcd1234', true)).toBe('Google Gemini');
    expect(scrubSharedPluginEngineLabel('Google Gemini · Alice Smith', [], 'acp-plugin:agy:agy~abcd1234', true)).toBe('Google Gemini');
    expect(scrubSharedPluginEngineLabel('Google Gemini · alice@example.com', ['alice@example.com'], 'acp-plugin:agy:agy~abcd1234', true)).toBe('Google Gemini');
    expect(scrubSharedPluginEngineLabel('Work Gemini', ['Alice Smith'], 'acp-plugin:agy:agy~abcd1234', true)).toBe('Work Gemini');
    expect(scrubSharedPluginEngineLabel('Alice Smith', ['Alice Smith'], 'acp-plugin:agy:agy~abcd1234', true)).toBe('acp-plugin:agy:agy~abcd1234');
    expect(scrubSharedPluginEngineLabel('· Alice Smith', [], 'acp-plugin:agy:agy~abcd1234', true)).toBe('acp-plugin:agy:agy~abcd1234');
    expect(scrubSharedPluginEngineLabel('Google Gemini · Alice Smith (2)', [], 'acp-plugin:agy:agy~abcd1234', true)).toBe('Google Gemini (2)');
    expect(scrubSharedPluginEngineLabel('· Alice Smith (2)', [], 'acp-plugin:agy:agy~abcd1234', true)).toBe('acp-plugin:agy:agy~abcd1234');
    expect(scrubSharedPluginEngineLabel('My Engine · EU', [], 'acp-plugin:my:eng', false)).toBe('My Engine · EU');
    expect(scrubSharedPluginEngineLabel('Team · EU', [], 'acp-plugin:my:eng~abcd1234', true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team · EU', [], 'acp-plugin:my:eng~abcd1234', true, true)).toBe('Team · EU');
    expect(scrubSharedPluginEngineLabel('Antigravity · Alice Smith', [], 'acp-plugin:agy:agy~abcd1234', true)).toBe('Antigravity');
    expect(scrubSharedPluginEngineLabel('Demo Engine · Alice Smith', [], 'acp-plugin:demo:eng~abcd1234', true)).toBe('Demo Engine');
    expect(scrubSharedPluginEngineLabel('My Engine (Alice Smith)', ['Alice Smith'], 'acp-plugin:my:eng', false)).toBe('My Engine');
    expect(scrubSharedPluginEngineLabel('Work - Alice Smith', ['a@b.com', 'Alice Smith'], 'acp-plugin:my:eng~abcd1234', true)).toBe('Work');
    expect(scrubSharedPluginEngineLabel('DeepSeek Harness · Alice Smith', ['Alice Smith'], 'acp-plugin:ds:eng~abcd1234', true)).toBe('DeepSeek Harness');
    expect(scrubSharedPluginEngineLabel('Work /home/sample/private', [], 'acp-plugin:my:eng~abcd1234', true)).toBe('Work');
    expect(scrubSharedPluginEngineLabel('/home/sample/private', [], 'acp-plugin:my:eng~abcd1234', true)).toBe('acp-plugin:my:eng~abcd1234');
    expect(scrubSharedPluginEngineLabel('Demo Engine · /home/alice smith/work', [], 'acp-plugin:my:eng~abcd1234', true, true)).toBe('Demo Engine');
    expect(scrubSharedPluginEngineLabel('Demo Engine · C:\\Users\\Alice Smith\\key', [], 'acp-plugin:my:eng~abcd1234', true, true)).toBe('Demo Engine');
    expect(scrubSharedPluginEngineLabel('Demo Engine · C:\\Program Files (x86)\\Alice\\key', [], 'acp-plugin:my:eng~abcd1234', true, true)).toBe('Demo Engine');
    expect(scrubSharedPluginEngineLabel('Work C:\\Program Files (x86)\\Alice\\key', [], 'acp-plugin:my:eng~abcd1234', true, false)).toBe('Work');
    expect(scrubSharedPluginEngineLabel('Demo Engine · /path/alice (corp)/key', [], 'acp-plugin:my:eng~abcd1234', true, true)).toBe('Demo Engine');
    expect(scrubSharedPluginEngineLabel('Work (/path/alice (corp)/key)', [], 'acp-plugin:my:eng~abcd1234', true, false)).toBe('Work');
    expect(scrubSharedPluginEngineLabel('Work (C:\\Program Files (x86)\\Alice\\key)', [], 'acp-plugin:my:eng~abcd1234', true, false)).toBe('Work');
    expect(scrubSharedPluginEngineLabel('Work file:///path/alice (corp)/key', [], 'acp-plugin:my:eng~abcd1234', true, false)).toBe('Work');
    expect(scrubSharedPluginEngineLabel('Work \\\\srv\\share\\alice (corp)\\key', [], 'acp-plugin:my:eng~abcd1234', true, false)).toBe('Work');
    expect(scrubSharedPluginEngineLabel('Demo Engine · /a/b · EU', [], 'acp-plugin:my:eng~abcd1234', true, true)).toBe('Demo Engine · EU');
    expect(scrubSharedPluginEngineLabel('Work ~/secret/token', [], 'acp-plugin:my:eng~abcd1234', true)).toBe('Work');
    expect(scrubSharedPluginEngineLabel('Work C:\\Users\\alice\\key', [], 'acp-plugin:my:eng~abcd1234', true)).toBe('Work');
    expect(scrubSharedPluginEngineLabel('Work \\\\srv\\share\\alice smith', [], 'acp-plugin:my:eng~abcd1234', true)).toBe('Work');
    expect(scrubSharedPluginEngineLabel('Work file:///home/sample/alice smith/key', [], 'acp-plugin:my:eng~abcd1234', true)).toBe('Work');
    expect(scrubSharedPluginEngineLabel('Work (/home/sample/alice smith/private)', [], 'acp-plugin:my:eng~abcd1234', true)).toBe('Work');
    expect(scrubSharedPluginEngineLabel('Work /home/alice smith · EU', [], 'acp-plugin:my:eng~abcd1234', true, true)).toBe('Work · EU');
    expect(scrubSharedPluginEngineLabel('Work /home/alice smith · EU', [], 'acp-plugin:my:eng~abcd1234', true, false)).toBe('Work');
    expect(scrubSharedPluginEngineLabel('Work A/B', [], 'acp-plugin:my:eng~abcd1234', true)).toBe('Work A/B');
    expect(scrubSharedPluginEngineLabel('Work / Team', [], 'acp-plugin:my:eng~abcd1234', true)).toBe('Work / Team');
    expect(scrubSharedPluginEngineLabel('Team path=/home/demo/Private/Notes', [], 'acp-plugin:my:eng~abcd1234', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team path="/home/demo/Private/Notes"', [], 'acp-plugin:my:eng~abcd1234', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team dir=C:\\Data\\Private\\Notes', [], 'acp-plugin:my:eng~abcd1234', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team /home/demo [Work]/Private/Notes', [], 'acp-plugin:my:eng~abcd1234', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team [/home/demo [Work]/Private/Notes]', [], 'acp-plugin:my:eng~abcd1234', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel("Work /home/O'Brien, Jr/key", [], 'acp-plugin:my:eng~abcd1234', true, true)).toBe('Work');
    expect(scrubSharedPluginEngineLabel("Work '/home/alice/key'", [], 'acp-plugin:my:eng~abcd1234', true, true)).toBe('Work');
    expect(scrubSharedPluginEngineLabel('Work /home/a (b (c))/key', [], 'acp-plugin:my:eng~abcd1234', true, true)).toBe('Work');
    expect(scrubSharedPluginEngineLabel('Work (/home/a (b (c))/key)', [], 'acp-plugin:my:eng~abcd1234', true, true)).toBe('Work');
    expect(scrubSharedPluginEngineLabel('Work /home/unmatched]/key', [], 'acp-plugin:my:eng~abcd1234', true, true)).toBe('Work');
    expect(scrubSharedPluginEngineLabel('Work https://example.com/a/b', [], 'acp-plugin:my:eng~abcd1234', true, true)).toBe('Work https://example.com/a/b');

    const { scrubSharedQuotaLabel, isSafeSharedModelId } = await import('../providerShareCatalog.js');
    expect(scrubSharedQuotaLabel('Weekly · qa-account@example.test · /home/demo/quota')).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Claude and GPT models · weekly')).toBe('Claude and GPT models · weekly');
    expect(scrubSharedQuotaLabel('5h · Gemini Pro (Alice Smith)', ['Alice Smith'])).toBe('5h · Gemini Pro');
    expect(scrubSharedQuotaLabel('Alice Smith · /home/demo/x', ['Alice Smith'])).toBeNull();
    expect(scrubSharedQuotaLabel('Weekly · Synthetic · Team', ['Synthetic · Team'])).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly · API Key ····abcd', ['API Key ····abcd'])).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Synthetic · Team', ['Synthetic · Team'])).toBeNull();
    expect(scrubSharedQuotaLabel('Claude and GPT models · weekly', ['Synthetic · Team'])).toBe('Claude and GPT models · weekly');
    expect(scrubSharedQuotaLabel('5h · Gemini Pro', ['Synthetic · Team'])).toBe('5h · Gemini Pro');
    expect(scrubSharedQuotaLabel('Weekly · /home/qa（Work）/Private/Notes')).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly · /home/qa·Work/Private/Notes')).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly · /home/qa · Work/Private/Notes')).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly · /alice Secret', ['alice@example.com'])).toBe('Weekly');
    expect(scrubSharedPluginEngineLabel('Team /home/qa（Work）/Private/Notes', [], 'Provider', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team （/home/qa（Work）/Private/Notes）', [], 'Provider', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team /home/qa·Work/Private/Notes', [], 'Provider', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Demo Engine · /a/b · EU', [], 'Provider', true, true)).toBe('Demo Engine · EU');
    expect(scrubSharedPluginEngineLabel('Work A/B', [], 'Provider', true, true)).toBe('Work A/B');
    expect(scrubSharedPluginEngineLabel('Work / Team', [], 'Provider', true, true)).toBe('Work / Team');
    expect(scrubSharedPluginEngineLabel('MyPool Synthetic · Team', ['Synthetic', 'Synthetic · Team'], 'Provider', true, true)).toBe('MyPool');
    expect(scrubSharedQuotaLabel('Weekly · alice@corp.internal', ['alice'])).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly · alice@corp.internal', ['alice@other.test'])).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly · User /home/demo', ['User /home/demo'])).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly · Bob alice@corp.internal', ['Bob alice@corp.internal'])).toBe('Weekly');
    expect(scrubSharedPluginEngineLabel('Team (alice@corp.internal)', ['alice'], 'Provider', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team User /home/demo', ['User /home/demo'], 'Provider', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team /home/alice@corp/My Secret Notes', [], 'Provider', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team /home/qa;Ops/Private/Notes', [], 'Provider', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team C:\\Users\\qa;Ops\\Private\\Notes', [], 'Provider', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team dir="/home/qa;Corp/Private/Notes"', [], 'Provider', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team /home/qa > Team/Private/Notes', [], 'Provider', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team “/home/qa/Private/Notes”', [], 'Provider', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team 「/home/qa/Private/Notes」', [], 'Provider', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team 【/home/qa/Private/Notes】', [], 'Provider', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team，/home/qa/Private/Notes', [], 'Provider', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team </home/qa/file>', [], 'Provider', true, true)).toBe('Team');
    expect(isSafeSharedModelId('gemini-3-pro', ['pro@example.com'])).toBe(true);
    expect(isSafeSharedModelId('openai/gpt-5.4')).toBe(true);
    expect(isSafeSharedModelId('qa-account@example.test')).toBe(false);
    expect(isSafeSharedModelId('/home/demo/quota')).toBe(false);
    expect(isSafeSharedModelId('C:\\Data\\model')).toBe(false);
    expect(isSafeSharedModelId('model · /home/demo/x')).toBe(false);
    expect(isSafeSharedModelId('Alice', ['alice@example.com'])).toBe(false);
    expect(isSafeSharedModelId('models/qa-account-scope', ['qa-account@example.test'])).toBe(false);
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

    const { createProviderShareApi, providerShareParsers } = await import('../providerShareApi.js');
    const [pluginEntry] = parseProviderShareReceivedCatalogs({ shares: [{
      agentDeviceId: 'share:s2', shareId: 's2', providerId: 'acp-plugin:demo:eng~abcd1234',
      providerLabel: 'Demo Engine · /home/alice smith/key', deviceName: 'Mac',
      owner: { displayName: 'Alice', avatarUrl: null }, status: 'active', hostOnline: true,
      catalog: null,
    }] });
    expect(pluginEntry!.providerLabel).toBe('Demo Engine');

    const api = createProviderShareApi({
      captureScope: () => ({ isCurrent: () => true }),
      request: async (route) => (!route.includes('/received')
        ? {
          shares: [{
            shareId: 'share_owned_1', providerId: 'acp-plugin:demo:eng~abcd1234', providerLabel: '· /home/alice smith/work',
            hostDeviceId: 'dev-1', createdAt: '2026-01-01T00:00:00.000Z', members: [], requests: [],
          }],
        }
        : {
          shares: [{
            shareId: 'share_recv_1', memberId: 'member_1', providerId: 'acp-plugin:agy:agy~abcd1234',
            providerLabel: 'Antigravity · Alice Smith', hostDeviceId: 'dev-2', deviceName: 'Host',
            owner: { displayName: 'Bob', avatarUrl: null, region: 'global' }, status: 'active', hostOnline: true, hostCapable: true,
          }],
        }),
    });
    const owned = await api.listOwned();
    const received = await api.listReceived();
    const preview = providerShareParsers.preview({
      shareId: 'share_prev_1', providerId: 'acp-plugin:demo:eng~abcd1234',
      providerLabel: 'Demo Engine · C:\\Users\\Alice Smith\\key', deviceName: 'Host',
      owner: { displayName: 'Bob', avatarUrl: null, region: 'global' },
      state: 'unused', expiresAt: '2026-01-02T00:00:00.000Z',
    });
    expect(owned[0]!.providerLabel).toBe('Provider');
    expect(received[0]!.providerLabel).toBe('Antigravity');
    expect(preview.providerLabel).toBe('Demo Engine');
  });

  it('scrubs curly-quoted paths, multi-separator paths, and composite email identities', async () => {
    const {
      scrubSharedPluginEngineLabel,
      scrubSharedQuotaLabel,
    } = await import('../providerShareCatalog.js');
    expect(scrubSharedQuotaLabel('Team “/home/qa;SecretName”')).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team “/home/qa;SecretName”', [], 'Fallback', true, true)).toBe('Team');
    expect(scrubSharedQuotaLabel('Team “/home/qa > SecretNotes”')).toBe('Team');
    expect(scrubSharedQuotaLabel('Team ‘/home/qa;SecretNotes’')).toBe('Team');
    expect(scrubSharedQuotaLabel('Team path=“/home/qa/Private/Notes”')).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team path=“/home/qa/Private/Notes”', [], 'Fallback', true, true)).toBe('Team');
    expect(scrubSharedQuotaLabel('Team key=‘/home/qa/x’ EU')).toBe('Team EU');
    expect(scrubSharedPluginEngineLabel('Team key=‘/home/qa/x’ EU', [], 'Fallback', true, true)).toBe('Team EU');
    expect(scrubSharedQuotaLabel('Team dir="/home/qa · Secret"')).toBe('Team');

    expect(scrubSharedQuotaLabel('Team /home/qa/a;b;c/d')).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team /home/qa/a;b;c/d', [], 'Fallback', true, true)).toBe('Team');
    expect(scrubSharedQuotaLabel('Team /home/qa/a;b > c/d')).toBe('Team');
    expect(scrubSharedQuotaLabel('Team /home/qa/a · b · c/d')).toBe('Team');
    expect(scrubSharedQuotaLabel('Team /home/qa/x · EU · /var/other')).toBe('Team · EU');
    expect(scrubSharedQuotaLabel('Team dir=/home/qa/x; EU')).toBe('Team ; EU');
    expect(scrubSharedQuotaLabel('Team (/home/qa/x; EU) A/B')).toBe('Team ( ; EU) A/B');
    expect(scrubSharedQuotaLabel('Team /one/a;/home/qa/Example/Private')).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team /one/a;/home/qa/Example/Private', [], 'Fallback', true, true)).toBe('Team');
    expect(scrubSharedQuotaLabel('Team C:\\Temp\\One;D:\\Users\\Example\\Private')).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team C:\\Temp\\One;D:\\Users\\Example\\Private', [], 'Fallback', true, true)).toBe('Team');
    expect(scrubSharedQuotaLabel('Team /one/a>/home/qa/Example/Private')).toBe('Team');
    expect(scrubSharedQuotaLabel('Team path=‘/home/qa/O’Connor/Private’')).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team path=‘/home/qa/O’Connor/Private’', [], 'Fallback', true, true)).toBe('Team');
    expect(scrubSharedQuotaLabel('Team path=‘/home/qa/O’Connor/Private’, EU')).toBe('Team , EU');
    expect(scrubSharedQuotaLabel('Team [dir="/home/qa/Name]Test/Private"]')).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team [dir="/home/qa/Name]Test/Private"]', [], 'Fallback', true, true)).toBe('Team');
    expect(scrubSharedQuotaLabel('Team ("/home/qa/A)B/Private")')).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team ("/home/qa/A)B/Private")', [], 'Fallback', true, true)).toBe('Team');
    expect(scrubSharedQuotaLabel('Team //server/share/Private')).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team //server/share/Private', [], 'Fallback', true, true)).toBe('Team');
    expect(scrubSharedQuotaLabel('Team ///home/Example/Private')).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team ///home/Example/Private', [], 'Fallback', true, true)).toBe('Team');
    expect(scrubSharedQuotaLabel('Team \\Users\\Example\\Private')).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team \\Users\\Example\\Private', [], 'Fallback', true, true)).toBe('Team');
    expect(scrubSharedQuotaLabel('Team path="/home/Example/Work \\"Paris\\"/Private"')).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team path="/home/Example/Work \\"Paris\\"/Private"', [], 'Fallback', true, true)).toBe('Team');
    expect(scrubSharedQuotaLabel('Team path=‘/home/Example/Reports’ Files/Private’')).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team path=‘/home/Example/Reports’ Files/Private’', [], 'Fallback', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team path=\'/home/a\' \'b/c\'', [], 'Fallback', true, true)).toBe('Team \'b/c\'');
    expect(scrubSharedQuotaLabel('Weekly path="\\Program Files\\Example\\Private"')).toBe('Weekly');
    expect(scrubSharedPluginEngineLabel('Weekly path="\\Program Files\\Example\\Private"', [], 'Fallback', true, true)).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly path="\\Program Files (x86)\\Example\\Private"')).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly [local]/home/qa/Example/Private')).toBe('Weekly [local]');
    expect(scrubSharedPluginEngineLabel('Weekly [local]/home/qa/Example/Private', [], 'Fallback', true, true)).toBe('Weekly [local]');
    expect(scrubSharedQuotaLabel('Team (dir=/home/qa/Example/Private)/home/qa/Example/Other')).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team (dir=/home/qa/Example/Private)/home/qa/Example/Other', [], 'Fallback', true, true)).toBe('Team');
    expect(scrubSharedQuotaLabel('Team "/home/qa/Example/Private"/home/qa/Example/Other · Pro')).toBe('Team · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="\\Users\\(QA)\\Private"')).toBe('Weekly');
    expect(scrubSharedPluginEngineLabel('Weekly path="\\Users\\(QA)\\Private"', [], 'Fallback', true, true)).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly path="\\Program Files (x86)\\(Cloud)\\Private"')).toBe('Weekly');
    expect(scrubSharedPluginEngineLabel('Weekly path="\\Program Files (x86)\\(Cloud)\\Private"', [], 'Fallback', true, true)).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly path="\\Users\\(QA)\\Activity Data\\Private"')).toBe('Weekly');
    expect(scrubSharedPluginEngineLabel('Weekly path="\\Users\\(QA)\\Activity Data\\Private"', [], 'Fallback', true, true)).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly path="\\(QA)\\Private"')).toBe('Weekly');
    expect(scrubSharedPluginEngineLabel('Weekly path="\\(QA)\\Private"', [], 'Fallback', true, true)).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly (\\Users\\(QA)\\Private) · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly (\\Users\\(QA)\\Private) · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly (\\Users\\((QA))\\Private)')).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly path="\\Users\\[QA]\\Private"')).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly path="\\Users\\（QA）\\Private"')).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly [local]\\Users\\(QA)\\Private')).toBe('Weekly [local]');
    expect(scrubSharedQuotaLabel('Weekly path="//server/(QA)/Private"')).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly path="/(QA)/Private"')).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly [local]/home/(QA)/Private')).toBe('Weekly [local]');
    expect(scrubSharedPluginEngineLabel('Weekly \\n \\t', [], 'Fallback', true, true)).toBe('Weekly \\n \\t');
    expect(scrubSharedPluginEngineLabel('Team https://example.org/docs/Plan_(2025)/intro', [], 'Fallback', true, true)).toBe('Team https://example.org/docs/Plan_(2025)/intro');
    expect(scrubSharedPluginEngineLabel('Team https://[::1]/profile', [], 'Fallback', true, true)).toBe('Team https://[::1]/profile');
    expect(scrubSharedPluginEngineLabel('Team (https://example.org/docs/Plan_(2025)/intro)', [], 'Fallback', true, true)).toBe('Team (https://example.org/docs/Plan_(2025)/intro)');
    expect(scrubSharedPluginEngineLabel('Team (https://example.org/a)/home/qa/Private', [], 'Fallback', true, true)).toBe('Team (https://example.org/a)');
    expect(scrubSharedPluginEngineLabel('Team [https://[::1]/profile]/home/qa/Private', [], 'Fallback', true, true)).toBe('Team [https://[::1]/profile]');
    expect(scrubSharedPluginEngineLabel('Team https://example.org/a\\Users\\(QA)\\Private', [], 'Fallback', true, true)).toBe('Team https://example.org/a');
    expect(scrubSharedPluginEngineLabel('Team https://example.org/a\\n', [], 'Fallback', true, true)).toBe('Team https://example.org/a\\n');
    expect(scrubSharedPluginEngineLabel('Team (https://example.org/a)\\Users\\(QA)\\Private', [], 'Fallback', true, true)).toBe('Team (https://example.org/a)');
    expect(scrubSharedPluginEngineLabel('Work [A]/B', [], 'Fallback', true, true)).toBe('Work [A]/B');
    expect(scrubSharedPluginEngineLabel('Work (A)/B', [], 'Fallback', true, true)).toBe('Work (A)/B');
    expect(scrubSharedPluginEngineLabel('Work [A]/B and C/D', [], 'Fallback', true, true)).toBe('Work [A]/B and C/D');
    expect(scrubSharedPluginEngineLabel('Work /(QA)', [], 'Fallback', true, true)).toBe('Work /(QA)');
    expect(scrubSharedQuotaLabel('Team https://example.org/docs/Plan_(2025)/intro')).toBe('Team');
    expect(scrubSharedQuotaLabel('Weekly [local]/Application Support/Example/Private')).toBe('Weekly [local]');
    expect(scrubSharedPluginEngineLabel('Weekly [local]/Application Support/Example/Private', [], 'Fallback', true, true)).toBe('Weekly [local]');
    expect(scrubSharedQuotaLabel('Weekly [local]/Application Support/Private')).toBe('Weekly [local]');
    expect(scrubSharedQuotaLabel('Weekly [local]/Application Support/Example/Private · Pro')).toBe('Weekly [local] · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/(QA Team)/Private"')).toBe('Weekly');
    expect(scrubSharedPluginEngineLabel('Weekly path="/(QA Team)/Private"', [], 'Fallback', true, true)).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly path="/(QA and Ops)/Private"')).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly path="///(QA Team)/Private"')).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly path="//server/((QA))/Private"')).toBe('Weekly');
    expect(scrubSharedPluginEngineLabel('Weekly path="//server/((QA))/Private"', [], 'Fallback', true, true)).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly path="\\O\'Brien\\(QA)\\Private"')).toBe('Weekly');
    expect(scrubSharedPluginEngineLabel('Weekly path="\\O\'Brien\\(QA)\\Private"', [], 'Fallback', true, true)).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly path="\\O’Brien\\(QA)\\Private"')).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly \\O\'Brien\\(QA)\\Private')).toBe('Weekly');
    expect(scrubSharedQuotaLabel('Weekly path="\\Reports\' Files\\(QA)\\Private"')).toBe('Weekly');
    expect(scrubSharedPluginEngineLabel('Team (https://example.org/a)/Shared Documents/Private', [], 'Fallback', true, true)).toBe('Team (https://example.org/a)');
    expect(scrubSharedQuotaLabel('Team (https://example.org/a)/Shared Documents/Private')).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team (https://example.org/a)/Shared Documents/Private · Pro', [], 'Fallback', true, true)).toBe('Team (https://example.org/a) · Pro');
    expect(scrubSharedPluginEngineLabel('Team https://example.org/a?x=1\\Users\\(QA)\\Private', [], 'Fallback', true, true)).toBe('Team https://example.org/a?x=1');
    expect(scrubSharedQuotaLabel('Team https://example.org/a?x=1\\Users\\(QA)\\Private')).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team https://example.org/a#section\\Users\\(QA)\\Private', [], 'Fallback', true, true)).toBe('Team https://example.org/a#section');
    expect(scrubSharedQuotaLabel('Team https://example.org/a#section\\Users\\(QA)\\Private')).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team https://example.org/a?x=1&y=2', [], 'Fallback', true, true)).toBe('Team https://example.org/a?x=1&y=2');
    expect(scrubSharedPluginEngineLabel('Team (https://example.org/a?x=1)/Shared Documents/Private', [], 'Fallback', true, true)).toBe('Team (https://example.org/a?x=1)');
    expect(scrubSharedPluginEngineLabel('Team "https://example.org/a"/home/user/Private · EU', [], 'Fallback', true, true)).toBe('Team "https://example.org/a" · EU');
    expect(scrubSharedQuotaLabel('Team "https://example.org/a"/home/user/Private · EU')).toBe('Team · EU');
    expect(scrubSharedPluginEngineLabel('Work "Standard"/Plus', [], 'Fallback', true, true)).toBe('Work "Standard"/Plus');
    expect(scrubSharedPluginEngineLabel('Work \'Standard\'/Plus', [], 'Fallback', true, true)).toBe('Work \'Standard\'/Plus');
    expect(scrubSharedPluginEngineLabel('Work "Standard"/home/user/Private', [], 'Fallback', true, true)).toBe('Work "Standard"');
    expect(scrubSharedPluginEngineLabel('Work [A]/B (C/D)', [], 'Fallback', true, true)).toBe('Work [A]/B (C/D)');
    expect(scrubSharedPluginEngineLabel('Work [A]/(C/D)', [], 'Fallback', true, true)).toBe('Work [A]/(C/D)');
    expect(scrubSharedQuotaLabel('Weekly path="/(QA) Test/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="/(QA) Test/Private" · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/(QA Team) Shared/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="/(QA Team) Shared/Private" · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/(R&D) Design Files/Personal" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="/(R&D) Design Files/Personal" · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/(QA) Shared/Personal Files/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="/(QA) Shared/Personal Files/Private" · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/(QA) and (Ops)/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/(QA) Test, v2/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly /(QA) Test/Private · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly (/(QA) Test/Private) · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly [local]/Research and Development/Private · Pro')).toBe('Weekly [local] · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly [local]/Research and Development/Private · Pro', [], 'Fallback', true, true)).toBe('Weekly [local] · Pro');
    expect(scrubSharedQuotaLabel('Weekly [local]/O\'Brien, Jr/Private · Pro')).toBe('Weekly [local] · Pro');
    expect(scrubSharedQuotaLabel('Weekly [本地]/研发 和 测试/Private · Pro')).toBe('Weekly [本地] · Pro');
    expect(scrubSharedPluginEngineLabel('Team (https://example.org/a)/Research and Development/Private · EU', [], 'Fallback', true, true)).toBe('Team (https://example.org/a) · EU');
    expect(scrubSharedQuotaLabel('Team (https://example.org/a)/Research and Development/Private · EU')).toBe('Team · EU');
    expect(scrubSharedPluginEngineLabel('Team (https://example.org/a?x=1)/Research and Development/Private · EU', [], 'Fallback', true, true)).toBe('Team (https://example.org/a?x=1) · EU');
    expect(scrubSharedQuotaLabel('Team (https://example.org/a?x=1)/Research and Development/Private · EU')).toBe('Team · EU');
    expect(scrubSharedPluginEngineLabel('Team "https://example.org/a"/Research and Development/Private · EU', [], 'Fallback', true, true)).toBe('Team "https://example.org/a" · EU');
    expect(scrubSharedQuotaLabel('Team "https://example.org/a"/Research and Development/Private · EU')).toBe('Team · EU');
    expect(scrubSharedPluginEngineLabel('Team "/home/qa/a"/Research and Development/Private · EU', [], 'Fallback', true, true)).toBe('Team · EU');
    expect(scrubSharedPluginEngineLabel('Team (dir=/home/qa/a)/Research and Development/Private · EU', [], 'Fallback', true, true)).toBe('Team · EU');
    expect(scrubSharedPluginEngineLabel('Team (dir="/home/qa/a")/Research and Development/Private · EU', [], 'Fallback', true, true)).toBe('Team · EU');
    expect(scrubSharedPluginEngineLabel('Work [A]/B 和 C/D', [], 'Fallback', true, true)).toBe('Work [A]/B 和 C/D');
    expect(scrubSharedQuotaLabel('Work [A]/B 和 C/D')).toBe('Work [A]/B 和 C/D');
    expect(scrubSharedPluginEngineLabel('Work [A]/B 或 C/D', [], 'Fallback', true, true)).toBe('Work [A]/B 或 C/D');
    expect(scrubSharedQuotaLabel('Work [A]/B 或 C/D')).toBe('Work [A]/B 或 C/D');
    expect(scrubSharedPluginEngineLabel('Work [A]/B, C/D', [], 'Fallback', true, true)).toBe('Work [A]/B, C/D');
    expect(scrubSharedQuotaLabel('Work [A]/B, C/D')).toBe('Work [A]/B, C/D');
    expect(scrubSharedPluginEngineLabel('Work /(QA) Test', [], 'Fallback', true, true)).toBe('Work /(QA) Test');
    expect(scrubSharedPluginEngineLabel('Work /(C/D)', [], 'Fallback', true, true)).toBe('Work /(C/D)');
    expect(scrubSharedQuotaLabel('Weekly path="/(QA) Test" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly dir=/(QA) Test · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="\\O\'Brien, Jr\\(QA)\\Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly [本地]/研发，测试/Private · Pro')).toBe('Weekly [本地] · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly [本地]/研发，测试/Private · Pro', [], 'Fallback', true, true)).toBe('Weekly [本地] · Pro');
    expect(scrubSharedQuotaLabel('Weekly [本地]/研发、测试/Private · Pro')).toBe('Weekly [本地] · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly [本地]/研发、测试/Private · Pro', [], 'Fallback', true, true)).toBe('Weekly [本地] · Pro');
    expect(scrubSharedQuotaLabel('Weekly [路径]/研发，测试/部门/Private · Pro')).toBe('Weekly [路径] · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly [路径]/研发，测试/部门/Private · Pro', [], 'Fallback', true, true)).toBe('Weekly [路径] · Pro');
    expect(scrubSharedPluginEngineLabel('Team (https://example.org/a)/研发，测试/Private · EU', [], 'Fallback', true, true)).toBe('Team (https://example.org/a) · EU');
    expect(scrubSharedQuotaLabel('Team (https://example.org/a)/研发，测试/Private · EU')).toBe('Team · EU');
    expect(scrubSharedQuotaLabel('Weekly path="\\研发，测试\\(QA)\\Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="\\研发，测试\\(QA)\\Private" · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="\\研发、测试\\(QA)\\Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="\\研发、测试\\(QA)\\Private" · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path=\\Accounts,EU\\Private · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path=\\Accounts,EU\\Private · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly [本地]/研发：测试/Private · Pro')).toBe('Weekly [本地] · Pro');
    expect(scrubSharedQuotaLabel('Weekly [本地]/研发；测试/Private · Pro')).toBe('Weekly [本地] · Pro');
    expect(scrubSharedQuotaLabel('Weekly [本地]/研发·测试/Private · Pro')).toBe('Weekly [本地] · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="\\研发；测试\\(QA)\\Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="\\研发 · 测试\\(QA)\\Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/(QA) 研发，测试/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/(QA) 研发；测试/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Work [A]/B，C/D', [], 'Fallback', true, true)).toBe('Work [A]/B，C/D');
    expect(scrubSharedPluginEngineLabel('Work [A]/B、C/D', [], 'Fallback', true, true)).toBe('Work [A]/B、C/D');
    expect(scrubSharedPluginEngineLabel('Work [A]/B: C/D', [], 'Fallback', true, true)).toBe('Work [A]/B: C/D');
    expect(scrubSharedPluginEngineLabel('Work [A]/B：C/D', [], 'Fallback', true, true)).toBe('Work [A]/B：C/D');
    expect(scrubSharedPluginEngineLabel('Work [A]/B; C/D', [], 'Fallback', true, true)).toBe('Work [A]/B; C/D');
    expect(scrubSharedPluginEngineLabel('Work /(QA)，(B)/C', [], 'Fallback', true, true)).toBe('Work /(QA)，(B)/C');
    expect(scrubSharedQuotaLabel('Weekly path="/(研发·测试)/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="/(研发·测试)/Private" · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/(研发•测试)/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/(研发|测试)/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/(研发>测试)/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/(研发 · 测试)/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly [本地]/研发(上海·北京)/Private · Pro')).toBe('Weekly [本地] · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly [本地]/研发(上海·北京)/Private · Pro', [], 'Fallback', true, true)).toBe('Weekly [本地] · Pro');
    expect(scrubSharedPluginEngineLabel('Team (https://example.org/a)/(研发·测试)/Private · EU', [], 'Fallback', true, true)).toBe('Team (https://example.org/a) · EU');
    expect(scrubSharedQuotaLabel('Team (https://example.org/a)/(研发·测试)/Private · EU')).toBe('Team · EU');
    expect(scrubSharedQuotaLabel('Weekly path="/;研发/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="/;研发/Private" · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/；研发/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/·研发/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/•研发/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/|研发/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/>研发/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path=/;研发/Private · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path=/; EU')).toBe('Weekly path=/; EU');
    expect(scrubSharedQuotaLabel('Weekly path=/· EU')).toBe('Weekly path · EU');
    expect(scrubSharedQuotaLabel('Team "/;"')).toBe('Team "/;"');
    expect(scrubSharedQuotaLabel('Weekly path="/\\"Paris\\" Projects/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="/\\"Paris\\" Projects/Private" · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/\\"Paris\\"/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="/\\"Paris\\"/Private" · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="\\Team\\"QA\\" Files\\Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="\\Team\\"QA\\" Files\\Private" · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="\\\\\\"QA\\\\\\"\\Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="C:\\"Paris\\"\\Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Team path=\'/"Paris"/Private\' · EU')).toBe('Team · EU');
    expect(scrubSharedQuotaLabel('Weekly /(研发·测试)/Private · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly \\(研发·测试)\\Private · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/; 研发/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="/; 研发/Private" · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/· 研发/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="/· 研发/Private" · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/• 研发/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/| 研发/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/> 研发/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/； 研发/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/， 研发/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/、 研发/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/: 研发/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/： 研发/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/; "')).toBe('Weekly path="/; "');
    expect(scrubSharedPluginEngineLabel('Weekly path="/; "', [], 'Fallback', true, true)).toBe('Weekly path="/; "');
    expect(scrubSharedPluginEngineLabel('Weekly path="/>"', [], 'Fallback', true, true)).toBe('Weekly path="/>"');
    expect(scrubSharedQuotaLabel('Weekly path="/; /Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/ 研发/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="/ "', [], 'Fallback', true, true)).toBe('Weekly path="/ "');
    expect(scrubSharedQuotaLabel('Weekly path="/) 研发/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="/) "', [], 'Fallback', true, true)).toBe('Weekly path="/) "');
    expect(scrubSharedQuotaLabel('Weekly path="\\a)b\\Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Team path=\'\\Work "Paris"\\Private\' · EU')).toBe('Team · EU');
    expect(scrubSharedPluginEngineLabel('Team path=“/"Paris"/Private” · EU', [], 'Fallback', true, true)).toBe('Team · EU');
    expect(scrubSharedQuotaLabel('Weekly path=/， 研发/Private · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path=/(研发 · 测试)/Private · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path=/(研发 · 测试)/Private · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path=/(研发 • 测试)/Private · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path=/(研发 | 测试)/Private · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly [本地]/研发(上海 · 北京)/Private · Pro')).toBe('Weekly [本地] · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly [本地]/研发(上海 · 北京)/Private · Pro', [], 'Fallback', true, true)).toBe('Weekly [本地] · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly [本地]/研发(上海 · 北京) · Pro', [], 'Fallback', true, true)).toBe('Weekly [本地]/研发(上海 · 北京) · Pro');
    expect(scrubSharedQuotaLabel('Weekly path=\\(研发 · 测试)\\Private · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path=\\(研发 · 测试)\\Private · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path=/a/b/(研发 · 测试) · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path=/研发(上海 · 北京)(未闭合 · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly (path=/a/(研发 · 测试)) · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly (path=/a/(研发 · Pro)')).toBe('Weekly ( · Pro)');
    expect(scrubSharedPluginEngineLabel('Team (https://example.org/a)/(研发 · 测试)/Private · EU', [], 'Fallback', true, true)).toBe('Team (https://example.org/a) · EU');
    expect(scrubSharedQuotaLabel('Team (https://example.org/a)/(研发 · 测试)/Private · EU')).toBe('Team · EU');
    expect(scrubSharedQuotaLabel('Weekly path=\\Users\\(研发 · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path=\\(研发 · \\Other', [], 'Fallback', true, true)).toBe('Weekly path=\\(研发 · \\Other');
    expect(scrubSharedPluginEngineLabel('Weekly [local]/a · B/C', [], 'Fallback', true, true)).toBe('Weekly [local]/a · B/C');
    expect(scrubSharedPluginEngineLabel('Weekly [local]/a; B/C', [], 'Fallback', true, true)).toBe('Weekly [local]/a; B/C');
    expect(scrubSharedPluginEngineLabel('Work [A]/(研发 · 测试)/Private', [], 'Fallback', true, true)).toBe('Work [A]/(研发 · 测试)/Private');
    expect(scrubSharedPluginEngineLabel('Weekly path="\\"Paris\\""', [], 'Fallback', true, true)).toBe('Weekly path="\\"Paris\\""');
    expect(scrubSharedPluginEngineLabel('Team "An \\"example\\"" · EU', [], 'Fallback', true, true)).toBe('Team "An \\"example\\"" · EU');
    expect(scrubSharedQuotaLabel('Team "An \\"example\\"" · EU')).toBe('Team "An \\"example\\"" · EU');
    expect(scrubSharedPluginEngineLabel('Team \'An \\\'example\\\'\' · EU', [], 'Fallback', true, true)).toBe('Team \'An \\\'example\\\'\' · EU');
    expect(scrubSharedPluginEngineLabel('Team "a \\"b\\""/Plus', [], 'Fallback', true, true)).toBe('Team "a \\"b\\""/Plus');
    expect(scrubSharedPluginEngineLabel('Weekly path="\\\\" "a\\b"', [], 'Fallback', true, true)).toBe('Weekly path="\\\\" "a\\b"');
    expect(scrubSharedPluginEngineLabel('Team "a" "" "b"', [], 'Fallback', true, true)).toBe('Team "a" "b"');
    expect(scrubSharedQuotaLabel('Weekly path="/(QA/Test)/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="/(QA/Test)/Private" · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/(研发 · 上海/北京)/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path=/(QA/Test)/Finance · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path=/(QA/Test)/Finance · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/(QA/Test)/Private/Reports" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="/(QA/Private" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="/(" · Pro', [], 'Fallback', true, true)).toBe('Weekly path="/(" · Pro');
    expect(scrubSharedPluginEngineLabel('Team "/(C/D)"', [], 'Fallback', true, true)).toBe('Team "/(C/D)"');
    expect(scrubSharedQuotaLabel('Team "/(QA/Test)/Private" · EU')).toBe('Team · EU');
    expect(scrubSharedQuotaLabel('Weekly [本地]/(QA/Test)/Private · Pro')).toBe('Weekly [本地] · Pro');
    expect(scrubSharedQuotaLabel('Weekly [本地]/研发(QA · 上海/北京)/Private · Pro')).toBe('Weekly [本地] · Pro');
    expect(scrubSharedPluginEngineLabel('Team (https://example.org/a)/(QA/Test)/Private · EU', [], 'Fallback', true, true)).toBe('Team (https://example.org/a) · EU');
    expect(scrubSharedQuotaLabel('Weekly path=/(QA/Test) · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly (path=/(QA/Test)/Private · Pro')).toBe('Weekly ( · Pro');
    expect(scrubSharedQuotaLabel('Weekly path=\\(QA · 上海\\北京)\\Private · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly (path=\\(QA · 测试)\\Private · Pro')).toBe('Weekly ( · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="\\(QA\\Finance)" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="\\(QA\\Finance)" · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path=\\(QA\\Test) · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="\\Users(QA\\Finance)" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="\\[QA\\Finance]" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="\\（研发\\财务）" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path=\\研发(QA · 北京\\财务) · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path=\\研发(QA · 北京\\财务) · Pro', [], 'Fallback', true, true)).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly "\\(QA\\Finance)" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="\\\\(QA\\Finance)" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path="\\(QA\\Finance)\\\\" · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly path=\\(QA\\Finance)\\ · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly [local]\\(QA\\Finance) · Pro')).toBe('Weekly [local] · Pro');
    expect(scrubSharedPluginEngineLabel('Team (https://example.org/a)\\(QA\\Finance) · EU', [], 'Fallback', true, true)).toBe('Team (https://example.org/a) · EU');
    expect(scrubSharedQuotaLabel('Team (local [path=\\(QA\\Finance)]) · EU')).toBe('Team (local ) · EU');
    expect(scrubSharedQuotaLabel('Weekly (path=\\(QA\\Finance)) · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly path="\\(QA\\)"', [], 'Fallback', true, true)).toBe('Weekly path="\\(QA\\)"');
    expect(scrubSharedPluginEngineLabel('Weekly path="\\(QA\\) note"', [], 'Fallback', true, true)).toBe('Weekly path="\\(QA\\) note"');
    expect(scrubSharedPluginEngineLabel('Team path="\\(QA\\\\) \\"x\\""', [], 'Fallback', true, true)).toBe('Team path="\\(QA\\\\) \\"x\\""');
    expect(scrubSharedPluginEngineLabel('Weekly path="\\(\\)"', [], 'Fallback', true, true)).toBe('Weekly path="\\(\\)"');
    expect(scrubSharedPluginEngineLabel('Weekly path="\\(QA\\\\\\\\)"', [], 'Fallback', true, true)).toBe('Weekly path="\\(QA\\\\\\\\)"');
    expect(scrubSharedPluginEngineLabel('Weekly path="\\(QA\\\\" "a\\b"', [], 'Fallback', true, true)).toBe('Weekly path="\\(QA\\\\" "a\\b"');
    expect(scrubSharedPluginEngineLabel('Weekly (path=\\(QA\\Pro)', [], 'Fallback', true, true)).toBe('Weekly (path=\\(QA\\Pro)');
    expect(scrubSharedPluginEngineLabel('Weekly (path=\\(QA\\Pro)\\', [], 'Fallback', true, true)).toBe('Weekly (path=\\(QA\\Pro)\\');
    expect(scrubSharedQuotaLabel('Team (local [path=/home/Shared/(QA · Finance)]) · EU')).toBe('Team (local ) · EU');
    expect(scrubSharedPluginEngineLabel('Team (local [path=/home/Shared/(QA · Finance)]) · EU', [], 'Fallback', true, true)).toBe('Team (local ) · EU');
    expect(scrubSharedQuotaLabel('Team (local [path=C:\\Data\\Shared\\(QA · Finance)]) · EU')).toBe('Team (local ) · EU');
    expect(scrubSharedQuotaLabel('Team (local [path=\\Data\\Shared\\(QA > Finance)]) · EU')).toBe('Team (local ) · EU');
    expect(scrubSharedQuotaLabel('Team (local [path=/home/Shared/(QA ; Finance)]) · EU')).toBe('Team (local ) · EU');
    expect(scrubSharedQuotaLabel('Team [local (path=/home/Shared/(QA · Finance))] · EU')).toBe('Team [local ] · EU');
    expect(scrubSharedQuotaLabel('Team {local (sub [path=/home/Shared/(QA · Finance)])} · EU')).toBe('Team {local (sub )} · EU');
    expect(scrubSharedQuotaLabel('Team (local [path=/home/Shared/(QA · Finance)] (note)) · EU')).toBe('Team (local (note)) · EU');
    expect(scrubSharedQuotaLabel('Team (local [path=/home/Shared/(QA · Finance)] [path=/home/Other/(Dev · Ops)]) · EU')).toBe('Team (local ) · EU');
    expect(scrubSharedQuotaLabel('Team (local [path=/home/Shared/(QA · Pro]) · EU')).toBe('Team (local [ · Pro]) · EU');
    expect(scrubSharedQuotaLabel('Team (local [path=/home/Shared/[QA · Pro]) · EU')).toBe('Team (local [ · Pro]) · EU');
    expect(scrubSharedQuotaLabel('Team [local (path=/home/Shared/(QA · Pro)] · EU')).toBe('Team [local ( · Pro)] · EU');
    expect(scrubSharedQuotaLabel('Team (a [b (path=/home/Shared/(QA · Pro)] ) · EU')).toBe('Team (a [b ( · Pro)] ) · EU');
    expect(scrubSharedQuotaLabel('Weekly ((path=/a/(研发 · Pro))')).toBe('Weekly (( · Pro))');
    expect(scrubSharedQuotaLabel('Weekly (path=/研发(上海 · Pro)')).toBe('Weekly ( · Pro)');
    expect(scrubSharedPluginEngineLabel('Weekly (path=/研发(上海 · Pro)', [], 'Fallback', true, true)).toBe('Weekly ( · Pro)');
    expect(scrubSharedQuotaLabel('Weekly (path=\\Users\\(研发 · Pro)')).toBe('Weekly ( · Pro)');
    expect(scrubSharedQuotaLabel('Weekly (path=/研发(上海 · 测试)) · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedQuotaLabel('Weekly (path=\\Users\\(研发 · 测试)) · Pro')).toBe('Weekly · Pro');
    expect(scrubSharedPluginEngineLabel('Weekly (path=/(QA/Pro)', [], 'Fallback', true, true)).toBe('Weekly (path=/(QA/Pro)');
    expect(scrubSharedQuotaLabel('Team "a · b" "c" · EU')).toBe('Team "a · b" "c" · EU');
    expect(scrubSharedQuotaLabel('Team \'a · b\' \'c\' · EU')).toBe('Team \'a · b\' \'c\' · EU');
    expect(scrubSharedQuotaLabel('Team "a · b" "" "c" · EU')).toBe('Team "a · b" "c" · EU');
    expect(scrubSharedQuotaLabel('Team "a · \\"b\\"" "c" · EU')).toBe('Team "a · \\"b\\"" "c" · EU');
    expect(scrubSharedQuotaLabel('Team "a · b" "alice@x.test" · EU')).toBe('Team "a · b" · EU');
    expect(scrubSharedPluginEngineLabel('Team "a \\"b\\" c"/Plus', [], 'Fallback', true, true)).toBe('Team "a \\"b\\" c"/Plus');
    expect(scrubSharedPluginEngineLabel('Team "a \\"b\\" c"/home/user/Private · EU', [], 'Fallback', true, true)).toBe('Team "a \\"b\\" c" · EU');
    expect(scrubSharedPluginEngineLabel('Team https://example.com', [], 'Fallback', true, true)).toBe('Team https://example.com');

    expect(scrubSharedQuotaLabel('Team alice/bob@corp.internal', ['alice/bob'])).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team alice/bob@corp.internal', ['alice/bob'], 'Fallback', true, true)).toBe('Team');
    expect(scrubSharedQuotaLabel('Weekly · a\\b@corp.internal', ['a\\b'])).toBe('Weekly');

    expect(scrubSharedQuotaLabel('Team "Bob Smith" <bob@corp.internal>', ['Bob Smith', 'bob@corp.internal'])).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team "Bob Smith" <bob@corp.internal>', ['Bob Smith', 'bob@corp.internal'], 'Fallback', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team Alice (2)', ['Alice (2)'], 'Provider', true, true)).toBe('Team');
    expect(scrubSharedPluginEngineLabel('Team Alice (2)', ['Alice'], 'Provider', true, true)).toBe('Team (2)');
    expect(scrubSharedQuotaLabel('Team（alice@corp.internal）')).toBe('Team');
  });
});
