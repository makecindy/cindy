import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  currentPlatformKey,
  downloadUrlFor,
  ensureAndroidPlatformTools,
  expectedHashesFor,
  isSupportedPlatformKey,
  ossZipUrlFor,
  readPinnedVersion,
  resolveOssBaseUrl,
  resolvePlatformToolsKey,
  verifyInstalled,
} from '../../apps/desktop/scripts/ensure-android-platform-tools.mjs';
import { sha256File } from '../../tools/shared/verify-sha256.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const REAL_BIN_ROOT = path.join(REPO_ROOT, 'apps', 'android-platform-tools-bin');

function tmpBinRoot(platformKey, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'android-pt-test-'));
  const dir = path.join(root, platformKey);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, contents] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), contents);
  }
  return root;
}

test('resolvePlatformToolsKey: Windows 平台统一对齐 win32-x64 官方资产', () => {
  assert.equal(resolvePlatformToolsKey('win32-x64'), 'win32-x64');
  assert.equal(resolvePlatformToolsKey('win32-arm64'), 'win32-x64');
  assert.equal(resolvePlatformToolsKey('darwin-arm64'), null);
  assert.equal(resolvePlatformToolsKey('linux-x64'), null);
  assert.equal(resolvePlatformToolsKey('win32-ia32'), null);
  assert.equal(resolvePlatformToolsKey(''), null);
  assert.equal(resolvePlatformToolsKey(null), null);
});

test('isSupportedPlatformKey: win32-x64 与 win32-arm64 均支持预置', () => {
  assert.equal(isSupportedPlatformKey('win32-x64'), true);
  assert.equal(isSupportedPlatformKey('win32-arm64'), true);
  assert.equal(isSupportedPlatformKey('darwin-arm64'), false);
  assert.equal(isSupportedPlatformKey('linux-x64'), false);
  assert.equal(isSupportedPlatformKey('nonsense'), false);
});

test('currentPlatformKey: win32-x64 与 win32-arm64 宿主均返回 win32-x64，其他宿主返回 null', () => {
  assert.equal(currentPlatformKey('win32', 'x64'), 'win32-x64');
  assert.equal(currentPlatformKey('win32', 'arm64'), 'win32-x64');
  assert.equal(currentPlatformKey('win32', 'ia32'), null);
  assert.equal(currentPlatformKey('darwin', 'arm64'), null);
  assert.equal(currentPlatformKey('linux', 'x64'), null);

  const key = currentPlatformKey();
  if (process.platform === 'win32' && (process.arch === 'x64' || process.arch === 'arm64')) {
    assert.equal(key, 'win32-x64');
  } else {
    assert.equal(key, null);
  }
});

test('expectedHashesFor: win32-x64 与 win32-arm64 复用同一份合法 sha256 pin', () => {
  const hashes = expectedHashesFor('win32-x64');
  assert.deepEqual(Object.keys(hashes).sort(), ['AdbWinApi.dll', 'AdbWinUsbApi.dll', 'adb.exe']);
  for (const [name, hash] of Object.entries(hashes)) {
    assert.match(hash, /^[0-9a-f]{64}$/, `${name} 的 pin 不是 64 位小写 hex sha256`);
  }
  assert.deepEqual(expectedHashesFor('win32-arm64'), hashes);
  assert.equal(expectedHashesFor('darwin-arm64'), null);
});

test('readPinnedVersion: 从 source.properties 的 Pkg.Revision 读版本，win32-arm64 复用 win32-x64', () => {
  const root = tmpBinRoot('win32-x64', {
    'source.properties': 'Pkg.UserSrc=false\nPkg.Revision=32.0.0',
  });
  assert.equal(readPinnedVersion('win32-x64', root), '32.0.0');
  assert.equal(readPinnedVersion('win32-arm64', root), '32.0.0');
});

test('readPinnedVersion: 文件缺失或没有 Pkg.Revision 时报错，不猜 latest', () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'android-pt-empty-'));
  assert.throws(() => readPinnedVersion('win32-x64', empty), /source\.properties/);

  const noRevision = tmpBinRoot('win32-x64', { 'source.properties': 'Pkg.UserSrc=false\n' });
  assert.throws(() => readPinnedVersion('win32-x64', noRevision), /Pkg\.Revision/);
});

