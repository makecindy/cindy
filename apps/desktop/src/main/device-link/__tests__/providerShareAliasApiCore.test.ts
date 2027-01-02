import { describe, expect, it } from 'vitest';
import type { ProviderShareApi } from '@cindy/device-link';

import type { AgentNetSharingRoute } from '../agentNetSharing.js';
import { createProviderShareAliasApi, PRIVATE_PROVIDER_SHARE_IDENTITY_CARD, type ProviderShareAliasPorts } from '../providerShareAliasApiCore.js';

const route: AgentNetSharingRoute = { v: 3, kind: 'provider-share', resourceId: 'pending-resource', server: 'https://relay.example',
  networkId: 'private:n', rootPublicKey: 'root', hostDeviceId: 'host-device', region: 'global' };

function api(responses: Record<string, unknown>, log: string[]): ProviderShareApi {
  return new Proxy({}, { get: (_, name: string) => async (...args: unknown[]) => {
    log.push(`${name}:${JSON.stringify(args)}`);
    return responses[name];
  } }) as ProviderShareApi;
}

function ports(overrides: Partial<ProviderShareAliasPorts> = {}) {
  const log: string[] = [], vault: AgentNetSharingRoute[] = [];
  let current = true;
  const responses: Record<string, unknown> = {
    createLink: { shareId: 'share-1', invitation: 'inv' },
    sendRequest: { requestId: 'req-1', status: 'approved', shareId: 'share-1', memberId: 'member-1' },
    approve: { shareId: 'share-1', memberId: 'member-2' },
    setMember: { status: 'paused' },
  };
  const remember = (next: AgentNetSharingRoute) => {
    const index = vault.findIndex(item => item.resourceId === next.resourceId);
    const merged = index < 0 ? next : { ...vault[index], ...next, aliases: { ...vault[index].aliases, ...next.aliases } };
    if (index < 0) vault.push(merged); else vault[index] = merged;
    return merged;
  };
  const value: ProviderShareAliasPorts = {
    legacy: api(responses, log),
    scoped: target => { log.push(`scoped:${target.resourceId}`); return api(responses, log); },
    active: () => true,
    allowsLegacy: () => true,
    selectedRoute: () => route,
    alias: (category, id) => vault.find(item => item.aliases?.[category]?.includes(id)) ?? null,
    route: resourceId => vault.find(item => item.resourceId === resourceId) ?? null,
    rememberService: () => log.push('service'),
    rememberHost: (resourceId, selected) => remember({ ...selected, resourceId }),
    rememberAliases: (target, aliases) => remember({ ...target, aliases: { ...target.aliases, ...aliases } }),
    rememberGuest: (target, memberId) => remember({ ...target, guest: true, ...memberId ? { memberId } : {} }),
    retireGuest: resourceId => log.push(`retire:${resourceId}`),
    forgetMember: memberId => log.push(`forget:${memberId}`),
    captureMemberCommit: () => () => ({ isCurrent: () => true, allowsResume: () => true }),
    identityCard: async () => { log.push('card'); return 'card'; },
    deviceId: () => 'my-device',
    sha256Hex: value => `h(${value})`,
    captureScope: () => ({ isCurrent: () => current }),
    ...overrides,
  };
  return { value, log, vault, responses, leave: () => { current = false; } };
}

