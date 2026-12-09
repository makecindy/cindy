import { describe, expect, it, vi } from 'vitest';
import { DeviceLinkError } from '@cindy/device-link';
import {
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
      { kind: 'device-link', code: 'CHANNEL_NOT_ALLOWED', message: "channel 'git-context:pr-refs:list' not allowed remotely" },
    ],
    [
      'git-context:pr-status',
      new Error("[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'git-context:pr-status' not allowed remotely"),
      { kind: 'device-link', code: 'CHANNEL_NOT_ALLOWED', message: "channel 'git-context:pr-status' not allowed remotely" },
    ],
    [
      'git-context:mr-status',
      new DeviceLinkError('CHANNEL_NOT_ALLOWED', "[CHANNEL_NOT_ALLOWED] channel 'git-context:mr-status' not allowed remotely"),
      { kind: 'device-link', code: 'CHANNEL_NOT_ALLOWED', message: "channel 'git-context:mr-status' not allowed remotely" },
    ],
    [
      'git-context:github-read',
      new Error('[GITHUB_READ_UNSUPPORTED] GITHUB_READ_UNSUPPORTED'),
      { kind: 'ipc', code: 'GITHUB_READ_UNSUPPORTED', message: 'GITHUB_READ_UNSUPPORTED' },
    ],
    [
      'git-context:github-read',
      new Error('GITHUB_READ_UNSUPPORTED: host has no GitHub reader'),
      { kind: 'ipc', code: 'GITHUB_READ_UNSUPPORTED', message: 'GITHUB_READ_UNSUPPORTED: host has no GitHub reader' },
    ],
  ])('recognizes definitive peer refusal for %s', (channel, error, expected) => {
    expect(extractRemotePrChannelRefusal(error, channel)).toEqual(expected);
  });

  it.each([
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
        throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'git-context:pr-refs:list' not allowed remotely");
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
});
