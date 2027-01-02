import type { ProviderShareReceived, ProviderShareRequestState } from '@cindy/device-link';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createIpcError } from '../../../shared/ipc-errors.js';
import type { ProviderShareGuestPendingRequest, ProviderShareGuestSession } from '../providerShareGuestCore.js';
import {
  createProviderShareGuestRemoteStatuses,
  createProviderShareGuestRequests,
  isProviderShareGuestRequestAction,
  parseProviderShareAcceptInvitationCommand,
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

  it('does not publish an approved request after the account changes during the received-list refresh', async () => {
    vi.useFakeTimers();
    const refresh = Promise.withResolvers<void>();
    const refreshReceived = vi.fn(() => refresh.promise);
    const h = harness({ refreshReceived });

    await h.requests.send('invite');
    await vi.advanceTimersByTimeAsync(10);
    expect(refreshReceived).toHaveBeenCalledExactlyOnceWith('approved');
    h.switchAccount();
    refresh.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.settled).toEqual([]);
  });

  it('resumes a cross-region poll whose reply arrived during an aborted account boundary', async () => {
    vi.useFakeTimers();
    const status = Promise.withResolvers<ProviderShareRequestState>();
    const getRequest = vi.fn(async () => approved('request-1')).mockReturnValueOnce(status.promise);
    const h = harness({
      resolveLink: async () => ({ invitation: 'invite', region: 'cn' }),
      crossRegion: {
        ...harness().sources.crossRegion,
        sendRequest: async () => ({ state: pending('request-1'), requestToken: 'fixture' }),
        getRequest,
        refresh: async () => {},
      },
    });
    let boundaryPending = false;
    h.session.current = () => !boundaryPending;

    await h.requests.send('invite');
    await vi.advanceTimersByTimeAsync(10);
    expect(getRequest).toHaveBeenCalledExactlyOnceWith('cn', 'request-1', 'fixture');
    boundaryPending = true;
    status.resolve(approved('request-1'));
    await vi.advanceTimersByTimeAsync(30);
    expect(getRequest).toHaveBeenCalledTimes(1);
    expect(h.settled).toEqual([]);

    boundaryPending = false;
    await vi.advanceTimersByTimeAsync(30);
    expect(getRequest).toHaveBeenCalledTimes(2);
    expect(h.settled).toEqual([approved('request-1')]);
    expect(h.session.pending.size).toBe(0);
  });

  it.each(['same account resumes', 'new account'] as const)('defers an approved notification while the boundary is pending (%s)', async outcome => {
    vi.useFakeTimers();
    const refresh = Promise.withResolvers<void>();
    const refreshReceived = vi.fn(() => refresh.promise);
    const getRequest = vi.fn(async () => approved('request-1'));
    const h = harness({ refreshReceived, api: { ...harness().sources.api, getRequest } });
    let boundaryPending = false;
    let ownerChanged = false;
    h.session.current = () => !boundaryPending && !ownerChanged;
    h.session.active = () => !ownerChanged;

    await h.requests.send('invite');
    await vi.advanceTimersByTimeAsync(10);
    expect(refreshReceived).toHaveBeenCalledExactlyOnceWith('approved');
    boundaryPending = true;
    refresh.resolve();
    await vi.advanceTimersByTimeAsync(30);
    expect(h.settled).toEqual([]);
    expect(getRequest).toHaveBeenCalledTimes(1);

    ownerChanged = outcome === 'new account';
    boundaryPending = false;
    if (ownerChanged) {
      const next = harness();
      await next.requests.send('invite');
      await vi.advanceTimersByTimeAsync(30);
      expect(next.settled).toEqual([approved('request-1')]);
    } else {
      await vi.advanceTimersByTimeAsync(30);
      expect(h.session.pending.size).toBe(0);
    }

    expect(h.settled).toEqual(ownerChanged ? [] : [approved('request-1')]);
    expect(getRequest).toHaveBeenCalledTimes(1);
    expect(refreshReceived).toHaveBeenCalledTimes(1);
  });

  it('retries a failed status read but delivers approval once even when the received-list refresh fails', async () => {
    vi.useFakeTimers();
    const getRequest = vi.fn(async () => approved('request-1'))
      .mockRejectedValueOnce(new Error('status unavailable'));
    const refreshReceived = vi.fn(async () => { throw new Error('fixture details'); });
    const warn = vi.fn();
    const h = harness({ api: { ...harness().sources.api, getRequest }, refreshReceived, warn });

    await h.requests.send('invite');
    await vi.advanceTimersByTimeAsync(10);
    expect(h.settled).toEqual([]);
    await vi.advanceTimersByTimeAsync(40);

    expect(getRequest).toHaveBeenCalledTimes(2);
    expect(refreshReceived).toHaveBeenCalledExactlyOnceWith('approved');
    expect(h.settled).toEqual([approved('request-1')]);
    expect(h.session.pending.size).toBe(0);
    expect(warn).toHaveBeenLastCalledWith('provider share approval refresh failed', {});
  });

  it('only polls once when a repeated send returns the same pending request', async () => {
    vi.useFakeTimers();
    const getRequest = vi.fn(async () => approved('request-1'));
    const h = harness({ api: { ...harness().sources.api, getRequest } });

    await h.requests.send('invite');
    await h.requests.send('invite');
    await vi.advanceTimersByTimeAsync(40);

    expect(getRequest).toHaveBeenCalledExactlyOnceWith('request-1');
    expect(h.settled).toEqual([approved('request-1')]);
  });

  it.each(['status read', 'received-list refresh'] as const)('ignores a replaced same-ID request after its late %s', async phase => {
    vi.useFakeTimers();
    const old = { ...approved('request-1'), memberId: 'member-old' };
    const latest = { ...approved('request-1'), memberId: 'member-new' };
    const oldStatus = Promise.withResolvers<ProviderShareRequestState>();
    const oldRefresh = Promise.withResolvers<void>();
    const getRequest = vi.fn(async (): Promise<ProviderShareRequestState> => latest)
      .mockImplementationOnce(() => phase === 'status read' ? oldStatus.promise : Promise.resolve(old));
    const refreshReceived = vi.fn(async () => {})
      .mockImplementationOnce(() => phase === 'received-list refresh' ? oldRefresh.promise : Promise.resolve());
    const h = harness({ api: { ...harness().sources.api, getRequest }, refreshReceived });

    await h.requests.send('old');
    await vi.advanceTimersByTimeAsync(10);
    expect(getRequest).toHaveBeenCalledExactlyOnceWith('request-1');
    if (phase === 'received-list refresh') expect(refreshReceived).toHaveBeenCalledExactlyOnceWith('approved');

    await h.requests.send('new');
    await vi.advanceTimersByTimeAsync(10);
    expect(h.settled).toEqual([latest]);
    oldStatus.resolve(old);
    oldRefresh.resolve();
    await vi.advanceTimersByTimeAsync(40);

    expect(h.settled).toEqual([latest]);
    expect(getRequest).toHaveBeenCalledTimes(2);
    expect(h.session.pending.size).toBe(0);
  });

  it('leaves the newer same-ID poll intact after the previous withdraw completes', async () => {
    vi.useFakeTimers();
    const finishWithdraw = Promise.withResolvers<void>();
    const withdraw = vi.fn(() => finishWithdraw.promise);
    const h = harness({ api: { ...harness().sources.api, withdraw } });

    await h.requests.send('old');
    const withdrawing = h.requests.withdraw('request-1');
    expect(withdraw).toHaveBeenCalledExactlyOnceWith('request-1');
    await h.requests.send('new');
    finishWithdraw.resolve();
    await withdrawing;
    await vi.advanceTimersByTimeAsync(20);

    expect(h.settled).toEqual([approved('request-1')]);
  });

  it('returns an immediate approval without polling the previous same-ID entry again', async () => {
    vi.useFakeTimers();
    const getRequest = vi.fn(async () => approved('request-1'));
    const sendRequest = vi.fn(async () => pending('request-1'))
      .mockResolvedValueOnce(pending('request-1')).mockResolvedValueOnce(approved('request-1'));
    const h = harness({ api: { ...harness().sources.api, getRequest, sendRequest } });

    await h.requests.send('invite');
    await expect(h.requests.send('invite')).resolves.toEqual(approved('request-1'));
    await vi.advanceTimersByTimeAsync(40);

    expect(getRequest).not.toHaveBeenCalled();
    expect(h.settled).toEqual([]);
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

describe('remote status of a repeated same-ID request', () => {
  const link = 'invite';
  const reply = (status: ProviderShareRequestState['status']): ProviderShareRequestState =>
    ({ requestId: 'request-1', status, pairingCode: '4712', expiresAt: new Date(Date.now() + 600_000).toISOString() });

  function remoteHarness(overrides: Partial<ProviderShareGuestRequestSources> = {}) {
    const sendRequest = vi.fn(async () => reply('pending'));
    const getRequest = vi.fn(async () => reply('pending'));
    const withdraw = vi.fn(async () => {});
    const h = harness({ api: { ...harness().sources.api, sendRequest, getRequest, withdraw }, ...overrides });
    const accept = (controller: string) => h.requests.receiveRemote({ operation: 'accept', link }, controller);
    const read = async (controller = 'phone') =>
      (await h.requests.receiveRemote({ operation: 'status', requestId: 'request-1' }, controller)).status;
    return { ...h, sendRequest, getRequest, withdraw, accept, read };
  }

  it.each(['approved', 'rejected', 'expired', 'withdrawn'] as const)(
    'reports %s from a repeated send to the original controller without another poll', async status => {
      vi.useFakeTimers();
      const h = remoteHarness();
      await expect(h.accept('phone')).resolves.toMatchObject({ status: 'pending', requestId: 'request-1' });
      h.sendRequest.mockResolvedValueOnce(reply(status));
      await expect(h.accept('second-phone')).resolves.toEqual({ status });

      await expect(h.read()).resolves.toBe(status);
      await expect(h.read('second-phone')).resolves.toBe('unknown');
      await vi.advanceTimersByTimeAsync(40);
      expect(h.getRequest).not.toHaveBeenCalled();
      expect(h.settled).toEqual([]);
    },
  );

  it('reports a cross-region approval from a repeated send', async () => {
    vi.useFakeTimers();
    const sendRequest = vi.fn(async () => ({ state: reply('approved'), requestToken: 'fixture' }))
      .mockResolvedValueOnce({ state: reply('pending'), requestToken: 'fixture' });
    const h = remoteHarness({
      resolveLink: async () => ({ invitation: link, region: 'cn' }),
      crossRegion: { ...harness().sources.crossRegion, sendRequest },
    });
    await h.accept('phone');
    await expect(h.read()).resolves.toBe('pending');
    await h.requests.send(link);
    await expect(h.read()).resolves.toBe('approved');
  });

  async function overlap(h: ReturnType<typeof remoteHarness>, second: () => Promise<unknown>, last: ProviderShareRequestState,
    first = reply('pending')) {
    const firstReply = Promise.withResolvers<ProviderShareRequestState>();
    const secondReply = Promise.withResolvers<ProviderShareRequestState>();
    const calls = h.sendRequest.mock.calls.length;
    h.sendRequest.mockReturnValueOnce(firstReply.promise).mockReturnValueOnce(secondReply.promise);
    const accepting = h.accept('phone');
    const following = second();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.sendRequest).toHaveBeenCalledTimes(calls + 2);
    firstReply.resolve(first);
    secondReply.resolve(last);
    return Promise.all([accepting, following]);
  }

  it.each(['approved', 'rejected', 'expired', 'withdrawn'] as const)(
    'keeps %s for the first phone when a second phone receives it as the first accept returns', async status => {
      vi.useFakeTimers();
      const h = remoteHarness();
      await expect(overlap(h, () => h.accept('second-phone'), reply(status))).resolves.toMatchObject([
        { status: 'pending', requestId: 'request-1' }, { status },
      ]);
      await expect(h.read()).resolves.toBe(status);
      await expect(h.read('second-phone')).resolves.toBe('unknown');
      await expect(h.read('stranger')).resolves.toBe('unknown');
      await vi.advanceTimersByTimeAsync(40);
      await expect(h.read()).resolves.toBe(status);
      expect(h.settled).toEqual([]);
      expect(h.getRequest).not.toHaveBeenCalled();
      expect(h.log.filter(entry => entry === 'refresh:approved')).toHaveLength(status === 'approved' ? 1 : 0);
    },
  );

  it.each(['same region', 'cross region'] as const)(
    'keeps an approval that the desktop receives as the first phone accept returns (%s)', async scope => {
      vi.useFakeTimers();
      const refresh = vi.fn(async () => {});
      const h = remoteHarness({
        refreshReceived: refresh,
        ...(scope === 'cross region' ? {
          resolveLink: async () => ({ invitation: link, region: 'cn' as const }),
          crossRegion: {
            ...harness().sources.crossRegion, refresh,
            sendRequest: async () => ({ state: await h.sendRequest(), requestToken: 'fixture' }),
          },
        } : {}),
      });
      await overlap(h, () => h.requests.send(link), reply('approved'));
      await expect(h.read()).resolves.toBe('approved');
      expect(h.settled).toEqual([]);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(h.session.pending.size).toBe(0);
    },
  );

  it('tells an already waiting desktop once when two phone accepts overlap', async () => {
    vi.useFakeTimers();
    const h = remoteHarness();
    await h.requests.send(link);
    await overlap(h, () => h.accept('second-phone'), reply('approved'));
    await vi.advanceTimersByTimeAsync(40);
    await expect(h.read()).resolves.toBe('approved');
    expect(h.settled).toMatchObject([{ requestId: 'request-1', status: 'approved' }]);
    expect(h.getRequest).not.toHaveBeenCalled();
  });

  it('polls a pending reply that arrives after the approval and reports the result once', async () => {
    vi.useFakeTimers();
    const h = remoteHarness();
    const first = Promise.withResolvers<ProviderShareRequestState>();
    h.sendRequest.mockReturnValueOnce(first.promise).mockResolvedValueOnce(reply('approved'));
    const accepting = h.accept('phone');
    await vi.advanceTimersByTimeAsync(0);
    await expect(h.accept('second-phone')).resolves.toEqual({ status: 'approved' });
    first.resolve(reply('pending'));
    await expect(accepting).resolves.toMatchObject({ status: 'pending' });
    await expect(h.read()).resolves.toBe('pending');
    h.getRequest.mockResolvedValueOnce(reply('approved'));
    await vi.advanceTimersByTimeAsync(40);
    await expect(h.read()).resolves.toBe('approved');
    expect(h.getRequest).toHaveBeenCalledTimes(1);
    expect(h.settled).toHaveLength(1);
  });

  it('keeps an overlapping approval inside the account that requested it', async () => {
    vi.useFakeTimers();
    const h = remoteHarness();
    const previous = h.session;
    let session = previous;
    let previousCurrent = true;
    previous.current = () => previousCurrent;
    h.sources.session = () => session;
    await overlap(h, () => h.accept('second-phone'), reply('approved'));
    previousCurrent = false;
    session = { ...previous, pending: new Map(), current: () => true };
    await expect(h.read()).resolves.toBe('unknown');
    await h.accept('phone');
    await expect(h.read()).resolves.toBe('pending');
    session = previous;
    await expect(h.read()).resolves.toBe('unknown');
    previousCurrent = true;
    await expect(h.read()).resolves.toBe('approved');
  });

  it('retires an overlapping approval at the original request deadline', async () => {
    vi.useFakeTimers();
    const h = remoteHarness();
    const until = (lifetime: number) => new Date(Date.now() + lifetime).toISOString();
    await overlap(h, () => h.accept('second-phone'), { ...reply('approved'), expiresAt: until(600_000) },
      { ...reply('pending'), expiresAt: until(1_000) });
    await vi.advanceTimersByTimeAsync(60_999);
    await expect(h.read()).resolves.toBe('approved');
    await vi.advanceTimersByTimeAsync(1);
    await expect(h.read()).resolves.toBe('unknown');
  });

  it.each(['same account resumes', 'new account'] as const)(
    'keeps the approval with its own account when the boundary changes during refresh (%s)', async outcome => {
      vi.useFakeTimers();
      const refresh = Promise.withResolvers<void>();
      const h = remoteHarness({ refreshReceived: () => refresh.promise });
      let current = true;
      let session = h.session;
      h.session.current = () => current;
      h.sources.session = () => session;
      await h.accept('phone');
      h.sendRequest.mockResolvedValueOnce(reply('approved'));
      const repeated = expect(h.requests.send(link)).rejects.toMatchObject({ code: 'DEVICE_LINK_NOT_CONNECTED' });
      await vi.advanceTimersByTimeAsync(0);
      current = false;
      refresh.resolve();
      await repeated;
      await expect(h.read()).resolves.toBe('unknown');

      if (outcome === 'new account') session = { ...h.session, pending: new Map(), current: () => true };
      else current = true;
      await expect(h.read()).resolves.toBe(outcome === 'new account' ? 'unknown' : 'approved');
    },
  );

  it('keeps polling the original request when a repeated approval arrives during an account boundary', async () => {
    vi.useFakeTimers();
    const h = remoteHarness();
    let current = true;
    h.session.current = () => current;
    await h.accept('phone');
    const late = Promise.withResolvers<ProviderShareRequestState>();
    h.sendRequest.mockReturnValueOnce(late.promise);
    const repeated = expect(h.requests.send(link)).rejects.toMatchObject({ code: 'DEVICE_LINK_NOT_CONNECTED' });
    await vi.advanceTimersByTimeAsync(0);
    current = false;
    late.resolve(reply('approved'));
    await repeated;
    current = true;
    await expect(h.read()).resolves.toBe('pending');
    h.getRequest.mockResolvedValueOnce(reply('approved'));
    await vi.advanceTimersByTimeAsync(10);
    await expect(h.read()).resolves.toBe('approved');
  });

  it.each(['status read', 'withdraw'] as const)('keeps a repeated approval after the previous late %s', async phase => {
    vi.useFakeTimers();
    const lateStatus = Promise.withResolvers<ProviderShareRequestState>();
    const lateWithdraw = Promise.withResolvers<void>();
    const h = remoteHarness();
    await h.accept('phone');
    h.getRequest.mockReturnValueOnce(lateStatus.promise);
    h.withdraw.mockReturnValueOnce(lateWithdraw.promise);
    const withdrawing = phase === 'withdraw' ? h.requests.withdraw('request-1') : vi.advanceTimersByTimeAsync(10);
    if (phase === 'status read') await withdrawing;
    h.sendRequest.mockResolvedValueOnce(reply('approved'));
    await h.requests.send(link);
    lateStatus.resolve(reply('rejected'));
    lateWithdraw.resolve();
    await withdrawing;
    await vi.advanceTimersByTimeAsync(40);
    await expect(h.read()).resolves.toBe('approved');
    expect(h.getRequest).toHaveBeenCalledTimes(phase === 'status read' ? 1 : 0);
  });

  it.each(['approved', 'withdrawn'] as const)('returns to pending when a %s ID is requested again, then follows the new result', async first => {
    vi.useFakeTimers();
    const h = remoteHarness();
    await h.accept('phone');
    if (first === 'withdrawn') await h.requests.withdraw('request-1');
    else {
      h.sendRequest.mockResolvedValueOnce(reply('approved'));
      await h.requests.send(link);
    }
    await expect(h.read()).resolves.toBe(first);

    await h.accept('phone');
    await expect(h.read()).resolves.toBe('pending');
    h.getRequest.mockResolvedValueOnce(reply('rejected'));
    await vi.advanceTimersByTimeAsync(10);
    await expect(h.read()).resolves.toBe('rejected');
  });

  it('reports a withdrawal that completed during an aborted account boundary', async () => {
    vi.useFakeTimers();
    const finish = Promise.withResolvers<void>();
    const h = remoteHarness();
    let current = true;
    h.session.current = () => current;
    await h.accept('phone');
    h.withdraw.mockReturnValueOnce(finish.promise);
    const withdrawing = h.requests.withdraw('request-1');
    current = false;
    finish.resolve();
    await withdrawing;
    await expect(h.read()).resolves.toBe('unknown');
    current = true;
    await expect(h.read()).resolves.toBe('withdrawn');
  });

  it.each(['approved', 'rejected', 'expired'] as const)(
    'tells the waiting desktop once when a phone receives %s for the same request', async status => {
      vi.useFakeTimers();
      const notified = vi.fn();
      const h = remoteHarness();
      h.session.settled = notified;
      await h.requests.send(link);
      h.sendRequest.mockResolvedValue(reply(status));
      await expect(h.accept('phone')).resolves.toEqual({ status });
      expect(notified).toHaveBeenCalledExactlyOnceWith(reply(status), { shareId: share.shareId });
      expect(h.session.pending.size).toBe(0);
      expect(h.log.filter(entry => entry === 'refresh:approved')).toHaveLength(status === 'approved' ? 1 : 0);

      await h.accept('phone');
      await h.accept('second-phone');
      await vi.advanceTimersByTimeAsync(40);
      expect(notified).toHaveBeenCalledTimes(1);
      expect(h.getRequest).not.toHaveBeenCalled();
      await expect(h.read()).resolves.toBe('unknown');
    },
  );

  it('keeps the desktop waiting through a repeated pending phone request', async () => {
    vi.useFakeTimers();
    const h = remoteHarness();
    await h.requests.send(link);
    await h.accept('phone');
    h.sendRequest.mockResolvedValueOnce(reply('approved'));
    await h.accept('second-phone');
    expect(h.settled).toEqual([reply('approved')]);
    await expect(h.read()).resolves.toBe('approved');
    await expect(h.read('second-phone')).resolves.toBe('unknown');
  });

  it('keeps the original link preview when the phone could not load one', async () => {
    vi.useFakeTimers();
    const preview = vi.fn(async () => ({ shareId: share.shareId }) as never);
    const h = remoteHarness();
    h.sources.api.preview = preview;
    const notified = vi.fn();
    h.session.settled = notified;
    await h.requests.send(link);
    preview.mockRejectedValue(new Error('preview unavailable'));
    await h.accept('phone');
    h.sendRequest.mockResolvedValueOnce(reply('approved'));
    await h.accept('phone');
    expect(notified).toHaveBeenCalledExactlyOnceWith(reply('approved'), { shareId: share.shareId });
  });

  it('delivers a cross-region approval to the waiting desktop even when the list refresh fails', async () => {
    vi.useFakeTimers();
    const sendRequest = vi.fn(async () => ({ state: reply('approved'), requestToken: 'fixture' }))
      .mockResolvedValueOnce({ state: reply('pending'), requestToken: 'fixture' });
    const h = remoteHarness({
      resolveLink: async () => ({ invitation: link, region: 'cn' }),
      crossRegion: { ...harness().sources.crossRegion, sendRequest },
    });
    await h.requests.send(link);
    await expect(h.accept('phone')).resolves.toEqual({ status: 'approved' });
    expect(h.settled).toEqual([reply('approved')]);
  });

  it.each(['same account resumes', 'new account'] as const)(
    'holds the desktop notification when the account is suspended during the phone refresh (%s)', async outcome => {
      vi.useFakeTimers();
      const refresh = Promise.withResolvers<void>();
      const refreshReceived = vi.fn(() => refresh.promise);
      const h = remoteHarness({ refreshReceived });
      let current = true;
      let active = true;
      h.session.current = () => current;
      h.session.active = () => active;
      await h.requests.send(link);
      const result = reply('approved');
      h.sendRequest.mockResolvedValueOnce(result);
      const accepted = expect(h.accept('phone')).rejects.toMatchObject({ code: 'SHARE_UNAVAILABLE' });
      await vi.advanceTimersByTimeAsync(0);
      expect(refreshReceived).toHaveBeenCalledExactlyOnceWith('approved');
      current = false;
      refresh.resolve();
      await accepted;
      await vi.advanceTimersByTimeAsync(30);
      expect(h.settled).toEqual([]);

      if (outcome === 'new account') active = false;
      else current = true;
      await vi.advanceTimersByTimeAsync(30);
      expect(h.settled).toEqual(outcome === 'new account' ? [] : [result]);
      expect(h.getRequest).not.toHaveBeenCalled();
      expect(refreshReceived).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['requested again', 'withdrawn', 'approved for another phone', 'approved in the desktop dialog'] as const)(
    'does not repeat or revive the desktop result when the request is %s during the phone refresh', async change => {
      vi.useFakeTimers();
      const refresh = Promise.withResolvers<void>();
      const refreshReceived = vi.fn(async () => {}).mockReturnValueOnce(refresh.promise);
      const h = remoteHarness({ refreshReceived });
      await h.requests.send(link);
      const old = { ...reply('approved'), memberId: 'member-old' };
      const latest = { ...reply('approved'), memberId: 'member-new' };
      h.sendRequest.mockResolvedValueOnce(old);
      const accepted = h.accept('phone');
      await vi.advanceTimersByTimeAsync(0);
      expect(refreshReceived).toHaveBeenCalledTimes(1);

      if (change === 'requested again') await h.requests.send(link);
      else if (change === 'withdrawn') await h.requests.withdraw('request-1');
      else {
        h.sendRequest.mockResolvedValueOnce(latest);
        if (change === 'approved for another phone') await h.accept('second-phone');
        else await expect(h.requests.send(link)).resolves.toEqual(latest);
      }
      refresh.resolve();
      await accepted;
      expect(h.settled).toEqual(change === 'approved for another phone' ? [latest] : []);

      h.getRequest.mockResolvedValue(latest);
      await vi.advanceTimersByTimeAsync(20);
      expect(h.settled).toEqual(change === 'requested again' || change === 'approved for another phone' ? [latest] : []);
      expect(h.session.pending.size).toBe(0);
    },
  );

  it('shares remote statuses across request instances per pending session map and isolates switches', async () => {
    vi.useFakeTimers();
    const remoteStatuses = createProviderShareGuestRemoteStatuses();
    const h = remoteHarness({ remoteStatuses });
    let active = h.session;
    h.sources.session = () => active;
    await expect(h.accept('phone')).resolves.toMatchObject({ status: 'pending', requestId: 'request-1' });
    const sibling = createProviderShareGuestRequests({ ...h.sources, remoteStatuses, session: () => active });
    await expect(sibling.receiveRemote({ operation: 'status', requestId: 'request-1' }, 'phone')).resolves.toEqual({ status: 'pending' });
    await expect(sibling.receiveRemote({ operation: 'status', requestId: 'request-1' }, 'other')).resolves.toEqual({ status: 'unknown' });
    await sibling.withdraw('request-1');
    await expect(h.read('phone')).resolves.toBe('withdrawn');
    active = { ...h.session, pending: new Map<string, ProviderShareGuestPendingRequest>() };
    await expect(sibling.receiveRemote({ operation: 'status', requestId: 'request-1' }, 'phone')).resolves.toEqual({ status: 'unknown' });
  });

  it('runs the per-call guard before remote preview and accept dispatch', async () => {
    const h = remoteHarness();
    const preview = vi.fn(async () => ({ shareId: share.shareId, state: 'unused', providerLabel: 'P', owner: { displayName: 'O' } }) as never);
    h.sources.api.preview = preview;
    const stop = () => { throw createIpcError('PRECONDITION_FAILED', 'stopped'); };
    await expect(h.requests.receiveRemote({ operation: 'preview', link }, 'phone', stop)).rejects.toMatchObject({ code: 'SHARE_UNAVAILABLE' });
    await expect(h.requests.receiveRemote({ operation: 'accept', link }, 'phone', stop)).rejects.toMatchObject({ code: 'SHARE_UNAVAILABLE' });
    expect(preview).not.toHaveBeenCalled();
    expect(h.sendRequest).not.toHaveBeenCalled();
  });

  it('parses accept-invitation, calls accept API, drops invitation, and refreshes received after current', async () => {
    expect(parseProviderShareAcceptInvitationCommand({ action: 'accept-invitation', memberId: 'mem-inv' }))
      .toEqual({ action: 'accept-invitation', memberId: 'mem-inv' });
    expect(() => parseProviderShareAcceptInvitationCommand({ action: 'accept-invitation', memberId: '' })).toThrow();

    const h = harness({
      api: {
        ...harness().sources.api,
        acceptInvitation: async memberId => {
          h.log.push(`accept:${memberId}`);
          return { shareId: 'share-inv', memberId, status: 'active', ownerPaused: false };
        },
      },
    });
    h.session.dropInvitation = memberId => { h.log.push(`dropInvitation:${memberId}`); };

    await expect(h.requests.acceptInvitation('mem-inv')).resolves.toEqual({
      shareId: 'share-inv',
      memberId: 'mem-inv',
      status: 'active',
      ownerPaused: false,
    });
    expect(h.log).toEqual(['accept:mem-inv', 'dropInvitation:mem-inv', 'refreshAfter:accepted-invitation']);
  });
});
