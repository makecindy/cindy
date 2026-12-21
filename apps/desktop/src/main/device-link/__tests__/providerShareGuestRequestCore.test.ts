import type { ProviderShareReceived, ProviderShareRequestState } from '@cindy/device-link';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createIpcError } from '../../../shared/ipc-errors.js';
import type { ProviderShareGuestPendingRequest, ProviderShareGuestSession } from '../providerShareGuestCore.js';
import {
  createProviderShareGuestRequests,
  isProviderShareGuestRequestAction,
  parseProviderShareGuestRequestCommand,
  type ProviderShareGuestRequestSources,
} from '../providerShareGuestRequestCore.js';

const pending = (requestId: string): ProviderShareRequestState => ({ requestId, status: 'pending' } as ProviderShareRequestState);
const approved = (requestId: string): ProviderShareRequestState => ({ requestId, status: 'approved' } as ProviderShareRequestState);
const share = { shareId: 'share-1', memberId: 'member-1', owner: { region: 'cn' } } as unknown as ProviderShareReceived;

function harness(overrides: Partial<ProviderShareGuestRequestSources> = {}) {
  const log: string[] = [];
  const settled: ProviderShareRequestState[] = [];
  let current = true;
  const session: ProviderShareGuestSession = {
    pending: new Map<string, ProviderShareGuestPendingRequest>(),
    current: () => current,
    active: () => true,
    refreshMembership: async () => { log.push('membership'); },
    settled: state => { settled.push(state); },
    shareOfMember: memberId => memberId === share.memberId ? share.shareId : null,
    noteLeft: (shareId, memberId) => { log.push(`noteLeft:${shareId}:${memberId}`); },
    dropMember: memberId => { log.push(`drop:${memberId}`); },
  };
  const sources: ProviderShareGuestRequestSources = {
    session: () => session,
    resolveLink: async link => ({ invitation: String(link), region: null }),
    api: {
      preview: async () => { log.push('preview'); return { shareId: share.shareId } as never; },
      sendRequest: async invitation => { log.push(`send:${invitation}`); return pending('request-1'); },
      getRequest: async requestId => { log.push(`get:${requestId}`); return approved(requestId); },
      withdraw: async requestId => { log.push(`withdraw:${requestId}`); },
      leave: async memberId => { log.push(`leave:${memberId}`); },
    },
    identityCard: async () => { log.push('card'); return 'card'; },
    crossRegion: {
      preview: async () => { throw new Error('cross'); },
      sendRequest: async () => { throw new Error('cross'); },
      getRequest: async () => { throw new Error('cross'); },
      withdraw: async () => { throw new Error('cross'); },
      leave: async () => false,
      refresh: async () => { throw new Error('cross'); },
      waitForReceived: async () => true,
    },
    refreshReceived: async reason => { log.push(`refresh:${reason}`); },
    refreshReceivedAfterCurrent: async reason => { log.push(`refreshAfter:${reason}`); },
    prefs: {
      forget: async (shareId, guard) => { guard(); log.push(`forget:${shareId}`); },
      setCredentialConsent: async (shareId, region, skip, guard) => { guard(); log.push(`consent:${shareId}:${region}:${skip}`); },
      credentialConsentSkipped: () => true,
    },
    findReceivedShare: shareId => shareId === share.shareId ? share : null,
    directoryRegion: () => 'global',
    pollMs: 10,
    ...overrides,
  };
  return { requests: createProviderShareGuestRequests(sources), sources, session, log, settled, switchAccount: () => { current = false; } };
}

afterEach(() => { vi.useRealTimers(); });

