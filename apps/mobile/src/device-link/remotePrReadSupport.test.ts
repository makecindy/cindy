import { describe, expect, it, vi } from 'vitest';
import { DeviceLinkError } from '@cindy/device-link';
import { createLowPriorityReadGate } from '@/device-link/lowPriorityReadGate';
import {
  assertRemotePrReadAllowed,
  createRemotePrReadSupportCache,
  extractRemotePrChannelRefusal,
  runWithRemotePrReadSupport,
} from '@/device-link/remotePrReadSupport';
import { loadHomeSessionPr } from '@/session/homeSessionPrStore';

describe('remotePrReadSupport', () => {
  it.each([
    [
      'git-context:pr-refs:list',
      new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'git-context:pr-refs:list' not allowed remotely"),
      { code: 'CHANNEL_NOT_ALLOWED', message: "channel 'git-context:pr-refs:list' not allowed remotely" },
    ],
    [
      'git-context:pr-status',
      new Error("[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'git-context:pr-status' not allowed remotely"),
      { code: 'CHANNEL_NOT_ALLOWED', message: "channel 'git-context:pr-status' not allowed remotely" },
    ],
    [
      'git-context:mr-status',
      new DeviceLinkError('CHANNEL_NOT_ALLOWED', "[CHANNEL_NOT_ALLOWED] channel 'git-context:mr-status' not allowed remotely"),
      { code: 'CHANNEL_NOT_ALLOWED', message: "channel 'git-context:mr-status' not allowed remotely" },
    ],
    [
      'git-context:pr-refs:list',
      new DeviceLinkError(
        'CHANNEL_NOT_ALLOWED',
        "[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'git-context:pr-refs:list' not allowed remotely",
      ),
      { code: 'CHANNEL_NOT_ALLOWED', message: "channel 'git-context:pr-refs:list' not allowed remotely" },
    ],
    [
      'git-context:pr-status',
      Object.assign(
        new Error("[CHANNEL_NOT_ALLOWED] channel 'git-context:pr-status' not allowed remotely"),
        { code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' },
      ),
      { code: 'CHANNEL_NOT_ALLOWED', message: "channel 'git-context:pr-status' not allowed remotely" },
    ],
    [
      'git-context:github-read',
      new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'git-context:github-read' not allowed remotely"),
      { code: 'CHANNEL_NOT_ALLOWED', message: "channel 'git-context:github-read' not allowed remotely" },
    ],
  ])('recognizes definitive peer refusal for %s', (channel, error, expected) => {
    expect(extractRemotePrChannelRefusal(error, channel)).toEqual(expected);
  });

  it.each([
    ['unrelated error code with channel prefix', 'git-context:pr-refs:list', Object.assign(new Error("[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'git-context:pr-refs:list' not allowed remotely"), { code: 'IPC_ERROR' })],
    ['local github-read fallback', 'git-context:github-read', new Error('GITHUB_READ_UNSUPPORTED: update the target computer to use GitHub queries')],
    ['local github-read prefixed', 'git-context:github-read', new Error('[GITHUB_READ_UNSUPPORTED] GITHUB_READ_UNSUPPORTED')],
    ['policy disabled', 'git-context:pr-refs:list', new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'Transport disabled by current host policy')],
    ['policy encrypted', 'git-context:pr-refs:list', new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'Encrypted transport required')],
    ['policy owner', 'git-context:pr-refs:list', new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'An account-owned link is required')],
    ['shared scope', 'git-context:pr-refs:list', new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'git-context:pr-refs:list' not allowed")],
    ['mismatched channel', 'git-context:pr-refs:list', new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'git-context:pr-status' not allowed remotely")],
    ['missing handler race', 'git-context:pr-refs:list', new DeviceLinkError('NOT_FOUND', "no local IPC handler for channel 'git-context:pr-refs:list'")],
    ['timeout', 'git-context:pr-refs:list', new DeviceLinkError('INVOKE_TIMEOUT', 'timed out')],
    ['offline', 'git-context:pr-status', new DeviceLinkError('DEVICE_OFFLINE', 'offline')],
    ['non-pr channel', 'local-db:sessions:list', new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'local-db:sessions:list' not allowed remotely")],
  ])('ignores non-definitive or out-of-scope error: %s', (_label, channel, error) => {
    expect(extractRemotePrChannelRefusal(error, channel)).toBeNull();
  });

  it('caches definitive refusals per device and channel without locking transient errors or other devices', async () => {
    const cache = createRemotePrReadSupportCache();
    const send = vi.fn(async (deviceId: string, channel: string) => {
      if (deviceId === 'headless-host' && channel === 'git-context:pr-refs:list') {
        throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'git-context:pr-refs:list' not allowed remotely");
      }
      if (deviceId === 'flaky-host') {
        throw new DeviceLinkError('INVOKE_TIMEOUT', 'timed out');
      }
      return ['ok'];
    });

    await expect(
      runWithRemotePrReadSupport(cache, 'headless-host', 'git-context:pr-refs:list', () =>
        send('headless-host', 'git-context:pr-refs:list'),
      ),
    ).rejects.toThrow("channel 'git-context:pr-refs:list' not allowed remotely");

    await expect(
      runWithRemotePrReadSupport(cache, 'headless-host', 'git-context:pr-refs:list', () =>
        send('headless-host', 'git-context:pr-refs:list'),
      ),
    ).rejects.toMatchObject({ code: 'CHANNEL_NOT_ALLOWED' });

    expect(send).toHaveBeenCalledTimes(1);

    await expect(
      runWithRemotePrReadSupport(cache, 'headless-host', 'git-context:pr-status', () =>
        send('headless-host', 'git-context:pr-status'),
      ),
    ).resolves.toEqual(['ok']);
    await expect(
      runWithRemotePrReadSupport(cache, 'desktop-a', 'git-context:pr-refs:list', () =>
        send('desktop-a', 'git-context:pr-refs:list'),
      ),
    ).resolves.toEqual(['ok']);

    await expect(
      runWithRemotePrReadSupport(cache, 'flaky-host', 'git-context:pr-refs:list', () =>
        send('flaky-host', 'git-context:pr-refs:list'),
      ),
    ).rejects.toThrow('timed out');
    await expect(
      runWithRemotePrReadSupport(cache, 'flaky-host', 'git-context:pr-refs:list', () =>
        send('flaky-host', 'git-context:pr-refs:list'),
      ),
    ).rejects.toThrow('timed out');

    expect(send).toHaveBeenCalledTimes(5);
  });

  it('clears cached refusals on device offline, presence recovery, appVersion change, link-accept offer change, and clearAll', async () => {
    const cache = createRemotePrReadSupportCache();
    let allow = false;
    const send = vi.fn(async () => {
      if (!allow) {
        throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'git-context:pr-refs:list' not allowed remotely");
      }
      return ['recovered'];
    });

    cache.observePresence('host-1', { available: true, appVersion: '1.0.0' });
    cache.observeLinkAccept('host-1', { appVersion: '1.0.0', allowlistHash: 'hash-a', capabilities: ['a'] });
    await expect(runWithRemotePrReadSupport(cache, 'host-1', 'git-context:pr-refs:list', send)).rejects.toThrow();
    expect(cache.getRefusal('host-1', 'git-context:pr-refs:list')).not.toBeNull();

    cache.observeLinkAccept('host-1', { appVersion: '1.0.0', allowlistHash: 'hash-a', capabilities: ['a'] });
    expect(cache.getRefusal('host-1', 'git-context:pr-refs:list')).not.toBeNull();

    cache.observeLinkAccept('host-1', { appVersion: '1.0.0', allowlistHash: 'hash-b', capabilities: ['a'] });
    expect(cache.getRefusal('host-1', 'git-context:pr-refs:list')).toBeNull();

    await expect(runWithRemotePrReadSupport(cache, 'host-1', 'git-context:pr-refs:list', send)).rejects.toThrow();
    cache.observePresence('host-1', { available: true, appVersion: '1.1.0' });
    expect(cache.getRefusal('host-1', 'git-context:pr-refs:list')).toBeNull();

    await expect(runWithRemotePrReadSupport(cache, 'host-1', 'git-context:pr-refs:list', send)).rejects.toThrow();
    cache.observePresence('host-1', { available: false, appVersion: '1.1.0' });
    expect(cache.getRefusal('host-1', 'git-context:pr-refs:list')).toBeNull();

    await expect(runWithRemotePrReadSupport(cache, 'host-1', 'git-context:pr-refs:list', send)).rejects.toThrow();
    cache.observePresence('host-1', { available: true, recovered: true, appVersion: '1.1.0' });
    expect(cache.getRefusal('host-1', 'git-context:pr-refs:list')).toBeNull();

    allow = true;
    await expect(runWithRemotePrReadSupport(cache, 'host-1', 'git-context:pr-refs:list', send)).resolves.toEqual(['recovered']);

    allow = false;
    await expect(runWithRemotePrReadSupport(cache, 'host-2', 'git-context:pr-refs:list', send)).rejects.toThrow();
    cache.clearAll();
    expect(cache.getRefusal('host-2', 'git-context:pr-refs:list')).toBeNull();
  });

  it('drops stale in-flight refusals after peer invalidation while keeping other peers isolated', async () => {
    const cache = createRemotePrReadSupportCache();
    let rejectHostA!: (error: unknown) => void;
    let rejectHostB!: (error: unknown) => void;

    const pendingA = runWithRemotePrReadSupport(
      cache,
      'host-a',
      'git-context:pr-refs:list',
      () => new Promise<unknown>((_resolve, reject) => {
        rejectHostA = reject;
      }),
    );
    const pendingB = runWithRemotePrReadSupport(
      cache,
      'host-b',
      'git-context:pr-refs:list',
      () => new Promise<unknown>((_resolve, reject) => {
        rejectHostB = reject;
      }),
    );

    cache.forgetDevice('host-a');

    rejectHostA(new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'git-context:pr-refs:list' not allowed remotely"));
    rejectHostB(new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'git-context:pr-refs:list' not allowed remotely"));

    await expect(pendingA).rejects.toThrow();
    await expect(pendingB).rejects.toThrow();

    expect(cache.getRefusal('host-a', 'git-context:pr-refs:list')).toBeNull();
    expect(cache.getRefusal('host-b', 'git-context:pr-refs:list')).not.toBeNull();
  });

  it('stops repeated loadHomeSessionPr RPCs on unsupported hosts and recovers after relink', async () => {
    const cache = createRemotePrReadSupportCache();
    let hostSupportsPr = false;
    const rawInvoke = vi.fn(async (deviceId: string, channel: string) => {
      if (deviceId === 'headless' && channel === 'git-context:pr-refs:list' && !hostSupportsPr) {
        throw new DeviceLinkError(
          'CHANNEL_NOT_ALLOWED',
          "[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'git-context:pr-refs:list' not allowed remotely",
        );
      }
      if (channel === 'git-context:pr-refs:list') {
        return [{
          provider: 'gitlab',
          host: 'gitlab.example.com',
          owner: 'team',
          repo: 'app',
          prNumber: 42,
          lastSeenAt: 1000,
        }];
      }
      if (channel === 'git-context:mr-status') {
        throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'git-context:mr-status' not allowed remotely");
      }
      return [];
    });
    const invoke = <T,>(deviceId: string, channel: string, _args: unknown[]): Promise<T> =>
      runWithRemotePrReadSupport(cache, deviceId, channel, () => rawInvoke(deviceId, channel) as Promise<T>);

    await expect(loadHomeSessionPr(invoke, 'headless', 'session-1')).rejects.toThrow();
    await expect(loadHomeSessionPr(invoke, 'headless', 'session-2')).rejects.toThrow();
    await expect(loadHomeSessionPr(invoke, 'headless', 'session-3')).rejects.toThrow();
    expect(rawInvoke).toHaveBeenCalledTimes(1);

    hostSupportsPr = true;
    cache.forgetDevice('headless');

    const first = await loadHomeSessionPr(invoke, 'headless', 'session-1');
    expect(first?.ref.prNumber).toBe(42);
    expect(first?.status).toMatchObject({ ok: false, reason: 'unsupported' });

    const second = await loadHomeSessionPr(invoke, 'headless', 'session-2');
    expect(second?.ref.prNumber).toBe(42);
    expect(second?.status).toMatchObject({ ok: false, reason: 'unsupported' });

    expect(rawInvoke.mock.calls.filter(([, channel]) => channel === 'git-context:mr-status')).toHaveLength(1);
    expect(rawInvoke.mock.calls.filter(([, channel]) => channel === 'git-context:pr-refs:list')).toHaveLength(3);
  });

  it('allows github-read and clears pre-handshake refusals once first link-accept arrives on the same appVersion', async () => {
    const cache = createRemotePrReadSupportCache();
    cache.observePresence('desktop-1', { available: true, appVersion: '2.0.0' });

    let handshakeAccepted = false;
    const sendGithubRead = vi.fn(async () => {
      if (!handshakeAccepted) {
        throw new Error('GITHUB_READ_UNSUPPORTED: update the target computer to use GitHub queries');
      }
      return { ok: true, pr: 17445 };
    });

    await expect(
      runWithRemotePrReadSupport(cache, 'desktop-1', 'git-context:github-read', sendGithubRead),
    ).rejects.toThrow('GITHUB_READ_UNSUPPORTED');
    expect(cache.getRefusal('desktop-1', 'git-context:github-read')).toBeNull();

    const sendPrRefs = vi.fn(async () => {
      if (!handshakeAccepted) {
        throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'git-context:pr-refs:list' not allowed remotely");
      }
      return [{ prNumber: 17445 }];
    });

    await expect(
      runWithRemotePrReadSupport(cache, 'desktop-1', 'git-context:pr-refs:list', sendPrRefs),
    ).rejects.toThrow("channel 'git-context:pr-refs:list' not allowed remotely");
    expect(cache.getRefusal('desktop-1', 'git-context:pr-refs:list')).not.toBeNull();

    handshakeAccepted = true;
    cache.observeLinkAccept('desktop-1', {
      appVersion: '2.0.0',
      allowlistHash: 'hash-v2',
      capabilities: ['github-read'],
    });

    await expect(
      runWithRemotePrReadSupport(cache, 'desktop-1', 'git-context:github-read', sendGithubRead),
    ).resolves.toEqual({ ok: true, pr: 17445 });
    await expect(
      runWithRemotePrReadSupport(cache, 'desktop-1', 'git-context:pr-refs:list', sendPrRefs),
    ).resolves.toEqual([{ prNumber: 17445 }]);
    expect(sendGithubRead).toHaveBeenCalledTimes(2);
    expect(sendPrRefs).toHaveBeenCalledTimes(2);
  });

  it('short-circuits queued low-priority reads on dequeue after the first concurrent refusal lands', async () => {
    const cache = createRemotePrReadSupportCache();
    const gate = createLowPriorityReadGate(2);
    const pendingRejects: Array<(error: unknown) => void> = [];
    const send = vi.fn((sessionId: string) => new Promise<unknown>((_resolve, reject) => {
      void sessionId;
      pendingRejects.push(reject);
    }));

    const invoke = (sessionId: string) => {
      assertRemotePrReadAllowed(cache, 'headless-host', 'git-context:pr-refs:list');
      return gate.run(
        JSON.stringify(['headless-host', 'git-context:pr-refs:list', [sessionId]]),
        () => runWithRemotePrReadSupport(cache, 'headless-host', 'git-context:pr-refs:list', () => send(sessionId)),
      );
    };

    const requests = ['s1', 's2', 's3', 's4', 's5', 's6'].map((id) => invoke(id));
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(2);

    const refusal = new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'git-context:pr-refs:list' not allowed remotely");
    pendingRejects.shift()!(refusal);
    pendingRejects.shift()!(refusal);

    const results = await Promise.allSettled(requests);
    expect(results.every((entry) => entry.status === 'rejected')).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('prevents stale pre-forget refusal from poisoning cache even after 256 other peers evict its sequence record', async () => {
    const cache = createRemotePrReadSupportCache();
    let rejectStale!: (error: unknown) => void;
    const staleRead = runWithRemotePrReadSupport(
      cache,
      'upgraded-host',
      'git-context:pr-refs:list',
      () => new Promise((_resolve, reject) => {
        rejectStale = reject;
      }),
    );

    cache.observePresence('upgraded-host', { available: false });
    for (let i = 0; i < 256; i += 1) {
      cache.observePresence(`other-peer-${i}`, { available: false });
    }
    cache.observeLinkAccept('upgraded-host', {
      appVersion: '2.1.0',
      allowlistHash: 'hash-upgraded',
      capabilities: ['github-read'],
    });

    rejectStale(new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'git-context:pr-refs:list' not allowed remotely"));
    await expect(staleRead).rejects.toThrow("channel 'git-context:pr-refs:list' not allowed remotely");
    expect(cache.getRefusal('upgraded-host', 'git-context:pr-refs:list')).toBeNull();

    const freshSend = vi.fn(async () => [{ prNumber: 17445 }]);
    await expect(
      runWithRemotePrReadSupport(cache, 'upgraded-host', 'git-context:pr-refs:list', freshSend),
    ).resolves.toEqual([{ prNumber: 17445 }]);
    expect(freshSend).toHaveBeenCalledTimes(1);
  });

  it('invalidates in-flight epoch when 256 available peers evict peer metadata before upgraded link-accept', async () => {
    const cache = createRemotePrReadSupportCache();
    cache.observePresence('upgraded-host', { available: true, appVersion: '1.0.0' });
    cache.observeLinkAccept('upgraded-host', {
      appVersion: '1.0.0',
      allowlistHash: 'hash-old',
      capabilities: [],
    });

    let rejectStale!: (error: unknown) => void;
    const staleRead = runWithRemotePrReadSupport(
      cache,
      'upgraded-host',
      'git-context:pr-refs:list',
      () => new Promise((_resolve, reject) => {
        rejectStale = reject;
      }),
    );

    for (let i = 0; i < 256; i += 1) {
      cache.observePresence(`available-peer-${i}`, { available: true, appVersion: '2.0.0' });
    }
    cache.observeLinkAccept('upgraded-host', {
      appVersion: '2.0.0',
      allowlistHash: 'hash-new',
      capabilities: ['github-read'],
    });

    rejectStale(new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'git-context:pr-refs:list' not allowed remotely"));
    await expect(staleRead).rejects.toThrow("channel 'git-context:pr-refs:list' not allowed remotely");
    expect(cache.getRefusal('upgraded-host', 'git-context:pr-refs:list')).toBeNull();

    const freshSend = vi.fn(async () => [{ prNumber: 17445 }]);
    await expect(
      runWithRemotePrReadSupport(cache, 'upgraded-host', 'git-context:pr-refs:list', freshSend),
    ).resolves.toEqual([{ prNumber: 17445 }]);
    expect(freshSend).toHaveBeenCalledTimes(1);
  });

  it('invalidates pre-handshake in-flight refusal when first link-accept arrives for a previously absent peer', async () => {
    const cache = createRemotePrReadSupportCache();
    let rejectPreHandshake!: (error: unknown) => void;
    const preHandshakeRead = runWithRemotePrReadSupport(
      cache,
      'cold-host',
      'git-context:pr-refs:list',
      () => new Promise((_resolve, reject) => {
        rejectPreHandshake = reject;
      }),
    );

    cache.observeLinkAccept('cold-host', {
      appVersion: '2.0.0',
      allowlistHash: 'hash-v2',
      capabilities: ['github-read'],
    });

    rejectPreHandshake(new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'git-context:pr-refs:list' not allowed remotely"));
    await expect(preHandshakeRead).rejects.toThrow("channel 'git-context:pr-refs:list' not allowed remotely");
    expect(cache.getRefusal('cold-host', 'git-context:pr-refs:list')).toBeNull();

    const freshSend = vi.fn(async () => [{ prNumber: 17445 }]);
    await expect(
      runWithRemotePrReadSupport(cache, 'cold-host', 'git-context:pr-refs:list', freshSend),
    ).resolves.toEqual([{ prNumber: 17445 }]);
    expect(freshSend).toHaveBeenCalledTimes(1);
  });
});
