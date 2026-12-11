import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs, {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';

import { AUTH_SESSION_KEY } from '../authCredentialKeys.js';
import {
  DEVICE_IDENTITY_FILE,
  ensureSystemBinPathForMachineId,
  isFreshCloudDesktopProfile,
  resolveRuntimeDeviceId,
  resolveRuntimeDeviceIdentity,
  writeReplacementDeviceId,
} from '../deviceId.js';

const PATCHES_PATH = process.platform === 'darwin' || process.platform === 'linux';

it('preserves the isolated identity and only probes hardware for a normal instance', () => {
  const originalPath = process.env.PATH;
  try {
    expect(resolveRuntimeDeviceId(() => { throw new Error('must not probe'); }, ' isolated-host ')).toBe('isolated-host');
    expect(resolveRuntimeDeviceId(() => 'physical-device', ' ')).toBe('physical-device');
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

describe('replacement device identity', () => {
  const originalPath = process.env.PATH;
  let profileDir: string;
  beforeEach(() => { profileDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-device-identity-')); });
  afterEach(() => {
    rmSync(profileDir, { recursive: true, force: true });
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });

  it('applies only on the hardware it replaced and never overrides an isolated instance', () => {
    expect(resolveRuntimeDeviceIdentity(() => 'hw-a', ' ', profileDir)).toEqual({ deviceId: 'hw-a', source: 'hardware', hardwareId: 'hw-a' });

    const replacement = writeReplacementDeviceId(profileDir, 'hw-a');
    expect(replacement).toMatch(/^[0-9a-f]{64}$/);
    expect(resolveRuntimeDeviceIdentity(() => 'hw-a', ' ', profileDir))
      .toEqual({ deviceId: replacement, source: 'replacement', hardwareId: 'hw-a', retiredDeviceIds: ['hw-a'] });
    expect(resolveRuntimeDeviceId(() => 'hw-b', ' ', profileDir)).toBe('hw-b');
    expect(resolveRuntimeDeviceId(() => 'hw-a', ' isolated ', profileDir)).toBe('isolated');
    expect(resolveRuntimeDeviceId(() => 'hw-a', ' ')).toBe('hw-a');
  });

  it('keeps the outgoing identity when repairing a cloned replacement a second time', () => {
    const first = 'a'.repeat(64);
    writeFileSync(path.join(profileDir, DEVICE_IDENTITY_FILE), JSON.stringify({ version: 1, deviceId: first, replaces: 'hw-a' }));
    const second = writeReplacementDeviceId(profileDir, 'hw-a', first);
    expect(resolveRuntimeDeviceIdentity(() => 'hw-a', '', profileDir)).toMatchObject({
      deviceId: second, retiredDeviceIds: ['hw-a', first],
    });
  });

  it.each([
    ['not JSON', '{'],
    ['unknown version', JSON.stringify({ version: 2, deviceId: 'a'.repeat(64), replaces: 'hw-a' })],
    ['malformed id', JSON.stringify({ version: 1, deviceId: 'short', replaces: 'hw-a' })],
    ['same as hardware', JSON.stringify({ version: 1, deviceId: 'b'.repeat(64), replaces: 'b'.repeat(64) })],
  ])('falls back to the hardware identity when the record is %s', (_label, contents) => {
    writeFileSync(path.join(profileDir, DEVICE_IDENTITY_FILE), contents);
    const hardware = contents.includes('b'.repeat(64)) ? 'b'.repeat(64) : 'hw-a';
    expect(resolveRuntimeDeviceIdentity(() => hardware, ' ', profileDir)).toMatchObject({ deviceId: hardware, source: 'hardware' });
  });
});

describe('fresh Linux cloud desktop auto-provisioned device identity', () => {
  const originalPath = process.env.PATH;
  const sampleGuest = {
    protocol: 'tencent-init-key-v1' as const,
    requestId: '5116d9af-dd53-498c-bd84-4bfa4c4a96bd',
    receipt: 'r'.repeat(43),
    membershipId: 'member-1',
    organizationId: 'org-1',
  };
  let profileDir: string;
  let homeDir: string;

  beforeEach(() => {
    profileDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-cloud-profile-'));
    homeDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-cloud-home-'));
  });

  afterEach(() => {
    rmSync(profileDir, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });

  it('provisions a 0600 replacement identity once on a fresh Linux cloud desktop and keeps it across restarts', () => {
    const hardwareId = 'e'.repeat(64);
    const shouldProvision = vi.fn(() =>
      isFreshCloudDesktopProfile(profileDir, {
        platform: 'linux',
        readCloudGuest: () => sampleGuest,
        homeDir,
      }),
    );

    const first = resolveRuntimeDeviceIdentity(() => hardwareId, ' ', profileDir, {
      shouldProvisionReplacement: shouldProvision,
    });
    expect(shouldProvision).toHaveBeenCalledTimes(1);
    expect(first.source).toBe('replacement');
    expect(first.hardwareId).toBe(hardwareId);
    expect(first.deviceId).toMatch(/^[0-9a-f]{64}$/);
    expect(first.deviceId).not.toBe(hardwareId);
    expect(first.retiredDeviceIds).toEqual([hardwareId]);

    const filePath = path.join(profileDir, DEVICE_IDENTITY_FILE);
    expect(existsSync(filePath)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
    }

    const second = resolveRuntimeDeviceIdentity(() => hardwareId, ' ', profileDir, {
      shouldProvisionReplacement: shouldProvision,
    });
    expect(shouldProvision).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
  });

  it('reuses a pre-seeded device-identity.json unchanged (e.g. written by server reinstall bootstrap)', () => {
    const hardwareId = 'f'.repeat(64);
    const preseededId = '1'.repeat(64);
    writeFileSync(
      path.join(profileDir, DEVICE_IDENTITY_FILE),
      JSON.stringify({ version: 1, deviceId: preseededId, replaces: hardwareId }),
    );
    const shouldProvision = vi.fn(() => true);
    const resolved = resolveRuntimeDeviceIdentity(() => hardwareId, ' ', profileDir, {
      shouldProvisionReplacement: shouldProvision,
    });
    expect(shouldProvision).not.toHaveBeenCalled();
    expect(resolved).toEqual({
      deviceId: preseededId,
      source: 'replacement',
      hardwareId,
      retiredDeviceIds: [hardwareId],
    });
  });

  it('removes the partially written identity file when provisioning runs out of space', () => {
    const hardwareId = 'd'.repeat(64);
    const originalWrite = fs.writeFileSync;
    const write = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce((file) => {
      originalWrite(file, '{');
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });

    try {
      expect(resolveRuntimeDeviceIdentity(() => hardwareId, '', profileDir, {
        shouldProvisionReplacement: () => true,
      })).toEqual({ deviceId: hardwareId, source: 'hardware', hardwareId });
      expect(readdirSync(profileDir)).toEqual([]);
    } finally {
      write.mockRestore();
    }
  });

  it('preserves hardware identity for existing or mid-enrollment cloud desktops', () => {
    const hardwareId = 'c'.repeat(64);
    const check = () =>
      isFreshCloudDesktopProfile(profileDir, {
        platform: 'linux',
        readCloudGuest: () => sampleGuest,
        homeDir,
      });

    const safeDir = path.join(profileDir, 'safe-storage');
    mkdirSync(safeDir, { recursive: true });
    const sessionBak = path.join(safeDir, `${AUTH_SESSION_KEY}.enc.bak`);
    writeFileSync(sessionBak, 'ciphertext');
    expect(check()).toBe(false);
    rmSync(sessionBak);

    const verifierFile = path.join(safeDir, `cloud-guest-pkce-${sampleGuest.requestId}.enc`);
    writeFileSync(verifierFile, 'ciphertext');
    expect(check()).toBe(false);
    rmSync(verifierFile);

    const stateDir = path.join(homeDir, '.local', 'state', 'cindy-cloud', sampleGuest.requestId);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(stateDir, 'signed-in'), sampleGuest.membershipId);
    expect(check()).toBe(false);

    const resolved = resolveRuntimeDeviceIdentity(() => hardwareId, ' ', profileDir, {
      shouldProvisionReplacement: check,
    });
    expect(resolved).toEqual({ deviceId: hardwareId, source: 'hardware', hardwareId });
    expect(existsSync(path.join(profileDir, DEVICE_IDENTITY_FILE))).toBe(false);
  });

  it('fails closed on non-cloud hosts, non-Linux platforms, explicit overrides, and non-ENOENT I/O errors', () => {
    const hardwareId = 'd'.repeat(64);

    expect(isFreshCloudDesktopProfile(profileDir, { platform: 'darwin', readCloudGuest: () => sampleGuest, homeDir })).toBe(false);
    expect(isFreshCloudDesktopProfile(profileDir, { platform: 'linux', readCloudGuest: () => null, homeDir })).toBe(false);
    expect(isFreshCloudDesktopProfile(profileDir, {
      platform: 'linux',
      readCloudGuest: () => { throw new Error('Invalid cloud enrollment file'); },
      homeDir,
    })).toBe(false);
    expect(isFreshCloudDesktopProfile(profileDir, {
      platform: 'linux',
      readCloudGuest: () => sampleGuest,
      homeDir,
      probePath: () => {
        const err = Object.assign(new Error('permission denied'), { code: 'EACCES' });
        throw err;
      },
    })).toBe(false);

    const shouldProvision = vi.fn(() => true);
    expect(resolveRuntimeDeviceIdentity(() => hardwareId, ' isolated-dev ', profileDir, {
      shouldProvisionReplacement: shouldProvision,
    })).toEqual({ deviceId: 'isolated-dev', source: 'override', hardwareId: null });
    expect(shouldProvision).not.toHaveBeenCalled();
    expect(existsSync(path.join(profileDir, DEVICE_IDENTITY_FILE))).toBe(false);
  });

  it('never follows or overwrites an existing symlink at device-identity.json', ({ skip }) => {
    const hardwareId = '9'.repeat(64);
    const decoy = path.join(homeDir, 'decoy');
    writeFileSync(decoy, 'keep-untouched');
    const target = path.join(profileDir, DEVICE_IDENTITY_FILE);
    try {
      symlinkSync(decoy, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'ENOTSUP') throw error;
      skip(true, 'File symlinks are unavailable on this host');
      return;
    }

    const resolved = resolveRuntimeDeviceIdentity(() => hardwareId, ' ', profileDir, {
      shouldProvisionReplacement: () => true,
    });
    expect(resolved).toEqual({ deviceId: hardwareId, source: 'hardware', hardwareId });
    expect(lstatSync(target).isSymbolicLink()).toBe(true);
    expect(readFileSync(decoy, 'utf8')).toBe('keep-untouched');
  });
});

it('get-device-id exposes the auth device identity, including an isolated override', () => {
  const source = readFileSync(new URL('../bootstrap-electron.ts', import.meta.url), 'utf8');
  const start = source.indexOf("  ipcMain.handle('get-device-id',");
  const end = source.indexOf('  const ccDebugNetLog =', start);
  if (start < 0 || end <= start) throw new Error('device id IPC registration not found');
  let handler!: () => string;
  new Function('ipcMain', 'authManager', 'machineIdSync', source.slice(start, end))(
    { handle: (_name: string, callback: () => string) => { handler = callback; } },
    { getDeviceId: () => 'isolated-device-override' },
    () => 'raw-hardware-id',
  );
  expect(handler()).toBe('isolated-device-override');
});

describe('ensureSystemBinPathForMachineId', () => {
  const originalPath = process.env.PATH;

  beforeEach(() => {
    process.env.PATH = '/usr/bin:/bin';
  });

  afterEach(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });

  it('darwin/linux 补齐 /usr/sbin:/sbin;其它平台为 no-op', () => {
    ensureSystemBinPathForMachineId();
    const dirs = (process.env.PATH ?? '').split(path.delimiter);
    if (PATCHES_PATH) {
      expect(dirs).toContain('/usr/sbin');
      expect(dirs).toContain('/sbin');
    } else {
      expect(process.env.PATH).toBe('/usr/bin:/bin');
    }
  });

  it('幂等:两次调用结果一致', () => {
    ensureSystemBinPathForMachineId();
    const afterFirst = process.env.PATH;
    ensureSystemBinPathForMachineId();
    expect(process.env.PATH).toBe(afterFirst);
  });

  it('追加而非前置:不覆盖已有的用户 PATH 项', () => {
    process.env.PATH = '/opt/homebrew/bin:/usr/bin:/bin';
    ensureSystemBinPathForMachineId();
    if (PATCHES_PATH) {
      const dirs = (process.env.PATH ?? '').split(path.delimiter);
      expect(dirs[0]).toBe('/opt/homebrew/bin');
      expect(dirs).toContain('/usr/sbin');
    } else {
      expect(process.env.PATH).toBe('/opt/homebrew/bin:/usr/bin:/bin');
    }
  });

  it('保留原 PATH 的空段(Unix 下代表 CWD),不改语义', () => {
    process.env.PATH = '/usr/bin::/bin';
    ensureSystemBinPathForMachineId();
    if (PATCHES_PATH) {
      expect(process.env.PATH).toBe('/usr/bin::/bin:/usr/sbin:/sbin');
    } else {
      expect(process.env.PATH).toBe('/usr/bin::/bin');
    }
  });

  it('PATH 未设置(undefined)时:darwin/linux 只置系统目录,其它平台维持 undefined', () => {
    delete process.env.PATH;
    ensureSystemBinPathForMachineId();
    if (PATCHES_PATH) {
      expect(process.env.PATH).toBe('/usr/sbin:/sbin');
    } else {
      expect(process.env.PATH).toBeUndefined();
    }
  });
});
