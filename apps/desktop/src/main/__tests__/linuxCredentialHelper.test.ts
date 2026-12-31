import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const electron = vi.hoisted(() => ({
  app: {
    isPackaged: true, getPath: vi.fn(), whenReady: vi.fn(), exit: vi.fn(), requestSingleInstanceLock: vi.fn(),
    commandLine: { hasSwitch: vi.fn(() => false), appendSwitch: vi.fn() },
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(), getSelectedStorageBackend: vi.fn(), encryptString: vi.fn(), decryptString: vi.fn(),
  },
}));
vi.mock('electron', () => electron);

import { isLinuxCredentialHelper, runLinuxCredentialHelper } from '../linuxCredentialHelper.js';

const sealed = Buffer.from('v11test-only-ciphertext').toString('base64');
const saved = 'test-only-sign-in';
const real = { stdin: process.stdin, platform: process.platform, argv: process.argv };
let profile: string;
let output: string;

function replace(name: 'stdin' | 'platform' | 'argv', value: unknown) {
  Object.defineProperty(process, name, { value, configurable: true, writable: true });
}

function send(request: unknown) {
  const stdin = new PassThrough();
  replace('stdin', stdin);
  stdin.end(typeof request === 'string' ? request : JSON.stringify(request));
  output = '';
}

async function ask(request: unknown) {
  send(request);
  await expect(runLinuxCredentialHelper()).rejects.toMatchObject({ name: 'StartupAborted', code: 0 });
  return JSON.parse(output) as unknown;
}

beforeEach(() => {
  vi.clearAllMocks();
  profile = mkdtempSync(path.join(tmpdir(), 'cindy-credential-'));
  electron.app.isPackaged = true;
  electron.app.getPath.mockReturnValue(profile);
  electron.app.whenReady.mockResolvedValue(undefined);
  electron.safeStorage.isEncryptionAvailable.mockReturnValue(true);
  electron.safeStorage.getSelectedStorageBackend.mockReturnValue('kwallet6');
  electron.safeStorage.encryptString.mockReturnValue(Buffer.from(sealed, 'base64'));
  electron.safeStorage.decryptString.mockReturnValue(saved);
  for (const name of ['XDG_SESSION_DESKTOP', 'DESKTOP_SESSION', 'DISPLAY', 'WAYLAND_DISPLAY']) vi.stubEnv(name, '');
  vi.stubEnv('XDG_CURRENT_DESKTOP', 'KDE');
  replace('platform', 'linux');
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk, encoding, done) => {
    output += String(chunk);
    const callback = typeof encoding === 'function' ? encoding : done;
    callback?.();
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const name of ['stdin', 'platform', 'argv'] as const) replace(name, real[name]);
  rmSync(profile, { recursive: true, force: true });
});

