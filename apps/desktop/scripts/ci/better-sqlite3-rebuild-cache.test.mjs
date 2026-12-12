import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prunePackagedRuntime } from '../../forge-prune-runtime';
import {
  BETTER_SQLITE3_CACHE_DIGEST_FILENAME,
  BETTER_SQLITE3_CACHE_FILENAME,
  BETTER_SQLITE3_REBUILD_CACHE_DISABLE_ENV,
  computeBetterSqlite3CacheKey,
  rebuildOrRestoreBetterSqlite3,
  resolveElectronNodeAbi,
  validateBetterSqlite3Binary,
} from './better-sqlite3-rebuild-cache';

let rootDir = '';
let fixtureSeq = 0;

beforeAll(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-sqlite-cache-'));
});

afterAll(() => {
  if (rootDir) {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

function createPeBinary(machine, marker = 'node_register_module_v146', tag = 'v1') {
  const header = Buffer.alloc(0x90);
  header.write('MZ', 0, 'latin1');
  header.writeUInt32LE(0x80, 0x3c);
  header.writeUInt32LE(0x4550, 0x80);
  header.writeUInt16LE(machine, 0x84);
  return Buffer.concat([header, Buffer.from(`${marker}:${tag}`, 'latin1')]);
}

function createElfBinary(machine, marker = 'node_register_module_v146', tag = 'v1') {
  const header = Buffer.alloc(64);
  header.writeUInt32BE(0x7f454c46, 0);
  header.writeUInt16LE(machine, 0x12);
  return Buffer.concat([header, Buffer.from(`${marker}:${tag}`, 'latin1')]);
}

function createMachoBinary(cpu, marker = 'node_register_module_v146', tag = 'v1') {
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeInt32LE(cpu, 4);
  return Buffer.concat([header, Buffer.from(`${marker}:${tag}`, 'latin1')]);
}

function createUniversalMachoBinary(cpus, marker = 'node_register_module_v146', tag = 'v1') {
  const header = Buffer.alloc(8 + cpus.length * 20);
  header.writeUInt32BE(0xcafebabe, 0);
  header.writeUInt32BE(cpus.length, 4);
  cpus.forEach((cpu, index) => {
    header.writeInt32BE(cpu, 8 + index * 20);
  });
  return Buffer.concat([header, Buffer.from(`${marker}:${tag}`, 'latin1')]);
}

function createSqliteBuildFixture(overrides = {}) {
  const buildPath = path.join(rootDir, `build-${++fixtureSeq}`);
  const sqliteDir = path.join(buildPath, 'node_modules', 'better-sqlite3');
  const files = {
    'package.json': JSON.stringify({
      name: 'better-sqlite3',
      version: overrides.version ?? '12.11.1',
    }),
    'binding.gyp': overrides.bindingGyp ?? "{ 'targets': [{ 'target_name': 'better_sqlite3' }] }",
    'src/better_sqlite3.cpp': overrides.cpp ?? 'int addon_entry() { return 1; }',
    'src/objects/database.cpp': overrides.dbCpp ?? 'int db_open() { return 0; }',
    'deps/sqlite3.gyp': overrides.sqliteGyp ?? "{ 'targets': [{ 'target_name': 'sqlite3' }] }",
    'deps/sqlite3/sqlite3.c': overrides.sqliteC ?? 'int sqlite3_open() { return 0; }',
    'lib/database.js': 'module.exports = {};',
  };
  for (const [relativePath, content] of Object.entries(files)) {
    const full = path.join(sqliteDir, relativePath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return { buildPath, sqliteDir };
}

function createSilentLogger() {
  return { log: vi.fn(), warn: vi.fn() };
}

describe('better-sqlite3-rebuild-cache', () => {
  it('resolves NODE_MODULE_VERSION for installed Electron 42.11.16', () => {
    expect(resolveElectronNodeAbi('42.11.16')).toBe('146');
  });

  it('caches cold rebuild output and skips electronRebuild on warm hit while cleaning stale build files', async () => {
    const cacheDir = path.join(rootDir, `cache-${++fixtureSeq}`);
    const logger = createSilentLogger();
    const expectedBinary = createPeBinary(0xaa64, 'node_register_module_v146', 'arm64-build-1');

    const coldFixture = createSqliteBuildFixture();
    const coldRebuild = vi.fn(async ({ buildPath }) => {
      const out = path.join(
        buildPath,
        'node_modules',
        'better-sqlite3',
        'build',
        'Release',
        'better_sqlite3.node',
      );
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, expectedBinary);
    });

    const coldResult = await rebuildOrRestoreBetterSqlite3({
      buildPath: coldFixture.buildPath,
      electronVersion: '42.11.16',
      platform: 'win32',
      arch: 'arm64',
      cacheDir,
      env: {},
      rebuild: coldRebuild,
      logger,
    });

    expect(coldResult.cacheHit).toBe(false);
    expect(coldResult.rebuiltModules).toEqual(['better-sqlite3']);
    expect(coldRebuild).toHaveBeenCalledTimes(1);
    expect(coldResult.cachePath && fs.existsSync(coldResult.cachePath)).toBe(true);
    const cacheFiles = fs.readdirSync(path.dirname(coldResult.cachePath)).sort();
    expect(cacheFiles).toEqual([
      BETTER_SQLITE3_CACHE_FILENAME,
      BETTER_SQLITE3_CACHE_DIGEST_FILENAME,
    ]);
    const digestPath = path.join(path.dirname(coldResult.cachePath), BETTER_SQLITE3_CACHE_DIGEST_FILENAME);
    expect(fs.readFileSync(digestPath, 'utf8').trim()).toBe(
      createHash('sha256').update(expectedBinary).digest('hex'),
    );

    const warmFixture = createSqliteBuildFixture();
    const staleDebug = path.join(
      warmFixture.sqliteDir,
      'build',
      'Debug',
      'better_sqlite3.node',
    );
    fs.mkdirSync(path.dirname(staleDebug), { recursive: true });
    fs.writeFileSync(staleDebug, 'stale debug binary');

    const warmRebuild = vi.fn(async () => {
      throw new Error('electronRebuild must not run on cache hit');
    });

    const warmResult = await rebuildOrRestoreBetterSqlite3({
      buildPath: warmFixture.buildPath,
      electronVersion: '42.11.16',
      platform: 'win32',
      arch: 'arm64',
      cacheDir,
      env: {},
      rebuild: warmRebuild,
      logger,
    });

    expect(warmResult.cacheHit).toBe(true);
    expect(warmResult.cacheKey).toBe(coldResult.cacheKey);
    expect(warmResult.rebuiltModules).toEqual([]);
    expect(warmRebuild).not.toHaveBeenCalled();
    expect(fs.existsSync(staleDebug)).toBe(false);
    expect(fs.readFileSync(warmResult.nativePath)).toEqual(expectedBinary);

    prunePackagedRuntime(warmFixture.buildPath);
    expect(fs.existsSync(warmResult.nativePath)).toBe(true);
    expect(fs.existsSync(path.join(warmFixture.sqliteDir, 'src'))).toBe(false);
    expect(fs.existsSync(path.join(warmFixture.sqliteDir, 'deps'))).toBe(false);
  });

  it('rebuilds only extraModules when better-sqlite3 hits cache on Linux', async () => {
    const cacheDir = path.join(rootDir, `cache-${++fixtureSeq}`);
    const logger = createSilentLogger();
    const elfBinary = createElfBinary(0xb7, 'node_register_module_v146', 'linux-arm64');

    const first = createSqliteBuildFixture();
    const firstRebuild = vi.fn(async ({ buildPath }) => {
      const out = path.join(
        buildPath,
        'node_modules',
        'better-sqlite3',
        'build',
        'Release',
        'better_sqlite3.node',
      );
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, elfBinary);
    });

    await rebuildOrRestoreBetterSqlite3({
      buildPath: first.buildPath,
      electronVersion: '42.11.16',
      platform: 'linux',
      arch: 'arm64',
      extraModules: ['node-pty'],
      cacheDir,
      env: {},
      rebuild: firstRebuild,
      logger,
    });
    expect(firstRebuild).toHaveBeenCalledWith(
      expect.objectContaining({ onlyModules: ['better-sqlite3', 'node-pty'] }),
    );

    const second = createSqliteBuildFixture();
    const secondRebuild = vi.fn(async () => {});
    const secondResult = await rebuildOrRestoreBetterSqlite3({
      buildPath: second.buildPath,
      electronVersion: '42.11.16',
      platform: 'linux',
      arch: 'arm64',
      extraModules: ['node-pty'],
      cacheDir,
      env: {},
      rebuild: secondRebuild,
      logger,
    });

    expect(secondResult.cacheHit).toBe(true);
    expect(secondResult.rebuiltModules).toEqual(['node-pty']);
    expect(secondRebuild).toHaveBeenCalledTimes(1);
    expect(secondRebuild).toHaveBeenCalledWith(
      expect.objectContaining({ onlyModules: ['node-pty'] }),
    );

    const third = createSqliteBuildFixture();
    const failingPtyRebuild = vi.fn(async () => {
      throw new Error('node-pty compile failed');
    });
    await expect(
      rebuildOrRestoreBetterSqlite3({
        buildPath: third.buildPath,
        electronVersion: '42.11.16',
        platform: 'linux',
        arch: 'arm64',
        extraModules: ['node-pty'],
        cacheDir,
        env: {},
        rebuild: failingPtyRebuild,
        logger,
      }),
    ).rejects.toThrow('node-pty compile failed');
    expect(failingPtyRebuild).toHaveBeenCalledTimes(1);
  });

  it('invalidates cache key on source, binding.gyp, package.json, Electron version, or arch changes, ignoring volatile build artifacts', () => {
    const base = createSqliteBuildFixture();
    const baseKey = computeBetterSqlite3CacheKey({
      sqliteDir: base.sqliteDir,
      platform: 'win32',
      arch: 'arm64',
      electronVersion: '42.11.16',
      electronAbi: '146',
    });
    expect(baseKey).not.toBeNull();

    const volatileFile = path.join(base.sqliteDir, 'build', 'Release', 'obj', 'sqlite3.obj');
    fs.mkdirSync(path.dirname(volatileFile), { recursive: true });
    fs.writeFileSync(volatileFile, 'volatile object');
    const withVolatileKey = computeBetterSqlite3CacheKey({
      sqliteDir: base.sqliteDir,
      platform: 'win32',
      arch: 'arm64',
      electronVersion: '42.11.16',
      electronAbi: '146',
    });
    expect(withVolatileKey?.key).toBe(baseKey?.key);

    const variants = [
      computeBetterSqlite3CacheKey({
        sqliteDir: createSqliteBuildFixture({ cpp: 'int addon_entry() { return 2; }' }).sqliteDir,
        platform: 'win32',
        arch: 'arm64',
        electronVersion: '42.11.16',
        electronAbi: '146',
      }),
      computeBetterSqlite3CacheKey({
        sqliteDir: createSqliteBuildFixture({ sqliteC: 'int sqlite3_open() { return 1; }' }).sqliteDir,
        platform: 'win32',
        arch: 'arm64',
        electronVersion: '42.11.16',
        electronAbi: '146',
      }),
      computeBetterSqlite3CacheKey({
        sqliteDir: createSqliteBuildFixture({ bindingGyp: "{ 'targets': [] }" }).sqliteDir,
        platform: 'win32',
        arch: 'arm64',
        electronVersion: '42.11.16',
        electronAbi: '146',
      }),
      computeBetterSqlite3CacheKey({
        sqliteDir: createSqliteBuildFixture({ version: '12.12.0' }).sqliteDir,
        platform: 'win32',
        arch: 'arm64',
        electronVersion: '42.11.16',
        electronAbi: '146',
      }),
      computeBetterSqlite3CacheKey({
        sqliteDir: base.sqliteDir,
        platform: 'win32',
        arch: 'x64',
        electronVersion: '42.11.16',
        electronAbi: '146',
      }),
      computeBetterSqlite3CacheKey({
        sqliteDir: base.sqliteDir,
        platform: 'win32',
        arch: 'arm64',
        electronVersion: '42.12.0',
        electronAbi: '146',
      }),
      computeBetterSqlite3CacheKey({
        sqliteDir: base.sqliteDir,
        platform: 'win32',
        arch: 'arm64',
        electronVersion: '42.11.16',
        electronAbi: '147',
      }),
    ];

    const distinctKeys = new Set([baseKey.key, ...variants.map((item) => item?.key)]);
    expect(distinctKeys.size).toBe(variants.length + 1);
  });

  it('rejects corrupted, wrong-arch, wrong-format, and wrong-ABI cached binaries and falls back to electronRebuild', async () => {
    const cases = [
      {
        name: 'corrupted bytes',
        platform: 'win32',
        arch: 'arm64',
        bad: Buffer.from('not a binary'),
        good: createPeBinary(0xaa64, 'node_register_module_v146', 'good-pe-arm64'),
      },
      {
        name: 'x64 PE cached for win32-arm64',
        platform: 'win32',
        arch: 'arm64',
        bad: createPeBinary(0x8664, 'node_register_module_v146', 'wrong-pe-x64'),
        good: createPeBinary(0xaa64, 'node_register_module_v146', 'good-pe-arm64'),
      },
      {
        name: 'arm64 PE cached for win32-x64',
        platform: 'win32',
        arch: 'x64',
        bad: createPeBinary(0xaa64, 'node_register_module_v146', 'wrong-pe-arm64'),
        good: createPeBinary(0x8664, 'node_register_module_v146', 'good-pe-x64'),
      },
      {
        name: 'ELF cached for win32-arm64',
        platform: 'win32',
        arch: 'arm64',
        bad: createElfBinary(0xb7, 'node_register_module_v146', 'wrong-elf'),
        good: createPeBinary(0xaa64, 'node_register_module_v146', 'good-pe-arm64'),
      },
      {
        name: 'x64 ELF cached for linux-arm64',
        platform: 'linux',
        arch: 'arm64',
        bad: createElfBinary(0x3e, 'node_register_module_v146', 'wrong-elf-x64'),
        good: createElfBinary(0xb7, 'node_register_module_v146', 'good-elf-arm64'),
      },
      {
        name: 'x64 Mach-O cached for darwin-arm64',
        platform: 'darwin',
        arch: 'arm64',
        bad: createMachoBinary(0x01000007, 'node_register_module_v146', 'wrong-macho-x64'),
        good: createMachoBinary(0x0100000c, 'node_register_module_v146', 'good-macho-arm64'),
      },
      {
        name: 'wrong NODE_MODULE_VERSION',
        platform: 'win32',
        arch: 'arm64',
        bad: createPeBinary(0xaa64, 'node_register_module_v133', 'wrong-abi'),
        good: createPeBinary(0xaa64, 'node_register_module_v146', 'good-pe-arm64'),
      },
      {
        name: 'N-API-only binary missing node_register_module_v<N>',
        platform: 'win32',
        arch: 'arm64',
        bad: createPeBinary(0xaa64, 'napi_register_module_v1', 'wrong-napi'),
        good: createPeBinary(0xaa64, 'node_register_module_v146', 'good-pe-arm64'),
      },
    ];

    for (const testCase of cases) {
      const cacheDir = path.join(rootDir, `bad-cache-${++fixtureSeq}`);
      const fixture = createSqliteBuildFixture();
      const descriptor = computeBetterSqlite3CacheKey({
        sqliteDir: fixture.sqliteDir,
        platform: testCase.platform,
        arch: testCase.arch,
        electronVersion: '42.11.16',
        electronAbi: '146',
      });
      const cachedPath = path.join(cacheDir, descriptor.key, BETTER_SQLITE3_CACHE_FILENAME);
      const cachedDigestPath = path.join(cacheDir, descriptor.key, BETTER_SQLITE3_CACHE_DIGEST_FILENAME);
      fs.mkdirSync(path.dirname(cachedPath), { recursive: true });
      fs.writeFileSync(cachedPath, testCase.bad);
      fs.writeFileSync(
        cachedDigestPath,
        `${createHash('sha256').update(testCase.bad).digest('hex')}\n`,
        'utf8',
      );

      const logger = createSilentLogger();
      const rebuild = vi.fn(async ({ buildPath }) => {
        const out = path.join(
          buildPath,
          'node_modules',
          'better-sqlite3',
          'build',
          'Release',
          'better_sqlite3.node',
        );
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, testCase.good);
      });

      const result = await rebuildOrRestoreBetterSqlite3({
        buildPath: fixture.buildPath,
        electronVersion: '42.11.16',
        platform: testCase.platform,
        arch: testCase.arch,
        cacheDir,
        env: {},
        rebuild,
        logger,
      });

      expect(result.cacheHit, testCase.name).toBe(false);
      expect(rebuild, testCase.name).toHaveBeenCalledTimes(1);
      expect(logger.warn, testCase.name).toHaveBeenCalled();
      expect(fs.readFileSync(result.nativePath), testCase.name).toEqual(testCase.good);
      expect(fs.readFileSync(cachedPath), testCase.name).toEqual(testCase.good);
      expect(fs.readFileSync(cachedDigestPath, 'utf8').trim(), testCase.name).toBe(
        createHash('sha256').update(testCase.good).digest('hex'),
      );
    }
  });

  it('rejects cached binary whose non-header payload bytes are corrupted even when header and ABI marker remain intact', async () => {
    const cacheDir = path.join(rootDir, `payload-corrupt-${++fixtureSeq}`);
    const logger = createSilentLogger();
    const goodBinary = createPeBinary(0xaa64, 'node_register_module_v146', 'intact-payload-bytes');

    const coldFixture = createSqliteBuildFixture();
    const coldRebuild = vi.fn(async ({ buildPath }) => {
      const out = path.join(
        buildPath,
        'node_modules',
        'better-sqlite3',
        'build',
        'Release',
        BETTER_SQLITE3_CACHE_FILENAME,
      );
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, goodBinary);
    });

    const coldResult = await rebuildOrRestoreBetterSqlite3({
      buildPath: coldFixture.buildPath,
      electronVersion: '42.11.16',
      platform: 'win32',
      arch: 'arm64',
      cacheDir,
      env: {},
      rebuild: coldRebuild,
      logger,
    });
    expect(coldResult.cacheHit).toBe(false);
    expect(coldResult.cachePath).not.toBeNull();

    const tamperedBinary = Buffer.from(goodBinary);
    tamperedBinary[tamperedBinary.length - 1] ^= 0xff;
    fs.writeFileSync(coldResult.cachePath, tamperedBinary);

    expect(
      validateBetterSqlite3Binary(coldResult.cachePath, {
        platform: 'win32',
        arch: 'arm64',
        expectedNodeAbi: '146',
      }).ok,
    ).toBe(true);
    expect(
      validateBetterSqlite3Binary(coldResult.cachePath, {
        platform: 'win32',
        arch: 'arm64',
        expectedNodeAbi: '146',
        expectedSha256: createHash('sha256').update(goodBinary).digest('hex'),
      }).ok,
    ).toBe(false);

    const retryFixture = createSqliteBuildFixture();
    const healedBinary = createPeBinary(0xaa64, 'node_register_module_v146', 'rebuilt-clean-payload');
    const retryRebuild = vi.fn(async ({ buildPath }) => {
      const out = path.join(
        buildPath,
        'node_modules',
        'better-sqlite3',
        'build',
        'Release',
        BETTER_SQLITE3_CACHE_FILENAME,
      );
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, healedBinary);
    });

    const retryResult = await rebuildOrRestoreBetterSqlite3({
      buildPath: retryFixture.buildPath,
      electronVersion: '42.11.16',
      platform: 'win32',
      arch: 'arm64',
      cacheDir,
      env: {},
      rebuild: retryRebuild,
      logger,
    });
    expect(retryResult.cacheHit).toBe(false);
    expect(retryRebuild).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('binary sha256'));
    expect(fs.readFileSync(retryResult.nativePath)).toEqual(healedBinary);

    const warmFixture = createSqliteBuildFixture();
    const shouldNotRun = vi.fn();
    const warmResult = await rebuildOrRestoreBetterSqlite3({
      buildPath: warmFixture.buildPath,
      electronVersion: '42.11.16',
      platform: 'win32',
      arch: 'arm64',
      cacheDir,
      env: {},
      rebuild: shouldNotRun,
      logger,
    });
    expect(warmResult.cacheHit).toBe(true);
    expect(shouldNotRun).not.toHaveBeenCalled();
    expect(fs.readFileSync(warmResult.nativePath)).toEqual(healedBinary);
  });

  it('rejects cached binary when digest sidecar is missing or malformed and heals cache after rebuild', async () => {
    const cacheDir = path.join(rootDir, `digest-missing-${++fixtureSeq}`);
    const logger = createSilentLogger();
    const binaryV1 = createPeBinary(0xaa64, 'node_register_module_v146', 'digest-v1');
    const binaryV2 = createPeBinary(0xaa64, 'node_register_module_v146', 'digest-v2');
    const binaryV3 = createPeBinary(0xaa64, 'node_register_module_v146', 'digest-v3');

    const writeOut = (payload) => async ({ buildPath }) => {
      const out = path.join(
        buildPath,
        'node_modules',
        'better-sqlite3',
        'build',
        'Release',
        BETTER_SQLITE3_CACHE_FILENAME,
      );
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, payload);
    };

    const run1 = createSqliteBuildFixture();
    const res1 = await rebuildOrRestoreBetterSqlite3({
      buildPath: run1.buildPath,
      electronVersion: '42.11.16',
      platform: 'win32',
      arch: 'arm64',
      cacheDir,
      env: {},
      rebuild: writeOut(binaryV1),
      logger,
    });
    const digestPath = path.join(path.dirname(res1.cachePath), BETTER_SQLITE3_CACHE_DIGEST_FILENAME);
    fs.rmSync(digestPath, { force: true });

    const run2 = createSqliteBuildFixture();
    const rebuildMissing = vi.fn(writeOut(binaryV2));
    const res2 = await rebuildOrRestoreBetterSqlite3({
      buildPath: run2.buildPath,
      electronVersion: '42.11.16',
      platform: 'win32',
      arch: 'arm64',
      cacheDir,
      env: {},
      rebuild: rebuildMissing,
      logger,
    });
    expect(res2.cacheHit).toBe(false);
    expect(rebuildMissing).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(res2.nativePath)).toEqual(binaryV2);
    expect(fs.readFileSync(digestPath, 'utf8').trim()).toBe(
      createHash('sha256').update(binaryV2).digest('hex'),
    );

    fs.writeFileSync(digestPath, 'not-a-valid-sha256\n', 'utf8');
    const run3 = createSqliteBuildFixture();
    const rebuildMalformed = vi.fn(writeOut(binaryV3));
    const res3 = await rebuildOrRestoreBetterSqlite3({
      buildPath: run3.buildPath,
      electronVersion: '42.11.16',
      platform: 'win32',
      arch: 'arm64',
      cacheDir,
      env: {},
      rebuild: rebuildMalformed,
      logger,
    });
    expect(res3.cacheHit).toBe(false);
    expect(rebuildMalformed).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(res3.nativePath)).toEqual(binaryV3);

    const run4 = createSqliteBuildFixture();
    const shouldNotRun = vi.fn();
    const res4 = await rebuildOrRestoreBetterSqlite3({
      buildPath: run4.buildPath,
      electronVersion: '42.11.16',
      platform: 'win32',
      arch: 'arm64',
      cacheDir,
      env: {},
      rebuild: shouldNotRun,
      logger,
    });
    expect(res4.cacheHit).toBe(true);
    expect(shouldNotRun).not.toHaveBeenCalled();
    expect(fs.readFileSync(res4.nativePath)).toEqual(binaryV3);
  });

  it('accepts universal Mach-O binaries for matching darwin architectures', () => {
    const file = path.join(rootDir, `universal-${++fixtureSeq}.node`);
    fs.writeFileSync(file, createUniversalMachoBinary([0x01000007, 0x0100000c], 'node_register_module_v146'));

    expect(
      validateBetterSqlite3Binary(file, {
        platform: 'darwin',
        arch: 'arm64',
        expectedNodeAbi: '146',
      }).ok,
    ).toBe(true);
    expect(
      validateBetterSqlite3Binary(file, {
        platform: 'darwin',
        arch: 'x64',
        expectedNodeAbi: '146',
      }).ok,
    ).toBe(true);
    expect(
      validateBetterSqlite3Binary(file, {
        platform: 'darwin',
        arch: 'ia32',
        expectedNodeAbi: '146',
      }).ok,
    ).toBe(false);
  });

  it('bypasses cache read and refreshes cached binary when CINDY_DISABLE_REBUILD_CACHE=1', async () => {
    const cacheDir = path.join(rootDir, `force-refresh-${++fixtureSeq}`);
    const logger = createSilentLogger();
    const binaryV1 = createPeBinary(0xaa64, 'node_register_module_v146', 'v1');
    const binaryV2 = createPeBinary(0xaa64, 'node_register_module_v146', 'v2');

    const run1 = createSqliteBuildFixture();
    await rebuildOrRestoreBetterSqlite3({
      buildPath: run1.buildPath,
      electronVersion: '42.11.16',
      platform: 'win32',
      arch: 'arm64',
      cacheDir,
      env: {},
      rebuild: async ({ buildPath }) => {
        const out = path.join(
          buildPath,
          'node_modules',
          'better-sqlite3',
          'build',
          'Release',
          'better_sqlite3.node',
        );
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, binaryV1);
      },
      logger,
    });

    const run2 = createSqliteBuildFixture();
    const rebuildV2 = vi.fn(async ({ buildPath }) => {
      const out = path.join(
        buildPath,
        'node_modules',
        'better-sqlite3',
        'build',
        'Release',
        'better_sqlite3.node',
      );
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, binaryV2);
    });

    const forced = await rebuildOrRestoreBetterSqlite3({
      buildPath: run2.buildPath,
      electronVersion: '42.11.16',
      platform: 'win32',
      arch: 'arm64',
      cacheDir,
      env: { [BETTER_SQLITE3_REBUILD_CACHE_DISABLE_ENV]: '1' },
      rebuild: rebuildV2,
      logger,
    });
    expect(forced.cacheHit).toBe(false);
    expect(rebuildV2).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(forced.nativePath)).toEqual(binaryV2);

    const run3 = createSqliteBuildFixture();
    const shouldNotRun = vi.fn();
    const afterRefresh = await rebuildOrRestoreBetterSqlite3({
      buildPath: run3.buildPath,
      electronVersion: '42.11.16',
      platform: 'win32',
      arch: 'arm64',
      cacheDir,
      env: {},
      rebuild: shouldNotRun,
      logger,
    });
    expect(afterRefresh.cacheHit).toBe(true);
    expect(shouldNotRun).not.toHaveBeenCalled();
    expect(fs.readFileSync(afterRefresh.nativePath)).toEqual(binaryV2);
  });

  it('warns without failing packaging if writing back to cacheDir fails', async () => {
    const blockedCacheDir = path.join(rootDir, `blocked-cache-${++fixtureSeq}`);
    fs.writeFileSync(blockedCacheDir, 'file blocking mkdir');
    const fixture = createSqliteBuildFixture();
    const logger = createSilentLogger();
    const goodBinary = createPeBinary(0xaa64, 'node_register_module_v146', 'write-fail-ok');

    const result = await rebuildOrRestoreBetterSqlite3({
      buildPath: fixture.buildPath,
      electronVersion: '42.11.16',
      platform: 'win32',
      arch: 'arm64',
      cacheDir: blockedCacheDir,
      env: {},
      rebuild: async ({ buildPath }) => {
        const out = path.join(
          buildPath,
          'node_modules',
          'better-sqlite3',
          'build',
          'Release',
          'better_sqlite3.node',
        );
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, goodBinary);
      },
      logger,
    });

    expect(result.cacheHit).toBe(false);
    expect(fs.readFileSync(result.nativePath)).toEqual(goodBinary);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('failed to write better-sqlite3 rebuild cache'),
    );
  });
});
