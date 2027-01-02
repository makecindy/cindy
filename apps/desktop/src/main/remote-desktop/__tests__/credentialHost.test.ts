import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
  app: { isPackaged: true, getPath: (): string => '/fake-profile', getAppPath: () => '/fake-app' },
}));
vi.mock('electron', () => ({ app: mocks.app }));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: mocks.spawn,
  execFile: mocks.execFile,
}));
import { applyAttachedClientElectronPaths, resetAttachedClientDataForTest } from '../../attachedClientDataCore';
import { remoteCredentialHost } from '../credentialHost';
import { createRemoteUnlockWindow } from '../remoteUnlockCore';

const onMac = process.platform === 'darwin';
describe('credential helper Keychain wait', () => {
  let child: EventEmitter & {
    stdout: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
    stderr: { resume: ReturnType<typeof vi.fn> };
    stdin: { write: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  let requests: { id: string; method: string; peer?: string; membership?: string }[];
  function reply(result: unknown) {
    child.stdout.emit('data', JSON.stringify({ id: requests.at(-1)!.id, result }) + '\n');
  }
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'process',
      Object.assign(Object.create(process), { resourcesPath: '/fake-resources' }),
    );
    requests = [];
    child = Object.assign(new EventEmitter(), {
      stdout: Object.assign(new EventEmitter(), { setEncoding: vi.fn() }),
      stderr: { resume: vi.fn() },
      stdin: { write: vi.fn((line: string) => requests.push(JSON.parse(line))) },
      kill: vi.fn(),
    });
    mocks.spawn.mockReturnValue(child);
  });
  afterEach(() => {
    remoteCredentialHost.dispose();
    mocks.app.isPackaged = true;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.runIf(onMac)('gives a verified Personal helper its approval time after a slow startup', async () => {
    mocks.app.isPackaged = false;
    vi.stubEnv('CINDY_REMOTE_CREDENTIALS_SIGNING_IDENTITY', 'A'.repeat(40));
    vi.spyOn(fs, 'readFile').mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60_000));
      return '{"capabilities":{"remoteCredentials":true}}';
    });
    vi.spyOn(fs, 'access').mockResolvedValueOnce();
    mocks.execFile.mockImplementation((_file, _args, _options, callback) => callback(null));
    const setup = remoteCredentialHost.configure('global', 'owner', 'device');
    await vi.advanceTimersByTimeAsync(100_000);
    expect(requests.map((r) => r.method)).toEqual(['configure']);
    const binary = '/fake-resources/tools/remote-desktop/cindy-macos-remote-credentials';
    expect(mocks.execFile).toHaveBeenCalledWith('/usr/bin/codesign',
      expect.arrayContaining(['--verify', expect.stringContaining('certificate leaf'), binary]),
      expect.any(Object), expect.any(Function));
    expect(mocks.spawn).toHaveBeenCalledWith(binary, expect.any(Array), expect.any(Object));
    reply('descriptor');
    await expect(setup).resolves.toBe('descriptor');
  });

  it('keeps the identity that other devices already trust when the window moves to its own folder', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const folder = path.join('/fake-profile', 'remote-desktop', 'credential-identity');
    const configured = async () => {
      const setup = remoteCredentialHost.configure('global', 'owner', 'device');
      await vi.advanceTimersByTimeAsync(0);
      reply('descriptor');
      await setup;
      return mocks.spawn.mock.lastCall?.[1];
    };
    expect(await configured()).toEqual([folder]);
    remoteCredentialHost.dispose();
    vi.spyOn(mocks.app, 'getPath').mockReturnValue('/fake-window');
    applyAttachedClientElectronPaths({ setPath: vi.fn() }, {
      profileDir: '/fake-profile', scope: 'fixture', root: '/fake-window',
      sessionDataDir: '/fake-window/session', crashDumpsDir: '/fake-window/Crashpad',
    });
    try {
      expect(await configured()).toEqual([folder]);
    } finally {
      resetAttachedClientDataForTest();
    }
  });

  it.runIf(onMac)('polls only for an authenticated peer and discards a late poll after close', async () => {
    const setup = remoteCredentialHost.configure('global', 'owner', 'device');
    await vi.advanceTimersByTimeAsync(0);
    reply('descriptor');
    await setup;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(requests.map((r) => r.method)).toEqual(['configure']);
    const exchange = remoteCredentialHost.request('peer', {
      op: 'credential', version: 1, kind: 'exchange', handle: 'a'.repeat(36), ciphertext: 'sealed',
    }, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    reply({ kind: 'reply', ciphertext: 'sealed-result' });
    await vi.advanceTimersByTimeAsync(0);
    expect(requests.at(-1)?.method).toBe('status');
    reply({ peer: 'authorized' });
    await expect(exchange).resolves.toEqual({ ciphertext: 'sealed-result' });
    expect(remoteCredentialHost.authenticationSession('peer')).toBe('authorized');
    await vi.advanceTimersByTimeAsync(1000);
    const poll = requests.at(-1)!;
    expect(poll.method).toBe('status');
    const close = remoteCredentialHost.close('peer');
    await vi.advanceTimersByTimeAsync(0);
    reply(true);
    await close;
    child.stdout.emit('data', JSON.stringify({ id: poll.id, result: { peer: 'authorized' } }) + '\n');
    const count = requests.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(remoteCredentialHost.authenticationSession('peer')).toBeNull();
    expect(requests).toHaveLength(count);
  });

  it.runIf(onMac)('allows setup approval past the old deadline but remains bounded', async () => {
    const setup = remoteCredentialHost.configure('global', 'owner', 'device', 'fake');
    const rejected = expect(setup).rejects.toThrow('CREDENTIAL_UNAVAILABLE');
    await vi.advanceTimersByTimeAsync(35_001);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it.runIf(onMac)('does not enqueue short background polls behind signing approval', async () => {
    const setup = remoteCredentialHost.configure('global', 'owner', 'device', 'fake');
    await vi.advanceTimersByTimeAsync(0);
    reply('descriptor');
    await setup;
    const opened = remoteCredentialHost.request(
      'peer',
      {
        op: 'credential',
        version: 1,
        kind: 'open',
        offer: 'fake-offer',
        descriptor: 'fake-descriptor',
      },
      vi.fn(),
    );
    await vi.advanceTimersByTimeAsync(40_000);
    expect(requests.map((r) => r.method)).toEqual(['configure', 'begin']);
    expect(child.kill).not.toHaveBeenCalled();
    reply({ handle: 'handle', offer: 'offer' });
    await expect(opened).resolves.toEqual({ handle: 'handle', offer: 'offer' });
  });

  describe('with a phone and a tablet unlocking at the same time', () => {
    const OWNER = { realm: 'global' as const, membership: 'owner', authDevice: 'device' };
    const open = { op: 'credential', version: 1, kind: 'open', offer: 'offer', descriptor: 'viewer' };
    const exchange = { op: 'credential', version: 1, kind: 'exchange', handle: 'a'.repeat(36), ciphertext: 'sealed' };
    const settle = () => vi.advanceTimersByTimeAsync(0);
    const sent = (method: string) => requests.filter((r) => r.method === method).map((r) => r.peer);
    const cancelled = (request: Promise<unknown>) => expect(request).rejects.toThrow('CREDENTIAL_CANCELLED');
    async function answer(method: string, result: unknown, peer?: string) {
      const { id } = requests.findLast((r) => r.method === method && r.peer === peer)!;
      child.stdout.emit('data', JSON.stringify({ id, result }) + '\n');
      await settle();
    }
    async function ready() {
      const setup = remoteCredentialHost.configure(OWNER.realm, OWNER.membership, OWNER.authDevice);
      await settle();
      await answer('configure', 'descriptor');
      await setup;
    }
    async function close(peer: string) {
      const closed = remoteCredentialHost.close(peer);
      await settle();
      await answer('close', true, peer);
      await closed;
    }
    async function phonePollUnderWay() {
      await ready();
      const unlocked = remoteCredentialHost.request('phone', exchange, vi.fn());
      await settle();
      await answer('receive', { kind: 'reply', ciphertext: 'sealed-result' }, 'phone');
      await answer('status', { phone: 'phone-session' });
      await unlocked;
      await vi.advanceTimersByTimeAsync(1000);
      expect(sent('status')).toHaveLength(2);
    }
    function slowStart() {
      const receipt = Promise.withResolvers<string>();
      mocks.app.isPackaged = false;
      vi.stubEnv('CINDY_REMOTE_CREDENTIALS_SIGNING_IDENTITY', 'A'.repeat(40));
      vi.spyOn(fs, 'readFile').mockImplementation(() => receipt.promise);
      vi.spyOn(fs, 'access').mockResolvedValue();
      mocks.execFile.mockImplementation((_file, _args, _options, callback) => callback(null));
      return async () => { receipt.resolve('{"capabilities":{"remoteCredentials":true}}'); await settle(); };
    }
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      remoteCredentialHost.currentIdentity = () => OWNER;
      mocks.spawn.mockClear();
    });
    afterEach(() => { remoteCredentialHost.currentIdentity = undefined; });

    it('keeps the shared start going for the tablet when the phone gives up', async () => {
      const finishStart = slowStart();
      const window = createRemoteUnlockWindow(remoteCredentialHost, async () => 'locked');
      const prepare = (peer: string, signal: AbortSignal) => window.answer(
        { action: 'request', peer, identity: OWNER, message: { op: 'credential', version: 1, kind: 'prepare' } }, signal);
      const phone = new AbortController();
      const phoneGone = cancelled(prepare('phone', phone.signal));
      const tablet = prepare('tablet', new AbortController().signal);
      await settle();
      phone.abort();
      await finishStart();
      expect(mocks.spawn).toHaveBeenCalledOnce();
      expect(sent('configure')).toHaveLength(1);
      await phoneGone;
      await answer('configure', 'descriptor');
      await expect(tablet).resolves.toEqual({ version: 1, ready: true, descriptor: 'descriptor' });
    });

    it('sends the tablet\'s waiting request and drops the phone\'s when the phone disconnects', async () => {
      await phonePollUnderWay();
      const phone = cancelled(remoteCredentialHost.request('phone', open, vi.fn()));
      const tablet = remoteCredentialHost.request('tablet', open, vi.fn());
      await close('phone');
      await answer('status', { phone: 'phone-session' });
      expect(sent('begin')).toEqual(['tablet']);
      await phone;
      await answer('begin', { handle: 'handle', offer: 'offer' }, 'tablet');
      await expect(tablet).resolves.toEqual({ handle: 'handle', offer: 'offer' });
    });

    it('drops only the phone\'s request when both are about to be sent', async () => {
      await ready();
      const phone = cancelled(remoteCredentialHost.request('phone', exchange, vi.fn()));
      const tablet = remoteCredentialHost.request('tablet', exchange, vi.fn());
      await close('phone');
      expect(sent('receive')).toEqual(['tablet']);
      await phone;
      await answer('receive', { kind: 'closed' }, 'tablet');
      await answer('status', {});
      await expect(tablet).resolves.toEqual({ closed: true });
    });

    it.each(['another check', 'its own check'])('runs the tablet\'s command when the phone disconnects during %s', async (during) => {
      await phonePollUnderWay();
      const execute = vi.fn(async () => 'done');
      const tablet = remoteCredentialHost.request('tablet', exchange, execute);
      await settle();
      await answer('receive', { kind: 'command', authenticationSession: 'tablet-session', id: 'command', body: '{}' }, 'tablet');
      if (during === 'another check') await close('phone');
      await answer('status', { phone: 'phone-session', tablet: 'earlier-session' });
      if (during === 'its own check') await close('phone');
      await answer('status', { phone: 'phone-session', tablet: 'tablet-session' });
      await answer('response', 'sealed-result', 'tablet');
      await expect(tablet).resolves.toEqual({ ciphertext: 'sealed-result' });
      expect(execute).toHaveBeenCalledOnce();
      expect(remoteCredentialHost.authenticationSession('tablet')).toBe('tablet-session');
    });

    it('cancels the phone\'s own command when it disconnects before the check', async () => {
      await phonePollUnderWay();
      const execute = vi.fn();
      const phone = cancelled(remoteCredentialHost.request('phone', exchange, execute));
      await settle();
      await answer('receive', { kind: 'command', authenticationSession: 'phone-session', id: 'command', body: '{}' }, 'phone');
      await close('phone');
      await answer('status', { phone: 'phone-session' });
      expect(sent('status')).toHaveLength(2);
      await phone;
      expect(execute).not.toHaveBeenCalled();
    });

    it('never brings the phone back from a check that began before it disconnected, and keeps its next session', async () => {
      await phonePollUnderWay();
      await close('phone');
      const again = remoteCredentialHost.request('phone', open, vi.fn());
      await settle();
      expect(sent('begin')).toEqual([]);
      await answer('status', { phone: 'phone-session', tablet: 'tablet-session' });
      expect(remoteCredentialHost.authenticationSession('phone')).toBeNull();
      expect(remoteCredentialHost.authenticationSession('tablet')).toBe('tablet-session');
      await answer('begin', { handle: 'handle', offer: 'offer' }, 'phone');
      await again;
      const unlocked = remoteCredentialHost.request('phone', exchange, vi.fn());
      await settle();
      await answer('receive', { kind: 'reply', ciphertext: 'sealed-result' }, 'phone');
      await answer('status', { phone: 'next-session', tablet: 'tablet-session' });
      await unlocked;
      expect(remoteCredentialHost.authenticationSession('phone')).toBe('next-session');
    });

    it('tells the helper about every device that disconnects at the same moment', async () => {
      await ready();
      const closed = Promise.all(['phone', 'tablet', 'phone'].map((peer) => remoteCredentialHost.close(peer)));
      await settle();
      expect(sent('close')).toEqual(['phone', 'tablet', 'phone']);
      for (const { id } of requests.filter((r) => r.method === 'close'))
        child.stdout.emit('data', JSON.stringify({ id, result: true }) + '\n');
      await closed;
    });

    it.each([
      ['every device is disconnected', () => { void remoteCredentialHost.closeAll().catch(() => {}); }],
      ['the account changes', () => { void remoteCredentialHost.configure('global', 'next-owner', 'device').catch(() => {}); }],
      ['the user signs out', () => remoteCredentialHost.dispose()],
    ])('cancels both devices when %s', async (_when, end) => {
      await phonePollUnderWay();
      const poll = requests.at(-1)!;
      const both = ['phone', 'tablet'].map((peer) =>
        expect(remoteCredentialHost.request(peer, open, vi.fn())).rejects.toThrow(/^CREDENTIAL_(CANCELLED|UNAVAILABLE)$/));
      await settle();
      end();
      child.stdout.emit('data', JSON.stringify({ id: poll.id, result: { phone: 'phone-session', tablet: 'tablet-session' } }) + '\n');
      await settle();
      expect(sent('begin')).toEqual([]);
      await Promise.all(both);
      for (const peer of ['phone', 'tablet']) expect(remoteCredentialHost.authenticationSession(peer)).toBeNull();
    });

    it.each([
      ['every device is disconnected', [], () => { void remoteCredentialHost.closeAll(); }],
      ['the account changes', ['next-owner'], () => { void remoteCredentialHost.configure('global', 'next-owner', 'device').catch(() => {}); }],
      ['the user signs out', [], () => remoteCredentialHost.dispose()],
    ])('sends neither device\'s request when %s during the start', async (_when, configured, end) => {
      const finishStart = slowStart();
      const both = ['phone', 'tablet'].map((peer) =>
        cancelled(remoteCredentialHost.configure(OWNER.realm, OWNER.membership, OWNER.authDevice, '', peer)));
      await settle();
      end();
      await finishStart();
      expect(mocks.spawn).toHaveBeenCalledTimes(configured.length);
      expect(requests.map((r) => r.membership)).toEqual(configured);
      await Promise.all(both);
    });
  });
});