describe('Linux credential helper', () => {
  it('runs only for an installed Linux app that was asked for it', () => {
    replace('argv', ['/opt/Cindy/Cindy', '--cindy-credential-helper']);
    expect(isLinuxCredentialHelper()).toBe(true);
    replace('platform', 'darwin');
    expect(isLinuxCredentialHelper()).toBe(false);
    replace('platform', 'linux');
    electron.app.isPackaged = false;
    expect(isLinuxCredentialHelper()).toBe(false);
    electron.app.isPackaged = true;
    replace('argv', ['/opt/Cindy/Cindy', 'cindy://open']);
    expect(isLinuxCredentialHelper()).toBe(false);
  });

  it('opens and saves with the wallet Electron selected, then exits', async () => {
    expect(await ask({ operation: 'open' })).toEqual({ wallet: 'kwallet6' });
    expect(await ask({ operation: 'decrypt', value: sealed, wallet: 'kwallet6' })).toEqual({ wallet: 'kwallet6', value: saved });
    expect(await ask({ operation: 'encrypt', value: saved, wallet: 'kwallet6' })).toEqual({ wallet: 'kwallet6', value: sealed });
    expect(electron.safeStorage.encryptString).toHaveBeenCalledWith(saved);
    expect(electron.app.exit.mock.calls).toEqual([[0], [0], [0]]);
    expect(electron.app.requestSingleInstanceLock).not.toHaveBeenCalled();
    expect(electron.app.commandLine.appendSwitch).not.toHaveBeenCalled();
  });

  it.each(['basic_text', 'unknown'])('never reads or saves with %s', async backend => {
    electron.safeStorage.getSelectedStorageBackend.mockReturnValue(backend);
    for (const operation of ['open', 'encrypt', 'decrypt']) {
      expect(await ask({ operation, value: sealed, wallet: backend })).toEqual({ error: 'no-wallet' });
    }
    expect(electron.safeStorage.encryptString).not.toHaveBeenCalled();
    expect(electron.safeStorage.decryptString).not.toHaveBeenCalled();
  });

  it('refuses a locked wallet, another wallet and anything that is not sealed by a wallet', async () => {
    expect(await ask({ operation: 'encrypt', value: saved, wallet: 'gnome_libsecret' })).toEqual({ error: 'unavailable' });
    const plain = Buffer.from('v10' + saved).toString('base64');
    expect(await ask({ operation: 'decrypt', value: plain, wallet: 'kwallet6' })).toEqual({ error: 'undecryptable' });
    expect(electron.safeStorage.decryptString).not.toHaveBeenCalled();
    electron.safeStorage.encryptString.mockReturnValue(Buffer.from('v10' + saved));
    expect(await ask({ operation: 'encrypt', value: saved, wallet: 'kwallet6' })).toEqual({ error: 'unavailable' });
    electron.safeStorage.decryptString.mockImplementation(() => { throw new Error('wrong key'); });
    expect(await ask({ operation: 'decrypt', value: sealed, wallet: 'kwallet6' })).toEqual({ error: 'undecryptable' });
    electron.safeStorage.isEncryptionAvailable.mockReturnValue(false);
    expect(await ask({ operation: 'open' })).toEqual({ error: 'unavailable' });
    expect(await ask('not json')).toEqual({ error: 'unavailable' });
  });

  it('does not start Electron before the user has logged in to the desktop', async () => {
    vi.stubEnv('XDG_CURRENT_DESKTOP', '');
    expect(await ask({ operation: 'open' })).toEqual({ error: 'no-session' });
    expect(electron.app.whenReady).not.toHaveBeenCalled();
    vi.stubEnv('DISPLAY', ':0');
    electron.safeStorage.getSelectedStorageBackend.mockReturnValue('gnome_libsecret');
    expect(await ask({ operation: 'open' })).toEqual({ wallet: 'gnome_libsecret' });
    expect(electron.app.commandLine.appendSwitch).toHaveBeenCalledWith('password-store', 'gnome-libsecret');
  });

  it('refuses to run on a real profile', async () => {
    const nested = path.join(profile, 'cindy-credential-nested');
    const linked = profile + '-linked';
    mkdirSync(nested);
    symlinkSync(profile, linked, 'junction');
    onTestFinished(() => { rmSync(linked); });
    for (const directory of [path.join(tmpdir(), 'Cindy'), nested, linked, 'cindy-credential-relative']) {
      electron.app.getPath.mockReturnValue(directory);
      expect(await ask({ operation: 'open' })).toEqual({ error: 'unavailable' });
    }
    expect(electron.app.whenReady).not.toHaveBeenCalled();
    expect(electron.safeStorage.isEncryptionAvailable).not.toHaveBeenCalled();
  });

  it('gives up when the wallet never answers', async () => {
    vi.useFakeTimers();
    try {
      electron.app.whenReady.mockReturnValue(new Promise(() => {}));
      send({ operation: 'open' });
      void runLinuxCredentialHelper();
      await vi.advanceTimersByTimeAsync(24_999);
      expect(electron.app.exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(electron.app.exit).toHaveBeenCalledWith(1);
      expect(output).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });
});