describe('provider share guest request commands', () => {
  it('parses only the guest request actions with the existing limits', () => {
    expect(isProviderShareGuestRequestAction('send-request')).toBe(true);
    expect(isProviderShareGuestRequestAction('received')).toBe(false);
    expect(parseProviderShareGuestRequestCommand({ action: 'set-credential-consent', shareId: 's', skip: false }))
      .toEqual({ action: 'set-credential-consent', shareId: 's', skip: false });
    expect(() => parseProviderShareGuestRequestCommand({ action: 'set-credential-consent', shareId: 's' })).toThrow('skip is required');
    expect(() => parseProviderShareGuestRequestCommand({ action: 'preview', link: 'x'.repeat(4097) })).toThrow();
    expect(() => parseProviderShareGuestRequestCommand({ action: 'leave', memberId: '' })).toThrow();
    expect(() => parseProviderShareGuestRequestCommand({ action: 'received' })).toThrow('Unknown command');
  });

  it('checks the caller guard before the identity card and before the request is sent', async () => {
    for (const failAt of [1, 2, 3]) {
      const { requests, log } = harness();
      let seen = 0;
      const guard = () => { if (++seen === failAt) throw createIpcError('PRECONDITION_FAILED', 'held'); };
      await expect(requests.execute({ action: 'send-request', link: 'invite' }, guard)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(log.some(entry => entry.startsWith('send:'))).toBe(false);
      if (failAt > 1) expect(log).toContain('preview');
      expect(log.includes('card')).toBe(failAt === 3);
    }
  });

  it('polls a pending request until it settles and refreshes received shares on approval', async () => {
    vi.useFakeTimers();
    const { requests, session, log, settled } = harness();
    const guard = vi.fn();
    await expect(requests.execute({ action: 'send-request', link: 'invite' }, guard)).resolves.toMatchObject({ status: 'pending' });
    expect(guard).toHaveBeenCalledTimes(3);
    expect(session.pending.has('request-1')).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(log).toEqual(['preview', 'card', 'send:invite', 'get:request-1', 'refresh:approved']);
    expect(settled).toEqual([approved('request-1')]);
    expect(session.pending.size).toBe(0);
  });

  it('refuses a send once the account changed and never polls for it', async () => {
    const h = harness({ identityCard: async () => { h.switchAccount(); return 'card'; } });
    await expect(h.requests.send('invite')).rejects.toMatchObject({ code: 'DEVICE_LINK_NOT_CONNECTED' });
    expect(h.log).toEqual(['preview']);
  });

  it('refreshes membership when the server says the guest already joined', async () => {
    const base = harness().sources.api;
    const { requests, log } = harness({ api: {
      ...base, preview: async () => { throw createIpcError('PROVIDER_SHARE_ALREADY_MEMBER', 'member'); },
    } });
    await expect(requests.preview('invite')).rejects.toMatchObject({ code: 'PROVIDER_SHARE_ALREADY_MEMBER' });
    expect(log).toEqual(['membership']);
  });

  it('forgets credential consent before leaving and only then drops the member', async () => {
    const { requests, log } = harness();
    const guard = vi.fn();
    await expect(requests.execute({ action: 'leave', memberId: 'member-1' }, guard)).resolves.toEqual({ ok: true });
    expect(log).toEqual(['forget:share-1', 'leave:member-1', 'noteLeft:share-1:member-1', 'drop:member-1', 'refresh:left']);
    expect(guard).toHaveBeenCalledTimes(4);
  });

  it('stops leaving when the consent removal cannot be saved', async () => {
    const internal = harness({ prefs: {
      forget: async () => { throw new Error('disk'); }, setCredentialConsent: async () => {}, credentialConsentSkipped: () => false,
    } });
    await expect(internal.requests.leave('member-1')).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(internal.log).toEqual([]);
    const held = harness({ prefs: {
      forget: async () => { throw createIpcError('PRECONDITION_FAILED', 'held'); }, setCredentialConsent: async () => {}, credentialConsentSkipped: () => false,
    } });
    await expect(held.requests.leave('member-1')).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(held.log).toEqual([]);
  });

  it('distinguishes an unknown membership from received shares that are not ready yet', async () => {
    const unknown = harness();
    await expect(unknown.requests.leave('member-x')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(unknown.log).toEqual(['refreshAfter:leave-lookup']);
    const notReady = harness({ crossRegion: { ...harness().sources.crossRegion, waitForReceived: async () => false } });
    await expect(notReady.requests.leave('member-x')).rejects.toMatchObject({ code: 'DEVICE_LINK_NOT_CONNECTED' });
  });

  it('reports a hold instead of a missing membership when the lookup refresh was skipped', async () => {
    const lookup = harness();
    let held = false;
    lookup.sources.refreshReceivedAfterCurrent = async () => { held = true; };
    const guard = () => { if (held) throw createIpcError('PRECONDITION_FAILED', 'held'); };
    await expect(lookup.requests.leave('member-x', guard)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('saves credential consent under the directory region and reports the stored value', async () => {
    const { requests, log } = harness();
    const guard = vi.fn();
    await expect(requests.execute({ action: 'set-credential-consent', shareId: 'share-1', skip: true }, guard)).resolves.toEqual({ skip: true });
    expect(log).toEqual(['consent:share-1:global:true']);
    expect(guard).toHaveBeenCalledTimes(2);
    await expect(requests.setCredentialConsent('missing', true)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const failing = harness({ prefs: {
      forget: async () => {}, setCredentialConsent: async () => { throw new Error('disk'); }, credentialConsentSkipped: () => false,
    } });
    await expect(failing.requests.setCredentialConsent('share-1', true)).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('withdraws after the guard and forgets the pending poll', async () => {
    vi.useFakeTimers();
    const { requests, session, log } = harness();
    await requests.send('invite');
    await expect(requests.execute({ action: 'withdraw', requestId: 'request-1' }, () => { throw createIpcError('PRECONDITION_FAILED', 'held'); }))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(session.pending.has('request-1')).toBe(true);
    await requests.withdraw('request-1');
    expect(session.pending.size).toBe(0);
    await vi.advanceTimersByTimeAsync(50);
    expect(log).toEqual(['preview', 'card', 'send:invite', 'withdraw:request-1']);
  });
});
