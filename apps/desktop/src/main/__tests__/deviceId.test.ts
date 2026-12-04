/**
 * ensureSystemBinPathForMachineId 单测 —— 启动崩溃的根因修复。
 *
 * machineIdSync 在 macOS 跑 bare `ioreg`;Finder 启动的 GUI 进程 PATH 极简(无 /usr/sbin)
 * 会让它抛、进而在模块顶层崩溃。这里保证取指纹前 PATH 补齐了系统 bin 目录。
 *
 * 每个用例在所有平台都断言:darwin/linux 断言补齐,其它平台(Windows)断言 no-op,
 * 避免非目标平台上整套用例空跑通过。
 */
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

// Host used the hardware id even with XDT_DEVICE_ID_OVERRIDE, colliding with a
// running desktop. Verify the common identity entry without probing hardware.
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

// 2026-11-23：两台 Windows 共用 MachineGuid，用户在冲突提示里给其中一台换了身份。
// 入口：resolveRuntimeDeviceIdentity（Desktop authManager 与 Node Host 共用）。
// 不变量：没换过身份的电脑（没有记录、记录损坏、记录属于别的硬件）一律照旧用硬件身份；
// 换过的只在原硬件上生效，显式隔离覆盖始终优先。最小失败输入：写入记录后再次启动。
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
    // 数据目录被复制到另一台电脑，或硬件身份变了：回到那台电脑自己的硬件身份。
    expect(resolveRuntimeDeviceId(() => 'hw-b', ' ', profileDir)).toBe('hw-b');
    expect(resolveRuntimeDeviceId(() => 'hw-a', ' isolated ', profileDir)).toBe('isolated');
    // 没传数据目录的调用方(旧入口)不受影响。
    expect(resolveRuntimeDeviceId(() => 'hw-a', ' ')).toBe('hw-a');
  });

  it('keeps the outgoing identity when repairing a cloned replacement a second time', () => {
    // An existing version-1 profile did not record identifiers from earlier repairs.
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

// 测试价值
// - 生产入口与可观察结果：resolveRuntimeDeviceIdentity（带 shouldProvisionReplacement）与 isFreshCloudDesktopProfile
//   （authManager 启动期直接调用），断言全新 Linux 云桌面在首次报到前原子创建 0600 device-identity.json 且跨重启稳定，
//   预置记录优先复用，已登录/已开始报到/错误态/非云主机/非 Linux/显式 override 一律不创建也不轮换。
// - Bug／规则依据：2026-12-01 正式服腾讯云桌面原地重装（ResetInstance）保留 KVM product_uuid，systemd 复写同一
//   /etc/machine-id，Desktop 用已进入 RetiredCloudDevice 的硬件设备号调 /enroll 永久 401 卡死在「正在加入 Cindy 设备列表」；
//   同时存量已绑定云桌面原地升级或登出重连必须保留原设备号。
// - 现有覆盖缺口：此前仅覆盖手动 writeReplacementDeviceId 与只读解析，无云桌面首次启动自动分配与 fail-closed 保护测试。
// - 最小失败输入：全新云桌面首次启动；或存在 signed-in / safe-storage / PKCE verifier / EACCES / 符号链接目标。
// - tier：unit（mkdtemp 隔离目录与显式注入 guest/homeDir，不碰真实 /etc/cindy-cloud 或个人目录）。
// - 实测耗时：与本文件其余用例合计约 0.3 秒。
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

    // Subsequent startup reads the persisted file directly without probing cloud state again.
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

  // PR #14804 评审：现有 unit 用例未覆盖写入中断；对真实临时文件写入部分内容后抛出 ENOSPC，
  // 从 resolveRuntimeDeviceIdentity 验证回退硬件身份且 profile 不遗留文件。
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

    // 1. Persisted auth session (.enc or .enc.bak)
    const safeDir = path.join(profileDir, 'safe-storage');
    mkdirSync(safeDir, { recursive: true });
    const sessionBak = path.join(safeDir, `${AUTH_SESSION_KEY}.enc.bak`);
    writeFileSync(sessionBak, 'ciphertext');
    expect(check()).toBe(false);
    rmSync(sessionBak);

    // 2. In-flight enrollment PKCE verifier (.enc)
    const verifierFile = path.join(safeDir, `cloud-guest-pkce-${sampleGuest.requestId}.enc`);
    writeFileSync(verifierFile, 'ciphertext');
    expect(check()).toBe(false);
    rmSync(verifierFile);

    // 3. Previously signed-in cloud guest (including one currently signed out awaiting reconnect)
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

    // Non-Linux
    expect(isFreshCloudDesktopProfile(profileDir, { platform: 'darwin', readCloudGuest: () => sampleGuest, homeDir })).toBe(false);
    // Non-cloud Linux (no enrollment.json)
    expect(isFreshCloudDesktopProfile(profileDir, { platform: 'linux', readCloudGuest: () => null, homeDir })).toBe(false);
    // Invalid/unreadable enrollment.json
    expect(isFreshCloudDesktopProfile(profileDir, {
      platform: 'linux',
      readCloudGuest: () => { throw new Error('Invalid cloud enrollment file'); },
      homeDir,
    })).toBe(false);
    // Non-ENOENT on safe-storage probe (e.g. EACCES)
    expect(isFreshCloudDesktopProfile(profileDir, {
      platform: 'linux',
      readCloudGuest: () => sampleGuest,
      homeDir,
      probePath: () => {
        const err = Object.assign(new Error('permission denied'), { code: 'EACCES' });
        throw err;
      },
    })).toBe(false);

    // Explicit override never invokes provisioning or writes to disk.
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

// Execute the production IPC registration adapter without booting Electron.
// A sandbox's auth identity can differ from the raw hardware id; renderer link
// comparisons must receive the same identity that auth uses to register it.
it('get-device-id exposes the auth device identity, including an isolated override', () => {
  const source = readFileSync(new URL('../bootstrap-electron.ts', import.meta.url), 'utf8');
  const start = source.indexOf('  // Device ID');
  const end = source.indexOf('  // CC 网络调试开关', start);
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
      expect(process.env.PATH).toBe('/usr/bin:/bin'); // Windows: 不动 PATH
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
      expect(dirs[0]).toBe('/opt/homebrew/bin'); // 原有优先项仍在最前
      expect(dirs).toContain('/usr/sbin');
    } else {
      expect(process.env.PATH).toBe('/opt/homebrew/bin:/usr/bin:/bin'); // Windows: 不动 PATH
    }
  });

  it('保留原 PATH 的空段(Unix 下代表 CWD),不改语义', () => {
    // 中间的空段(::)在 Unix 下表示当前目录;补齐时不能把它过滤掉。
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
      // 空/未设 PATH 只置系统目录,不刻意保留空段 / CWD(见 deviceId.ts)。
      expect(process.env.PATH).toBe('/usr/sbin:/sbin');
    } else {
      expect(process.env.PATH).toBeUndefined();
    }
  });
});