test('readPinnedVersion: 仓库内真实 source.properties 可解析（与许可清单同源）', () => {
  const version = readPinnedVersion('win32-x64', REAL_BIN_ROOT);
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(readPinnedVersion('win32-arm64', REAL_BIN_ROOT), version);
});

test('downloadUrlFor: 用版本化 URL 而不是 -latest-（否则 sha256 pin 无意义）', () => {
  assert.equal(
    downloadUrlFor('win32-x64', '32.0.0'),
    'https://dl.google.com/android/repository/platform-tools_r32.0.0-windows.zip',
  );
  assert.equal(
    downloadUrlFor('win32-arm64', '32.0.0'),
    'https://dl.google.com/android/repository/platform-tools_r32.0.0-windows.zip',
  );
  assert.throws(() => downloadUrlFor('darwin-arm64', '32.0.0'), /unsupported platform key/);
});

test('ossZipUrlFor: 上传约定为「原始 zip 原名放在 <base>/android-platform-tools/<version>/」', () => {
  assert.equal(
    ossZipUrlFor('win32-x64', '32.0.0', 'https://hotfix.cindy.com.cn/cindy'),
    'https://hotfix.cindy.com.cn/cindy/android-platform-tools/32.0.0/platform-tools_r32.0.0-windows.zip',
  );
  assert.equal(
    ossZipUrlFor('win32-arm64', '32.0.0', 'https://hotfix.cindy.com.cn/cindy'),
    'https://hotfix.cindy.com.cn/cindy/android-platform-tools/32.0.0/platform-tools_r32.0.0-windows.zip',
  );
  assert.equal(
    ossZipUrlFor('win32-x64', '32.0.0', 'https://hotfix.cindy.app/cindy'),
    'https://hotfix.cindy.app/cindy/android-platform-tools/32.0.0/platform-tools_r32.0.0-windows.zip',
  );
  assert.throws(() => ossZipUrlFor('darwin-arm64', '32.0.0', 'https://x.test'), /unsupported platform key/);
  assert.throws(() => ossZipUrlFor('win32-x64', '32.0.0', ''), /OSS base url unavailable/);
});

