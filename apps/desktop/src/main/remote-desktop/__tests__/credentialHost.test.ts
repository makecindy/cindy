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

const onMac = process.platform === 'darwin';
describe('credential helper Keychain wait', () => {
  let child: EventEmitter & {
    stdout: EventEmitter & { setEncoding: ReturnType<typeof vi.fn> };
    stderr: { resume: ReturnType<typeof vi.fn> };
    stdin: { write: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  let requests: { id: string; method: string }[];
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
});