describe('provider share alias api', () => {
  it('creates a private link without fetching an identity card and records the invitation alias', async () => {
    const p = ports();
    await createProviderShareAliasApi(p.value).createLink({ providerId: 'p' } as never);
    expect(p.log).not.toContain('card');
    expect(p.log.find(line => line.startsWith('createLink'))).toContain(`"identityCard":"${PRIVATE_PROVIDER_SHARE_IDENTITY_CARD}"`);
    expect(p.vault).toEqual([{ ...route, resourceId: 'share-1', aliases: { invitations: ['h(inv)'] } }]);
  });

  it('refuses before sending when Agent-Net is active without a route, and uses legacy when inactive', async () => {
    const refused = ports({ selectedRoute: () => null });
    await expect(createProviderShareAliasApi(refused.value).createLink({ providerId: 'p' } as never))
      .rejects.toMatchObject({ code: 'DEVICE_LINK_NOT_CONNECTED' });
    expect(refused.log).toEqual([]);
    const legacy = ports({ selectedRoute: () => null, active: () => false });
    await createProviderShareAliasApi(legacy.value).createLink({ providerId: 'p' } as never);
    expect(legacy.log).toEqual(['card', expect.stringMatching(/^createLink:.*"identityCard":"card"/)]);
    expect(legacy.vault).toEqual([]);
  });

  it('does not send a link once the scope changed while fetching the card', async () => {
    const p = ports({ selectedRoute: () => null, active: () => false });
    p.value.identityCard = async () => { p.leave(); return 'card'; };
    await expect(createProviderShareAliasApi(p.value).createLink({ providerId: 'p' } as never)).rejects.toThrow(/changed/);
    expect(p.log).toEqual([]);
  });

  it('admits a guest on an approved request through the invitation route', async () => {
    const p = ports();
    p.vault.push({ ...route, resourceId: 'share-1', aliases: { invitations: ['h(link)'] } });
    await createProviderShareAliasApi(p.value).sendRequest('link', 'ignored');
    expect(p.log).toContain('scoped:share-1');
    expect(p.log.find(line => line.startsWith('sendRequest'))).toContain(PRIVATE_PROVIDER_SHARE_IDENTITY_CARD);
    expect(p.vault[0]).toMatchObject({ guest: true, memberId: 'member-1', aliases: { requests: ['req-1'], members: ['member-1'] } });
  });

  it('refuses an admission for another share', async () => {
    const p = ports();
    p.vault.push({ ...route, resourceId: 'share-2', aliases: { requests: ['req-1'] } });
    p.responses.getRequest = { status: 'approved', shareId: 'share-1', memberId: 'member-1' };
    await expect(createProviderShareAliasApi(p.value).getRequest('req-1')).rejects.toThrow('INVALID_AGENT_NET_SHARING_ADMISSION');
    expect(p.vault[0].memberId).toBeUndefined();
  });

  it('binds the member commit to the scope and retires the guest after leaving', async () => {
    const p = ports();
    p.vault.push({ ...route, resourceId: 'share-1', aliases: { members: ['member-1'] } });
    const alias = createProviderShareAliasApi(p.value);
    const result = await alias.setMember('member-1', 'pause' as never);
    expect(result.authorityCommit.isCurrent()).toBe(true);
    p.leave();
    expect(result.authorityCommit.isCurrent()).toBe(false);
    expect(result.authorityCommit.allowsResume()).toBe(false);
    await alias.leave('member-1');
    expect(p.log.slice(-2)).toEqual(['forget:member-1', 'retire:share-1']);
  });

  it('falls back to legacy on an unreadable vault only where allowed', async () => {
    const unreadable = () => { throw new Error('AGENT_NET_SHARING_VAULT_UNREADABLE'); };
    const p = ports({ alias: unreadable });
    const alias = createProviderShareAliasApi(p.value);
    await alias.withdraw('req-1');
    expect(p.log).toEqual(['withdraw:["req-1"]']);
    expect(() => alias.reject('req-1')).toThrow('AGENT_NET_SHARING_VAULT_UNREADABLE');
    const strict = ports({ alias: unreadable, allowsLegacy: () => false });
    expect(() => createProviderShareAliasApi(strict.value).withdraw('req-1')).toThrow('AGENT_NET_SHARING_VAULT_UNREADABLE');
    expect(strict.log).toEqual([]);
  });

  it('forces legacy V1 createLink when forceLegacy or forceLegacyProvider is set even while Agent-Net is active', async () => {
    const byFlag = ports();
    await createProviderShareAliasApi(byFlag.value).createLink({ providerId: 'anthropic', forceLegacy: true } as never);
    expect(byFlag.log).toEqual(['card', expect.stringMatching(/^createLink:.*"identityCard":"card"/)]);
    expect(byFlag.log[1]).not.toContain('forceLegacy');
    expect(byFlag.vault).toEqual([]);

    const byPredicate = ports({ forceLegacyProvider: providerId => providerId === 'anthropic' });
    await createProviderShareAliasApi(byPredicate.value).createLink({ providerId: 'anthropic' } as never);
    expect(byPredicate.log).toEqual(['card', expect.stringMatching(/^createLink:.*"identityCard":"card"/)]);
    expect(byPredicate.vault).toEqual([]);

    const blocked = ports({ allowsLegacy: () => false, forceLegacyProvider: providerId => providerId === 'anthropic' });
    await expect(createProviderShareAliasApi(blocked.value).createLink({ providerId: 'anthropic' } as never))
      .rejects.toMatchObject({ code: 'REMOTE_AGENT_SHARE_LEGACY_DISABLED' });
    expect(blocked.log).toEqual([]);
  });
});
