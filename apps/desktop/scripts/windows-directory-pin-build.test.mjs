import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const {
  CACHE_DIR_ENV,
  DEFAULT_MAX_CACHE_ENTRIES,
  NO_CACHE_ENV,
  PE_MACHINE_BY_ARCH,
  assertWindowsPeAddon,
  buildWindowsDirectoryPin,
  computeWindowsDirectoryPinCacheKey,
} = require('../native/windows-directory-pin/build.cjs');

let root;
let fixtureCounter = 0;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-win-dirpin-test-'));
});

afterAll(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function createSyntheticPeBuffer(machine, tag = 'addon') {
  const peOffset = 0x80;
  const payload = Buffer.from(tag, 'utf8');
  const buffer = Buffer.alloc(peOffset + 24 + payload.length);
  buffer[0] = 0x4d;
  buffer[1] = 0x5a;
  buffer.writeUInt32LE(peOffset, 0x3c);
  buffer.writeUInt32LE(0x00004550, peOffset);
  buffer.writeUInt16LE(machine, peOffset + 4);
  buffer.writeUInt16LE(0x2022, peOffset + 22);
  payload.copy(buffer, peOffset + 24);
  return buffer;
}

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function createFixture({
  bindingGyp = '{"targets":[{"target_name":"directory_pin","sources":["pin.cc"]}]}',
  pinCc = 'int pin_v1() { return 1; }\n',
} = {}) {
  const base = path.join(root, `case-${++fixtureCounter}`);
  const sourceDir = path.join(base, 'src');
  const cacheDir = path.join(base, 'cache');
  const outDir = path.join(base, 'out');
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'binding.gyp'), bindingGyp);
  fs.writeFileSync(path.join(sourceDir, 'pin.cc'), pinCc);
  return { base, sourceDir, cacheDir, outDir };
}

function createMockBuilder(produceBytes) {
  const calls = [];
  const runBuild = (buildDir, targetArch) => {
    calls.push({ buildDir, targetArch });
    const releaseDir = path.join(buildDir, 'build', 'Release');
    fs.mkdirSync(releaseDir, { recursive: true });
    const bytes = produceBytes(targetArch, calls.length, buildDir);
    fs.writeFileSync(path.join(releaseDir, 'directory_pin.node'), bytes);
  };
  return { calls, runBuild };
}

