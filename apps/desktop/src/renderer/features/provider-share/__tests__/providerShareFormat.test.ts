import { describe, expect, it } from 'vitest';

import type { ProviderShareReceived } from '@cindy/device-link';

import type { ProviderShareOwnedView } from '../../../../shared/providerShare';
import {
  diffReceivedShares,
  formatShareCountdown,
  formatShareExpiry,
  formatShareMoney,
  formatShareTokens,
  formatShareUnitPrice,
  pendingRequestCountByProvider,
  pendingRequestsFromOwned,
  pendingRequestsFromOwnerState,
  providerShareAgentDeviceId,
  providerShareGate,
  providerShareJoinErrorKind,
  shareAvatarInitial,
  shareLinkRemainingMs,
  sharesClaudeLoginEmail,
  unusedLinksFromOwned,
} from '../providerShareFormat';
import { PROVIDER_SHARE_MANAGE_PARAM, providerShareManagePath } from '../providerShareNavigation';

function received(partial: Partial<ProviderShareReceived>): ProviderShareReceived {
  return {
    shareId: 's1',
    memberId: 'm1',
    providerId: 'xd',
    providerLabel: 'Cindy AI',
    hostDeviceId: 'host-1',
    deviceName: "Magi's Mac Mini",
    owner: { displayName: 'Magi', avatarUrl: null, region: 'global' },
    status: 'active',
    hostOnline: true,
    hostCapable: true,
    ...partial,
  };
}

