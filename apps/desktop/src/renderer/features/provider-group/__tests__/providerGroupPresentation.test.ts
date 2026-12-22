import { describe, expect, it } from 'vitest';

import { withLocalProviderGroupAccounts } from '../../../../shared/providerGroup';
import { groupMemberQuotaTarget } from '../GroupMemberQuota';
import { providerGroupAccountCount, shouldExpandProviderGroupByDefault } from '../providerGroupPresentation';

const local = { kind: 'local', providerId: 'base' } as const;
const peer = { kind: 'device', deviceId: 'peer', providerId: 'base' } as const;

describe('provider group default quota expansion', () => {
  it.each([
    { localKeys: ['a'], peerKeys: ['b', 'c'], total: 3, expand: true },
    { localKeys: ['a', 'b'], peerKeys: ['c', 'd'], total: 4, expand: true },
    { localKeys: ['a', 'b'], peerKeys: ['c', 'd', 'e'], total: 5, expand: false },
  ])('counts $total accounts across two computers', ({ localKeys, peerKeys, total, expand }) => {
    const count = providerGroupAccountCount([local, peer], target => ({
      subscriptionAccountKeys: target.kind === 'local' ? localKeys : peerKeys,
    }));
    expect(count).toBe(total);
    expect(shouldExpandProviderGroupByDefault(count)).toBe(expand);
  });

  it('leaves an empty group collapsed', () => {
    const count = providerGroupAccountCount([], () => undefined);
    expect(count).toBe(0);
    expect(shouldExpandProviderGroupByDefault(count)).toBe(false);
  });

  it.each([
    undefined,
    { subscriptionPool: 'openai' as const },
    { subscriptionAccountPool: 'openai' as const, subscriptionAccountKeys: [] },
  ])('treats an unavailable catalog entry or a pool without account keys as unknown (%j)', (provider) => {
    const count = providerGroupAccountCount([local], () => provider);
    expect(count).toBeNull();
    expect(shouldExpandProviderGroupByDefault(count)).toBe(false);
  });

  it('counts individual account rows from localAccountIds once each and deduplicates repeated targets', () => {
    const config = withLocalProviderGroupAccounts({
      members: [], strategy: 'expiring', autoSwitch: true, localAccountIds: ['extra'],
    }, 'base');
    const targets = config.members.map(member => groupMemberQuotaTarget(member, null, null));
    const count = providerGroupAccountCount([...targets, targets[0]], target => (
      target.providerId === 'extra'
        ? { subscriptionPoolAlias: true, subscriptionAccountKeys: ['a', 'b', 'c'] }
        : { subscriptionAccountKeys: ['a'] }
    ));
    expect(count).toBe(2);
    expect(shouldExpandProviderGroupByDefault(count)).toBe(true);
  });

  it('leaves groups with a share of unknown account count collapsed', () => {
    const count = providerGroupAccountCount([local, { kind: 'share', shareId: 'share-1' }], () => ({}));
    expect(count).toBeNull();
    expect(shouldExpandProviderGroupByDefault(count)).toBe(false);
  });
});