describe('windows-directory-pin build cache', () => {
  it('validates PE headers and architecture machines strictly', () => {
    const arm64Pe = createSyntheticPeBuffer(PE_MACHINE_BY_ARCH.arm64, 'arm64');
    const x64Pe = createSyntheticPeBuffer(PE_MACHINE_BY_ARCH.x64, 'x64');
    const ia32Pe = createSyntheticPeBuffer(PE_MACHINE_BY_ARCH.ia32, 'ia32');

    expect(assertWindowsPeAddon(arm64Pe, 'arm64')).toEqual({ arch: 'arm64', machine: 0xaa64 });
    expect(assertWindowsPeAddon(x64Pe, 'x64')).toEqual({ arch: 'x64', machine: 0x8664 });
    expect(assertWindowsPeAddon(ia32Pe, 'ia32')).toEqual({ arch: 'ia32', machine: 0x014c });

    const peFile = path.join(root, 'valid-arm64.node');
    fs.writeFileSync(peFile, arm64Pe);
    expect(assertWindowsPeAddon(peFile, 'arm64')).toEqual({ arch: 'arm64', machine: 0xaa64 });

    expect(() => assertWindowsPeAddon(arm64Pe, 'x64')).toThrow(/machine mismatch/i);
    expect(() => assertWindowsPeAddon(x64Pe, 'arm64')).toThrow(/machine mismatch/i);
    expect(() => assertWindowsPeAddon(Buffer.from('not-a-pe'), 'arm64')).toThrow(/MZ/);
    expect(() => assertWindowsPeAddon(arm64Pe.subarray(0, 0x84), 'arm64')).toThrow(/truncated/i);

    const badSig = Buffer.from(arm64Pe);
    badSig.writeUInt32LE(0xdeadbeef, 0x80);
    expect(() => assertWindowsPeAddon(badSig, 'arm64')).toThrow(/PE signature/i);
    expect(() => assertWindowsPeAddon(arm64Pe, 'mips64')).toThrow(/Unsupported/);
  });

  it('misses on cold build, writes cache atomically, and hits on subsequent builds without invoking node-gyp', () => {
    const f = createFixture();
    const expected = createSyntheticPeBuffer(PE_MACHINE_BY_ARCH.arm64, 'arm64-v1');
    const builder = createMockBuilder(() => expected);
    const dest1 = path.join(f.outDir, 'first', 'directory_pin.node');
    const dest2 = path.join(f.outDir, 'second', 'directory_pin.node');

    const first = buildWindowsDirectoryPin(dest1, 'arm64', {
      platform: 'win32',
      sourceDir: f.sourceDir,
      cacheDir: f.cacheDir,
      versions: { napi: '10', modules: '147' },
      nodeGypVersion: '12.4.0',
      runBuild: builder.runBuild,
    });

    expect(first.cacheHit).toBe(false);
    expect(first.arch).toBe('arm64');
    expect(first.cachePath).toBe(path.join(f.cacheDir, first.cacheKey, 'directory_pin.node'));
    expect(builder.calls).toHaveLength(1);
    expect(fs.readFileSync(dest1).equals(expected)).toBe(true);
    expect(fs.readFileSync(`${first.cachePath}.sha256`, 'utf8').trim()).toBe(sha256Hex(expected));
    const entryFiles = fs.readdirSync(path.dirname(first.cachePath)).sort();
    expect(entryFiles).toEqual(['directory_pin.node', 'directory_pin.node.sha256']);

    const second = buildWindowsDirectoryPin(dest2, 'arm64', {
      platform: 'win32',
      sourceDir: f.sourceDir,
      cacheDir: f.cacheDir,
      versions: { napi: '10', modules: '147' },
      nodeGypVersion: '12.4.0',
      runBuild: builder.runBuild,
    });

    expect(second.cacheHit).toBe(true);
    expect(second.cacheKey).toBe(first.cacheKey);
    expect(builder.calls).toHaveLength(1);
    expect(fs.readFileSync(dest2).equals(expected)).toBe(true);
  });

  it('isolates caches across architectures so x64 entries never satisfy arm64 builds', () => {
    const f = createFixture();
    const x64Pe = createSyntheticPeBuffer(PE_MACHINE_BY_ARCH.x64, 'x64-bin');
    const arm64Pe = createSyntheticPeBuffer(PE_MACHINE_BY_ARCH.arm64, 'arm64-bin');
    const builder = createMockBuilder((targetArch) => (targetArch === 'x64' ? x64Pe : arm64Pe));
    const common = {
      platform: 'win32',
      sourceDir: f.sourceDir,
      cacheDir: f.cacheDir,
      versions: { napi: '10', modules: '147' },
      nodeGypVersion: '12.4.0',
      runBuild: builder.runBuild,
    };

    const firstX64 = buildWindowsDirectoryPin(path.join(f.outDir, 'x64-1.node'), 'x64', common);
    const firstArm64 = buildWindowsDirectoryPin(path.join(f.outDir, 'arm64-1.node'), 'arm64', common);
    expect(firstX64.cacheKey).not.toBe(firstArm64.cacheKey);
    expect(firstX64.cacheHit).toBe(false);
    expect(firstArm64.cacheHit).toBe(false);
    expect(builder.calls).toHaveLength(2);

    const secondX64 = buildWindowsDirectoryPin(path.join(f.outDir, 'x64-2.node'), 'x64', common);
    const secondArm64 = buildWindowsDirectoryPin(path.join(f.outDir, 'arm64-2.node'), 'arm64', common);
    expect(secondX64.cacheHit).toBe(true);
    expect(secondArm64.cacheHit).toBe(true);
    expect(builder.calls).toHaveLength(2);
    expect(assertWindowsPeAddon(path.join(f.outDir, 'x64-2.node'), 'x64').machine).toBe(0x8664);
    expect(assertWindowsPeAddon(path.join(f.outDir, 'arm64-2.node'), 'arm64').machine).toBe(0xaa64);
  });

  it('invalidates the cache key automatically when sources or toolchain versions change', () => {
    const f = createFixture();
    const baseOpts = {
      arch: 'arm64',
      platform: 'win32',
      sourceDir: f.sourceDir,
      versions: { napi: '10', modules: '147' },
      nodeGypVersion: '12.4.0',
    };
    const key1 = computeWindowsDirectoryPinCacheKey(baseOpts);
    expect(computeWindowsDirectoryPinCacheKey(baseOpts)).toBe(key1);
    expect(
      computeWindowsDirectoryPinCacheKey({ ...baseOpts, versions: { napi: '9', modules: '147' } }),
    ).not.toBe(key1);
    expect(
      computeWindowsDirectoryPinCacheKey({ ...baseOpts, versions: { napi: '10', modules: '131' } }),
    ).not.toBe(key1);
    expect(
      computeWindowsDirectoryPinCacheKey({ ...baseOpts, nodeGypVersion: '11.0.0' }),
    ).not.toBe(key1);

    const builder = createMockBuilder((_, count) =>
      createSyntheticPeBuffer(PE_MACHINE_BY_ARCH.arm64, `build-${count}`),
    );
    const runOpts = {
      platform: 'win32',
      sourceDir: f.sourceDir,
      cacheDir: f.cacheDir,
      versions: baseOpts.versions,
      nodeGypVersion: baseOpts.nodeGypVersion,
      runBuild: builder.runBuild,
    };

    const r1 = buildWindowsDirectoryPin(path.join(f.outDir, 'v1.node'), 'arm64', runOpts);
    expect(r1.cacheHit).toBe(false);

    fs.writeFileSync(path.join(f.sourceDir, 'pin.cc'), 'int pin_v2() { return 2; }\n');
    const r2 = buildWindowsDirectoryPin(path.join(f.outDir, 'v2.node'), 'arm64', runOpts);
    expect(r2.cacheHit).toBe(false);
    expect(r2.cacheKey).not.toBe(r1.cacheKey);

    fs.writeFileSync(
      path.join(f.sourceDir, 'binding.gyp'),
      '{"targets":[{"target_name":"directory_pin","sources":["pin.cc"],"defines":["NAPI_VERSION=9"]}]}',
    );
    const r3 = buildWindowsDirectoryPin(path.join(f.outDir, 'v3.node'), 'arm64', runOpts);
    expect(r3.cacheHit).toBe(false);
    expect(r3.cacheKey).not.toBe(r2.cacheKey);
    expect(builder.calls).toHaveLength(3);
  });

  it.each([
    'truncated-binary',
    'tampered-binary',
    'missing-sha256',
    'invalid-sha256',
    'wrong-pe-arch',
  ])('evicts bad cache (%s) and silently falls back to a clean rebuild', (corruption) => {
    const f = createFixture();
    const builder = createMockBuilder((_, count) =>
      createSyntheticPeBuffer(PE_MACHINE_BY_ARCH.arm64, `clean-${count}`),
    );
    const opts = {
      platform: 'win32',
      sourceDir: f.sourceDir,
      cacheDir: f.cacheDir,
      versions: { napi: '10', modules: '147' },
      nodeGypVersion: '12.4.0',
      runBuild: builder.runBuild,
    };

    const seed = buildWindowsDirectoryPin(path.join(f.outDir, 'seed.node'), 'arm64', opts);
    const binaryPath = seed.cachePath;
    const shaPath = `${binaryPath}.sha256`;

    if (corruption === 'truncated-binary') {
      fs.writeFileSync(binaryPath, fs.readFileSync(binaryPath).subarray(0, 32));
    } else if (corruption === 'tampered-binary') {
      fs.writeFileSync(binaryPath, createSyntheticPeBuffer(PE_MACHINE_BY_ARCH.arm64, 'tampered'));
    } else if (corruption === 'missing-sha256') {
      fs.unlinkSync(shaPath);
    } else if (corruption === 'invalid-sha256') {
      fs.writeFileSync(shaPath, 'not-a-valid-digest\n');
    } else if (corruption === 'wrong-pe-arch') {
      const x64Pe = createSyntheticPeBuffer(PE_MACHINE_BY_ARCH.x64, 'poisoned-x64');
      fs.writeFileSync(binaryPath, x64Pe);
      fs.writeFileSync(shaPath, `${sha256Hex(x64Pe)}\n`);
    }

    const recoveredDest = path.join(f.outDir, 'recovered.node');
    const recovered = buildWindowsDirectoryPin(recoveredDest, 'arm64', opts);
    expect(recovered.cacheHit).toBe(false);
    expect(builder.calls).toHaveLength(2);
    expect(assertWindowsPeAddon(recoveredDest, 'arm64').machine).toBe(0xaa64);

    const afterRecovery = buildWindowsDirectoryPin(path.join(f.outDir, 'after.node'), 'arm64', opts);
    expect(afterRecovery.cacheHit).toBe(true);
    expect(builder.calls).toHaveLength(2);
  });

  it('bypasses cache reads and writes when CINDY_WINDOWS_DIRECTORY_PIN_NO_CACHE=1', () => {
    const f = createFixture();
    const builder = createMockBuilder((_, count) =>
      createSyntheticPeBuffer(PE_MACHINE_BY_ARCH.arm64, `nocache-${count}`),
    );
    const envCacheDir = path.join(f.base, 'env-cache');
    const common = {
      platform: 'win32',
      sourceDir: f.sourceDir,
      versions: { napi: '10', modules: '147' },
      nodeGypVersion: '12.4.0',
      runBuild: builder.runBuild,
    };

    const disabledFirst = buildWindowsDirectoryPin(path.join(f.outDir, 'd1.node'), 'arm64', {
      ...common,
      env: { [NO_CACHE_ENV]: '1', [CACHE_DIR_ENV]: envCacheDir },
    });
    expect(disabledFirst.cacheHit).toBe(false);
    expect(disabledFirst.cachePath).toBeNull();
    expect(fs.existsSync(envCacheDir)).toBe(false);

    const enabledSeed = buildWindowsDirectoryPin(path.join(f.outDir, 'e1.node'), 'arm64', {
      ...common,
      env: { [CACHE_DIR_ENV]: envCacheDir },
    });
    expect(enabledSeed.cacheHit).toBe(false);
    expect(enabledSeed.cachePath).toBe(
      path.join(envCacheDir, enabledSeed.cacheKey, 'directory_pin.node'),
    );

    const disabledAfterSeed = buildWindowsDirectoryPin(path.join(f.outDir, 'd2.node'), 'arm64', {
      ...common,
      env: { [NO_CACHE_ENV]: '1', [CACHE_DIR_ENV]: envCacheDir },
    });
    expect(disabledAfterSeed.cacheHit).toBe(false);
    expect(disabledAfterSeed.cachePath).toBeNull();
    expect(builder.calls).toHaveLength(3);

    const enabledHit = buildWindowsDirectoryPin(path.join(f.outDir, 'e2.node'), 'arm64', {
      ...common,
      env: { [CACHE_DIR_ENV]: envCacheDir },
    });
    expect(enabledHit.cacheHit).toBe(true);
    expect(builder.calls).toHaveLength(3);
  });

  it('falls back to the temporary cache directory when the default cache directory is unwritable', () => {
    const f = createFixture();
    const blockedPrimary = path.join(f.base, 'primary-blocker');
    fs.writeFileSync(blockedPrimary, 'not-a-directory');
    const fallbackCacheDir = path.join(f.base, 'fallback-cache');
    const warnings = [];
    const expected = createSyntheticPeBuffer(PE_MACHINE_BY_ARCH.arm64, 'fallback-ok');
    const builder = createMockBuilder(() => expected);
    const opts = {
      platform: 'win32',
      sourceDir: f.sourceDir,
      env: {},
      defaultCacheDir: path.join(blockedPrimary, 'nested'),
      fallbackCacheDir,
      versions: { napi: '10', modules: '147' },
      nodeGypVersion: '12.4.0',
      logger: { warn: (msg) => warnings.push(msg) },
      runBuild: builder.runBuild,
    };

    const first = buildWindowsDirectoryPin(path.join(f.outDir, 'fb1.node'), 'arm64', opts);
    expect(first.cacheHit).toBe(false);
    expect(first.cachePath).toBe(path.join(fallbackCacheDir, first.cacheKey, 'directory_pin.node'));
    expect(warnings).toHaveLength(0);

    const second = buildWindowsDirectoryPin(path.join(f.outDir, 'fb2.node'), 'arm64', opts);
    expect(second.cacheHit).toBe(true);
    expect(second.cachePath).toBe(first.cachePath);
    expect(builder.calls).toHaveLength(1);
    expect(fs.readFileSync(path.join(f.outDir, 'fb2.node')).equals(expected)).toBe(true);
  });

  it('warns and continues without blocking the build when no cache directory is writable', () => {
    const f = createFixture();
    const blocked = path.join(f.base, 'readonly-blocker');
    fs.writeFileSync(blocked, 'not-a-directory');
    const warnings = [];
    const expected = createSyntheticPeBuffer(PE_MACHINE_BY_ARCH.arm64, 'still-built');
    const builder = createMockBuilder(() => expected);
    const dest = path.join(f.outDir, 'degraded.node');

    const result = buildWindowsDirectoryPin(dest, 'arm64', {
      platform: 'win32',
      sourceDir: f.sourceDir,
      cacheDir: path.join(blocked, 'cache'),
      versions: { napi: '10', modules: '147' },
      nodeGypVersion: '12.4.0',
      logger: { warn: (msg) => warnings.push(msg) },
      runBuild: builder.runBuild,
    });

    expect(result.cacheHit).toBe(false);
    expect(result.cachePath).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/cache write skipped/i);
    expect(fs.readFileSync(dest).equals(expected)).toBe(true);
  });

  it('rejects a freshly built addon with the wrong PE machine before writing destination or cache', () => {
    const f = createFixture();
    const builder = createMockBuilder(() => createSyntheticPeBuffer(PE_MACHINE_BY_ARCH.x64, 'wrong'));
    const dest = path.join(f.outDir, 'bad-build.node');

    expect(() =>
      buildWindowsDirectoryPin(dest, 'arm64', {
        platform: 'win32',
        sourceDir: f.sourceDir,
        cacheDir: f.cacheDir,
        versions: { napi: '10', modules: '147' },
        nodeGypVersion: '12.4.0',
        runBuild: builder.runBuild,
      }),
    ).toThrow(/machine mismatch/i);
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.existsSync(f.cacheDir)).toBe(false);
  });

  it('is a no-op on non-Windows platforms', () => {
    const f = createFixture();
    const builder = createMockBuilder(() => createSyntheticPeBuffer(PE_MACHINE_BY_ARCH.arm64));
    const dest = path.join(f.outDir, 'noop.node');

    const result = buildWindowsDirectoryPin(dest, 'arm64', {
      platform: 'darwin',
      sourceDir: f.sourceDir,
      cacheDir: f.cacheDir,
      runBuild: builder.runBuild,
    });

    expect(result).toBeUndefined();
    expect(builder.calls).toHaveLength(0);
    expect(fs.existsSync(dest)).toBe(false);
  });

  it('prunes oldest cache entries beyond maxCacheEntries while preserving recent hits and unrelated paths', () => {
    const f = createFixture();
    const builder = createMockBuilder((_, count) =>
      createSyntheticPeBuffer(PE_MACHINE_BY_ARCH.arm64, `bounded-${count}`),
    );
    const setEntryMtime = (cacheDir, cacheKey, epochMs) => {
      const stamp = new Date(epochMs);
      const entryDir = path.join(cacheDir, cacheKey);
      fs.utimesSync(path.join(entryDir, 'directory_pin.node'), stamp, stamp);
      fs.utimesSync(path.join(entryDir, 'directory_pin.node.sha256'), stamp, stamp);
      fs.utimesSync(entryDir, stamp, stamp);
    };
    const buildRevision = (rev, tag) => {
      fs.writeFileSync(path.join(f.sourceDir, 'pin.cc'), `int pin_rev_${rev}() { return ${rev}; }\n`);
      return buildWindowsDirectoryPin(path.join(f.outDir, `${tag}.node`), 'arm64', {
        platform: 'win32',
        sourceDir: f.sourceDir,
        cacheDir: f.cacheDir,
        maxCacheEntries: 2,
        versions: { napi: '10', modules: '147' },
        nodeGypVersion: '12.4.0',
        runBuild: builder.runBuild,
      });
    };

    const r1 = buildRevision(1, 'r1');
    setEntryMtime(f.cacheDir, r1.cacheKey, 1_700_000_000_000);
    const unrelatedDir = path.join(f.cacheDir, 'keep-unrelated-dir');
    const unrelatedFile = path.join(f.cacheDir, 'keep-unrelated-file.txt');
    fs.mkdirSync(unrelatedDir, { recursive: true });
    fs.writeFileSync(unrelatedFile, 'preserve');

    const r2 = buildRevision(2, 'r2');
    setEntryMtime(f.cacheDir, r2.cacheKey, 1_700_000_060_000);

    fs.writeFileSync(path.join(f.sourceDir, 'pin.cc'), 'int pin_rev_1() { return 1; }\n');
    const r1Hit = buildWindowsDirectoryPin(path.join(f.outDir, 'r1-hit.node'), 'arm64', {
      platform: 'win32',
      sourceDir: f.sourceDir,
      cacheDir: f.cacheDir,
      maxCacheEntries: 2,
      versions: { napi: '10', modules: '147' },
      nodeGypVersion: '12.4.0',
      runBuild: builder.runBuild,
    });
    expect(r1Hit.cacheHit).toBe(true);
    expect(builder.calls).toHaveLength(2);

    const r3 = buildRevision(3, 'r3');
    expect(r3.cacheHit).toBe(false);
    expect(builder.calls).toHaveLength(3);

    const hashDirs = fs
      .readdirSync(f.cacheDir)
      .filter((name) => /^[a-f0-9]{64}$/i.test(name))
      .sort();
    expect(hashDirs).toEqual([r1.cacheKey, r3.cacheKey].sort());
    expect(fs.existsSync(path.join(f.cacheDir, r2.cacheKey))).toBe(false);
    expect(fs.existsSync(unrelatedDir)).toBe(true);
    expect(fs.existsSync(unrelatedFile)).toBe(true);
  });

  it('bounds fallback temporary cache directories and enforces the default entry limit', () => {
    const f = createFixture();
    const blockedPrimary = path.join(f.base, 'primary-blocked');
    fs.writeFileSync(blockedPrimary, 'not-a-directory');
    const fallbackCacheDir = path.join(f.base, 'fallback-bounded');
    const builder = createMockBuilder((_, count) =>
      createSyntheticPeBuffer(PE_MACHINE_BY_ARCH.arm64, `fb-bounded-${count}`),
    );

    const keys = [];
    for (let index = 0; index < DEFAULT_MAX_CACHE_ENTRIES + 2; index += 1) {
      fs.writeFileSync(
        path.join(f.sourceDir, 'pin.cc'),
        `int pin_fb_${index}() { return ${index}; }\n`,
      );
      const built = buildWindowsDirectoryPin(path.join(f.outDir, `fb-${index}.node`), 'arm64', {
        platform: 'win32',
        sourceDir: f.sourceDir,
        env: {},
        defaultCacheDir: path.join(blockedPrimary, 'nested'),
        fallbackCacheDir,
        versions: { napi: '10', modules: '147' },
        nodeGypVersion: '12.4.0',
        runBuild: builder.runBuild,
      });
      keys.push(built.cacheKey);
      const stamp = new Date(1_700_000_000_000 + index * 60_000);
      const entryDir = path.join(fallbackCacheDir, built.cacheKey);
      fs.utimesSync(path.join(entryDir, 'directory_pin.node'), stamp, stamp);
      fs.utimesSync(path.join(entryDir, 'directory_pin.node.sha256'), stamp, stamp);
      fs.utimesSync(entryDir, stamp, stamp);
    }

    expect(DEFAULT_MAX_CACHE_ENTRIES).toBeGreaterThanOrEqual(1);
    const remaining = fs
      .readdirSync(fallbackCacheDir)
      .filter((name) => /^[a-f0-9]{64}$/i.test(name))
      .sort();
    expect(remaining).toHaveLength(DEFAULT_MAX_CACHE_ENTRIES);
    expect(remaining).toEqual(keys.slice(-DEFAULT_MAX_CACHE_ENTRIES).sort());
  });
});