describe('providerShareFormat', () => {
  it('gates sharing step by step: remote control → remote use → share', () => {
    expect(providerShareGate({ remoteControlEnabled: false, invocationEnabled: true })).toBe('remote-off');
    expect(providerShareGate({ remoteControlEnabled: false, invocationEnabled: false })).toBe('remote-off');
    expect(providerShareGate({ remoteControlEnabled: true, invocationEnabled: false })).toBe('invocation-off');
    expect(providerShareGate({ remoteControlEnabled: true, invocationEnabled: true })).toBe('on');
    expect(providerShareGate({ remoteControlEnabled: null, invocationEnabled: true })).toBe('on');
    expect(providerShareGate({ remoteControlEnabled: null, invocationEnabled: false })).toBe('invocation-off');
  });

  it('formats the link countdown and human expiry for both 24h and sub-hour links', () => {
    expect(formatShareCountdown(24 * 60 * 60_000)).toBe('24:00:00');
    expect(formatShareCountdown(3_665_000)).toBe('1:01:05');
    expect(formatShareCountdown(300_000)).toBe('5:00');
    expect(formatShareCountdown(299_001)).toBe('5:00');
    expect(formatShareCountdown(65_000)).toBe('1:05');
    expect(formatShareCountdown(500)).toBe('0:01');
    expect(formatShareCountdown(0)).toBe('0:00');
    expect(formatShareCountdown(-5_000)).toBe('0:00');

    const t = (key: string, opts?: Record<string, unknown>) => opts ? `${key}:${JSON.stringify(opts)}` : key;
    expect(formatShareExpiry(24 * 60 * 60_000, t)).toBe('providerShare.link.expiresInHours:{"hours":24}');
    expect(formatShareExpiry(23 * 60 * 60_000 + 45 * 60_000, t)).toBe('providerShare.link.expiresInHoursMinutes:{"hours":23,"minutes":45}');
    expect(formatShareExpiry(295_000, t)).toBe('providerShare.link.expiresIn:{"time":"4:55"}');
    expect(formatShareExpiry(0, t)).toBe('providerShare.link.expired');
  });

  it('extracts unexpired unused links newest first and detects legacy servers without links', () => {
    const now = Date.parse('2026-12-18T12:00:00Z');
    const legacy = unusedLinksFromOwned([
      { shareId: 's1', providerId: 'xd', providerLabel: 'Cindy AI', createdAt: '2026-12-18T00:00:00Z', members: [], requests: [] },
    ], now);
    expect(legacy).toEqual({ supported: false, links: [] });

    const current = unusedLinksFromOwned([
      {
        shareId: 's1',
        providerId: 'xd',
        providerLabel: 'Cindy AI',
        createdAt: '2026-12-18T00:00:00Z',
        members: [],
        requests: [],
        links: [
          { linkId: 'a'.repeat(64), createdAt: '2026-12-18T10:00:00Z', expiresAt: '2026-12-19T10:00:00Z' },
          { linkId: 'b'.repeat(64), createdAt: '2026-12-18T11:30:00Z', expiresAt: '2026-12-19T11:30:00Z' },
          { linkId: 'c'.repeat(64), createdAt: '2026-12-17T10:00:00Z', expiresAt: '2026-12-18T10:00:00Z' },
        ],
      },
    ], now);
    expect(current.supported).toBe(true);
    expect(current.links.map((entry) => entry.linkId)).toEqual(['b'.repeat(64), 'a'.repeat(64)]);
  });

  it('computes remaining link time and treats unparsable times as expired', () => {
    const now = Date.parse('2026-10-07T10:00:00Z');
    expect(shareLinkRemainingMs('2026-10-07T10:05:00Z', now)).toBe(300_000);
    expect(shareLinkRemainingMs('2026-10-07T09:59:00Z', now)).toBe(0);
    expect(shareLinkRemainingMs('not a time', now)).toBe(0);
  });

  it('formats tokens compactly and money with two decimals', () => {
    expect(formatShareTokens(1_310_000)).toMatch(/m$/i);
    expect(formatShareTokens(412_000)).toMatch(/k$/i);
    expect(formatShareTokens(-3)).toBe('0');
    expect(formatShareMoney({ amount: 31.2, currency: 'USD' })).toBe('$31.20');
    expect(formatShareMoney({ amount: 4.7, currency: 'CNY' })).toBe('¥4.70');
  });

  it('formats the blended price per million tokens', () => {
    expect(formatShareUnitPrice({ amount: 31_645.16, currency: 'USD' }, 28_900_000_000)).toBe('$1.09');
    expect(formatShareUnitPrice({ amount: 12, currency: 'CNY' }, 2_000_000)).toBe('¥6.00');
    expect(formatShareUnitPrice({ amount: 0.001, currency: 'USD' }, 1_000_000_000)).toBe('<$0.01');
    expect(formatShareUnitPrice(null, 1_000_000)).toBeNull();
    expect(formatShareUnitPrice({ amount: 3, currency: 'USD' }, 0)).toBeNull();
  });

  it('derives an avatar initial from the nickname', () => {
    expect(shareAvatarInitial('magi')).toBe('M');
    expect(shareAvatarInitial('  王一 ')).toBe('王');
    expect(shareAvatarInitial('')).toBe('?');
  });

  it('maps join errors to dialog states', () => {
    expect(providerShareJoinErrorKind('PROVIDER_SHARE_LINK_USED')).toBe('used');
    expect(providerShareJoinErrorKind('PROVIDER_SHARE_LINK_EXPIRED')).toBe('used');
    expect(providerShareJoinErrorKind('NOT_FOUND')).toBe('used');
    expect(providerShareJoinErrorKind('PROVIDER_SHARE_SELF')).toBe('self');
    expect(providerShareJoinErrorKind('PROVIDER_SHARE_ALREADY_MEMBER')).toBe('member');
    expect(providerShareJoinErrorKind('REGION_MISMATCH')).toBe('region');
    expect(providerShareJoinErrorKind('PROVIDER_SHARE_CROSS_REGION_DISABLED')).toBe('region');
    expect(providerShareJoinErrorKind('INVALID_PARAMS')).toBe('invalid');
    expect(providerShareJoinErrorKind('DEVICE_LINK_NOT_CONNECTED')).toBe('error');
    expect(providerShareJoinErrorKind(undefined)).toBe('error');
  });

  it('lists pending requests oldest first and counts them per provider', () => {
    const shares: ProviderShareOwnedView[] = [
      {
        shareId: 's1',
        providerId: 'xd',
        providerLabel: 'Cindy AI',
        createdAt: '2026-10-01T00:00:00Z',
        members: [],
        requests: [
          { requestId: 'r2', displayName: 'B', avatarUrl: null, region: 'global', pairingCode: '2222', createdAt: '2026-10-07T10:05:00Z', expiresAt: '2026-10-08T10:05:00Z' },
          { requestId: 'r1', displayName: 'A', avatarUrl: null, region: 'global', pairingCode: '1111', createdAt: '2026-10-07T10:00:00Z', expiresAt: '2026-10-08T10:00:00Z' },
        ],
      },
      {
        shareId: 's2',
        providerId: 'openai',
        providerLabel: 'OpenAI',
        createdAt: '2026-10-01T00:00:00Z',
        members: [],
        requests: [
          { requestId: 'r3', displayName: 'C', avatarUrl: null, region: 'cn', pairingCode: '3333', createdAt: '2026-10-07T10:02:00Z', expiresAt: '2026-10-08T10:02:00Z' },
        ],
      },
    ];
    const pending = pendingRequestsFromOwned(shares);
    expect(pending.map((item) => item.request.requestId)).toEqual(['r1', 'r3', 'r2']);
    expect(pending[1].share).toEqual({ shareId: 's2', providerId: 'openai', providerLabel: 'OpenAI' });
    const counts = pendingRequestCountByProvider(pending.map((item) => item.share));
    expect(counts.get('xd')).toBe(2);
    expect(counts.get('openai')).toBe(1);
  });

  it('marks requests another computer prompts for and adds the ones this computer prompts for elsewhere', () => {
    const request = (requestId: string, createdAt: string) => ({
      requestId, displayName: requestId, avatarUrl: null, region: 'global' as const, pairingCode: '1111', createdAt, expiresAt: '2026-10-08T10:00:00Z',
    });
    const pending = pendingRequestsFromOwnerState({
      ready: true,
      shares: [{
        shareId: 's1', providerId: 'xd', providerLabel: 'Cindy AI', createdAt: '2026-10-01T00:00:00Z', members: [],
        requests: [request('local', '2026-10-07T10:00:00Z'), request('quiet', '2026-10-07T10:03:00Z')],
      }],
      quietRequestIds: ['quiet'],
      watchedRequests: [
        { request: request('watched', '2026-10-07T10:01:00Z'), share: { shareId: 'g1', providerId: 'xd', providerLabel: 'Cindy AI' }, hostDeviceId: 'group-host' },
        { request: request('stray', '2026-10-07T10:02:00Z'), share: { shareId: 'g1', providerId: 'xd', providerLabel: 'Cindy AI' } },
      ],
    });
    expect(pending.map((item) => [item.request.requestId, item.hostDeviceId ?? null, item.quiet ?? false])).toEqual([
      ['local', null, false],
      ['watched', 'group-host', false],
      ['quiet', null, true],
    ]);
    expect(pendingRequestsFromOwnerState({ ready: false, shares: [], watchedRequests: pending })).toEqual([]);
  });

  it('reports shares whose availability changed or that disappeared', () => {
    const before = [received({ shareId: 'a' }), received({ shareId: 'b' }), received({ shareId: 'c' })];
    const after = [
      received({ shareId: 'a' }),
      received({ shareId: 'b', status: 'paused' }),
      received({ shareId: 'd' }),
    ];
    expect(diffReceivedShares(before, after)).toEqual({
      changed: ['b'], removed: ['c'], revoked: ['b'],
    });
    expect(diffReceivedShares(after, [received({ shareId: 'b', status: 'paused', hostOnline: false })])).toEqual({
      changed: ['b'],
      removed: ['a', 'd'],
      revoked: [],
    });
    const active = received({ shareId: 'e' });
    expect(diffReceivedShares([active], [received({ shareId: 'e', memberId: 'm2' })])).toEqual({
      changed: ['e'], removed: [], revoked: ['e'],
    });
    expect(diffReceivedShares([active], [received({ shareId: 'e', hostOnline: false })])).toEqual({
      changed: ['e'], removed: [], revoked: [],
    });
  });

  it('builds the share agent device id and manage deep link', () => {
    expect(providerShareAgentDeviceId('abc')).toBe('share:abc');
    const url = new URL(providerShareManagePath('custom:my provider'), 'https://x.test');
    expect(url.pathname).toBe('/settings');
    expect(url.searchParams.get('tab')).toBe('providers');
    expect(url.searchParams.get(PROVIDER_SHARE_MANAGE_PARAM)).toBe('custom:my provider');
  });
});

describe('sharesClaudeLoginEmail', () => {
  it('is true only for Claude subscription logins, whose email Claude Code hands to the model', () => {
    expect(sharesClaudeLoginEmail({ id: 'anthropic', source: 'builtin', auth: { method: 'oauth' } })).toBe(true);
    expect(sharesClaudeLoginEmail({ id: 'claude-work', source: 'user', auth: { method: 'oauth', native: 'claude' } })).toBe(true);
    expect(sharesClaudeLoginEmail({ id: 'openai', source: 'builtin', auth: { method: 'oauth', native: 'codex' } })).toBe(false);
    expect(sharesClaudeLoginEmail({ id: 'anthropic-key', source: 'user', auth: { method: 'apiKey' } })).toBe(false);
    expect(sharesClaudeLoginEmail({ id: 'anthropic', source: 'organization', auth: { method: 'apiKey' } })).toBe(false);
    expect(sharesClaudeLoginEmail(undefined)).toBe(false);
  });
});