test('resolveOssBaseUrl: 优先 XDT_CDN_BASE_URL，否则回落端点清单的 cdnBaseUrl', (t) => {
  const original = process.env.XDT_CDN_BASE_URL;
  t.after(() => {
    if (original === undefined) delete process.env.XDT_CDN_BASE_URL;
    else process.env.XDT_CDN_BASE_URL = original;
  });

  process.env.XDT_CDN_BASE_URL = 'https://override.test/base/';
  assert.equal(resolveOssBaseUrl(), 'https://override.test/base');

  delete process.env.XDT_CDN_BASE_URL;
  const fromManifest = resolveOssBaseUrl();
  assert.match(fromManifest, /^https:\/\//);
  assert.doesNotMatch(fromManifest, /\/$/);
});

test('verifyInstalled: 缺少 source.properties 时不算就位', () => {
  const root = tmpBinRoot('win32-x64', { 'adb.exe': 'not the real adb' });
  const r = verifyInstalled('win32-x64', root);
  assert.equal(r.ok, false);
  assert.match(r.reason, /source\.properties/);
});

test('verifyInstalled: source.properties 版本与 PINNED 不匹配时不算就位', () => {
  const root = tmpBinRoot('win32-x64', {
    'source.properties': 'Pkg.Revision=99.0.0',
    'adb.exe': 'fake',
  });
  const r = verifyInstalled('win32-x64', root);
  assert.equal(r.ok, false);
  assert.match(r.reason, /version mismatch/);
});

test('verifyInstalled: 文件缺失时不算就位', () => {
  const root = tmpBinRoot('win32-x64', {
    'source.properties': 'Pkg.Revision=32.0.0',
  });
  const r = verifyInstalled('win32-x64', root);
  assert.equal(r.ok, false);
  assert.match(r.reason, /missing/);
});

test('verifyInstalled: 文件内容被篡改时报 sha256 不匹配', () => {
  const root = tmpBinRoot('win32-x64', {
    'source.properties': 'Pkg.Revision=32.0.0',
    'adb.exe': 'not the real adb',
    'AdbWinApi.dll': 'fake dll',
    'AdbWinUsbApi.dll': 'fake dll',
  });
  const r = verifyInstalled('win32-x64', root);
  assert.equal(r.ok, false);
  assert.match(r.reason, /sha256 mismatch/);
});

test('verifyInstalled: 内容被换掉时报 sha256 不匹配', () => {
  const hashes = expectedHashesFor('win32-x64');
  const files = Object.fromEntries(Object.keys(hashes).map((name) => [name, `fake ${name}`]));
  files['source.properties'] = 'Pkg.Revision=32.0.0';
  const root = tmpBinRoot('win32-x64', files);
  const r = verifyInstalled('win32-x64', root);
  assert.equal(r.ok, false);
  assert.match(r.reason, /sha256 mismatch/);
});

test('verifyInstalled: 未支持的平台不被认为已就位', () => {
  const root = tmpBinRoot('darwin-arm64', { adb: 'x' });
  assert.equal(verifyInstalled('darwin-arm64', root).ok, false);
});

test('verifyInstalled 与 ensureAndroidPlatformTools: win32-arm64 校验并复用 win32-x64 目录', async (t) => {
  const mismatchRoot = tmpBinRoot('win32-x64', {
    'source.properties': 'Pkg.Revision=99.0.0',
  });
  t.after(() => fs.rmSync(mismatchRoot, { recursive: true, force: true }));
  assert.match(verifyInstalled('win32-arm64', mismatchRoot).reason, /version mismatch/);
  await assert.rejects(
    ensureAndroidPlatformTools({ platformKey: 'win32-arm64', binRoot: mismatchRoot }),
    /版本不一致/,
  );

  const missingFilesRoot = tmpBinRoot('win32-x64', {
    'source.properties': 'Pkg.Revision=32.0.0',
  });
  t.after(() => fs.rmSync(missingFilesRoot, { recursive: true, force: true }));
  assert.match(verifyInstalled('win32-arm64', missingFilesRoot).reason, /missing/);
  const originalZipEnv = process.env.CINDY_ANDROID_PLATFORM_TOOLS_ZIP;
  t.after(() => {
    if (originalZipEnv === undefined) delete process.env.CINDY_ANDROID_PLATFORM_TOOLS_ZIP;
    else process.env.CINDY_ANDROID_PLATFORM_TOOLS_ZIP = originalZipEnv;
  });
  process.env.CINDY_ANDROID_PLATFORM_TOOLS_ZIP = path.join(missingFilesRoot, 'missing.zip');
  await assert.rejects(
    ensureAndroidPlatformTools({ platformKey: 'win32-arm64', binRoot: missingFilesRoot }),
    /CINDY_ANDROID_PLATFORM_TOOLS_ZIP 指向的文件不存在/,
  );
});

test('pin 的哈希与本机已就位文件一致（文件不在则跳过）', async (t) => {
  const hashes = expectedHashesFor('win32-x64');
  const present = Object.keys(hashes).filter((name) =>
    fs.existsSync(path.join(REAL_BIN_ROOT, 'win32-x64', name)),
  );
  if (present.length === 0) {
    t.skip('platform-tools 二进制未就位，跳过一致性比对');
    return;
  }
  for (const name of present) {
    assert.equal(
      sha256File(path.join(REAL_BIN_ROOT, 'win32-x64', name)),
      hashes[name],
      `${name} 的实际哈希与 pin 不一致 —— 要么本地文件被换过，要么 pin 该更新了`,
    );
  }
  if (present.length === Object.keys(hashes).length) {
    assert.deepEqual(verifyInstalled('win32-arm64', REAL_BIN_ROOT), { ok: true });
    assert.deepEqual(
      await ensureAndroidPlatformTools({ platformKey: 'win32-arm64', binRoot: REAL_BIN_ROOT }),
      { status: 'skipped', version: '32.0.0', resolvedPlatformKey: 'win32-x64' },
    );
  }
});
