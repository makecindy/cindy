import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { buildSync } from 'esbuild';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  checksumPin,
  verifyHostRelease,
  type ReleasePin,
  type ReleaseTarget,
} from '../releaseHandoverCore.js';
import { verifyThreadCount, type VerifyThreadsOption } from '../releaseVerifyPool.js';

const COMMIT = 'b'.repeat(40);
const tempRoots: string[] = [];
const localRequire = createRequire(import.meta.url);
const electronPath = (() => {
  try {
    const resolved = localRequire('electron') as unknown;
    return typeof resolved === 'string' && fs.existsSync(resolved) ? resolved : null;
  } catch {
    return null;
  }
})();
const tsxLoaderPath = (() => {
  try {
    return localRequire.resolve('tsx');
  } catch {
    return null;
  }
})();
const hasElectronRuntime = Boolean(electronPath && tsxLoaderPath);

function createTempRoot(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

function makeObserverBinary(platform: 'darwin' | 'linux', arch: 'arm64' | 'x64', size = 128): Buffer {
  const buf = Buffer.alloc(size);
  if (platform === 'darwin') {
    buf.writeUInt32LE(0xfeedfacf, 0);
    buf.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
    buf.writeUInt32LE(2, 12);
  } else {
    buf.writeUInt32BE(0x7f454c46, 0);
    buf[4] = 2;
    buf[5] = 1;
    buf.writeUInt16LE(3, 16);
    buf.writeUInt16LE(arch === 'arm64' ? 0xb7 : 0x3e, 18);
  }
  return buf;
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

interface ReleaseFixture {
  root: string;
  target: ReleaseTarget;
  pin: ReleasePin;
  entries: Record<string, string>;
}

function createReleaseFixture(options: {
  platform?: 'darwin' | 'linux' | 'win32';
  arch?: 'arm64' | 'x64';
  extraSmallFiles?: number;
  includeLargeFiles?: boolean;
  hugeFileMiB?: number;
  includeAllowedSymlink?: boolean;
  observerSize?: number;
  includeAsarFile?: boolean;
  releaseOverrides?: Record<string, unknown>;
} = {}): ReleaseFixture {
  const platform = options.platform ?? (process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin');
  const arch = options.arch ?? (process.arch === 'arm64' ? 'arm64' : 'x64');
  const root = createTempRoot('cindy-release-verify-');
  const target: ReleaseTarget = { platform, arch, version: '1.2.3', region: 'global' };
  const entries: Record<string, string> = {};

  const writeRel = (rel: string, data: Buffer, mode?: number) => {
    const full = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
    if (mode !== undefined && process.platform !== 'win32') fs.chmodSync(full, mode);
    entries[rel] = sha256(data);
  };

  const nodeRel = platform === 'win32' ? 'bin/node.exe' : 'bin/node';
  writeRel(nodeRel, Buffer.from('node-runtime-fixture-bytes'), 0o755);
  writeRel('bin/host.mjs', Buffer.from('export const hostReady = true;\n'));
  writeRel('node_modules/empty/zero.txt', Buffer.alloc(0));

  if (platform === 'darwin' || platform === 'linux') {
    writeRel(
      'resources/native/cindy-tree-observer',
      makeObserverBinary(platform, arch, options.observerSize ?? 128),
      0o755,
    );
  }

  if (options.includeAsarFile) {
    writeRel('resources/credential-runtime/default_app.asar', Buffer.from('physical-asar-bytes-not-virtual-dir'));
  }

  if (options.includeLargeFiles) {
    const exactBoundary = Buffer.alloc(512 * 1024, 0x41);
    exactBoundary[0] = 0x10;
    exactBoundary[exactBoundary.length - 1] = 0x20;
    writeRel('resources/harnesses/boundary-512k.bin', exactBoundary);

    const chunked = Buffer.alloc(768 * 1024, 0x52);
    chunked[0] = 0x30;
    chunked[600 * 1024] = 0x40;
    chunked[chunked.length - 1] = 0x50;
    writeRel('resources/harnesses/chunked-768k.bin', chunked);
  }

  if (options.hugeFileMiB) {
    writeRel('resources/harnesses/huge.bin', Buffer.alloc(options.hugeFileMiB * 1024 * 1024, 0x61));
  }

  const extraCount = options.extraSmallFiles ?? 0;
  for (let i = 0; i < extraCount; i += 1) {
    const dirIdx = i % 8;
    const rel = `node_modules/pkg-${dirIdx}/file-${i}.js`;
    writeRel(rel, Buffer.from(`export const index = ${i};\n`));
  }

  if (options.includeAllowedSymlink && platform === 'darwin' && process.platform !== 'win32') {
    writeRel('resources/chromium/target.bin', Buffer.from('chromium-framework-bytes'));
    const linkRel = 'resources/chromium/current-link';
    const linkFull = path.join(root, ...linkRel.split('/'));
    fs.symlinkSync('target.bin', linkFull);
    entries[linkRel] = sha256('link\0target.bin');
  }

  const releaseJson = Buffer.from(JSON.stringify({
    version: target.version,
    platform: target.platform,
    arch: target.arch,
    region: target.region,
    modules: '127',
    commit: COMMIT,
    runId: '42',
    ...options.releaseOverrides,
  }));
  writeRel('release.json', releaseJson);

  const sumsBytes = Buffer.from(JSON.stringify(entries));
  fs.writeFileSync(path.join(root, 'SHA256SUMS.json'), sumsBytes);
  const pin: ReleasePin = {
    sha256: checksumPin(fs, root),
    commit: COMMIT,
    modules: '127',
  };

  return { root, target, pin, entries };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

let workerBundleDir = '';
let workerFile = '';

beforeAll(() => {
  workerBundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-verify-worker-'));
  workerFile = path.join(workerBundleDir, 'releaseVerifyWorker.mjs');
  buildSync({
    entryPoints: [path.resolve(import.meta.dirname, '../releaseVerifyWorker.ts')],
    outfile: workerFile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'silent',
  });
});

afterAll(() => {
  fs.rmSync(workerBundleDir, { recursive: true, force: true });
});

function threadsOption(file: string, extra: Partial<VerifyThreadsOption> = {}): VerifyThreadsOption {
  return { workers: 3, launcher: { file }, minEntries: 0, ...extra };
}

describe.each([['single-thread', false], ['multi-thread', true]] as const)('verifyHostRelease full integrity protection on the %s path', (_label, threaded) => {
  const modes: string[] = [];
  const verifyWith = (
    io: typeof fs,
    root: string,
    target: ReleaseTarget,
    pin: ReleasePin,
    checking?: Parameters<typeof verifyHostRelease>[4],
    diagnostic?: Parameters<typeof verifyHostRelease>[5],
  ) => verifyHostRelease(io, root, target, pin, checking, diagnostic,
    threaded ? threadsOption(workerFile, { onMode: mode => modes.push(mode) }) : undefined);

  it('accepts valid release with small, empty, exact-512KiB, chunked >512KiB files and allowed darwin symlink', async () => {
    const fixture = createReleaseFixture({
      extraSmallFiles: 48,
      includeLargeFiles: true,
      includeAllowedSymlink: true,
    });
    const phases: string[] = [];
    const postCheck = await verifyWith(fs, fixture.root, fixture.target, fixture.pin, (phase) => {
      phases.push(phase);
    });
    expect(() => postCheck()).not.toThrow();
    expect(modes).toEqual(threaded ? ['threaded'] : []);
    expect(phases).toEqual([
      'managed-host-directory',
      'managed-checksum-manifest',
      'managed-package-files',
      'managed-tree-observer',
      'managed-checksum-manifest',
      'managed-release-metadata',
      'managed-package-files',
    ]);
  });

  it('accepts and then rejects a tampered release larger than one yield batch', async () => {
    const fixture = createReleaseFixture({ extraSmallFiles: 600, includeLargeFiles: true });
    const check = await verifyWith(fs, fixture.root, fixture.target, fixture.pin);
    expect(() => check()).not.toThrow();
    const lastFile = path.join(fixture.root, 'node_modules', 'pkg-0', 'file-0.js');
    fs.appendFileSync(lastFile, 'x');
    await expect(verifyWith(fs, fixture.root, fixture.target, fixture.pin)).rejects.toThrow(/Invalid managed Host release/);
  });

  it.skipIf(threaded)('yields to the event loop while reading a single file larger than the yield byte budget', async () => {
    const fixture = createReleaseFixture({ hugeFileMiB: 40 });
    let ticks = 0;
    let pumping = true;
    const pump = () => {
      if (!pumping) return;
      ticks += 1;
      setImmediate(pump);
    };
    const chunkBytes = 512 * 1024;
    const tickAtChunkRead: number[] = [];
    const realReadSync = fs.readSync;
    const spy = vi.spyOn(fs, 'readSync').mockImplementation(((...args: unknown[]) => {
      if (args[3] === chunkBytes) tickAtChunkRead.push(ticks);
      return (realReadSync as (...a: unknown[]) => number)(...args);
    }) as typeof fs.readSync);
    setImmediate(pump);
    try {
      const check = await verifyWith(fs, fixture.root, fixture.target, fixture.pin);
      expect(() => check()).not.toThrow();
    } finally {
      pumping = false;
      spy.mockRestore();
    }
    expect(tickAtChunkRead.length).toBeGreaterThanOrEqual(80);
    expect(tickAtChunkRead[tickAtChunkRead.length - 1]).toBeGreaterThan(tickAtChunkRead[0]!);
  });

  it('rejects 1-byte tamper in small, boundary-512KiB, and chunked >512KiB files even when mtime is restored', async () => {
    const fixture = createReleaseFixture({
      extraSmallFiles: 48,
      includeLargeFiles: true,
    });
    const targets = [
      path.join(fixture.root, 'node_modules', 'pkg-0', 'file-0.js'),
      path.join(fixture.root, 'resources', 'harnesses', 'boundary-512k.bin'),
      path.join(fixture.root, 'resources', 'harnesses', 'chunked-768k.bin'),
    ];

    for (const filePath of targets) {
      const original = fs.readFileSync(filePath);
      const originalStat = fs.lstatSync(filePath, { bigint: true });
      const mutated = Buffer.from(original);
      mutated[mutated.length - 1] = mutated[mutated.length - 1]! ^ 0xff;
      fs.writeFileSync(filePath, mutated);
      const atimeSec = Number(originalStat.atimeNs) / 1e9;
      const mtimeSec = Number(originalStat.mtimeNs) / 1e9;
      fs.utimesSync(filePath, atimeSec, mtimeSec);

      await expect(
        verifyWith(fs, fixture.root, fixture.target, fixture.pin),
        path.basename(filePath),
      ).rejects.toThrow(/Invalid managed Host release/);

      fs.writeFileSync(filePath, original);
    }

    const validCheck = await verifyWith(fs, fixture.root, fixture.target, fixture.pin);
    expect(() => validCheck()).not.toThrow();
  });

  it('rejects replacing a file or directory with a symlink, and rejects hardlinked files', async () => {
    const fixture = createReleaseFixture({ extraSmallFiles: 48 });
    const targetFile = path.join(fixture.root, 'node_modules', 'pkg-1', 'file-1.js');
    const siblingFile = path.join(fixture.root, 'node_modules', 'pkg-2', 'file-2.js');
    const original = fs.readFileSync(targetFile);

    const externalHardlink = path.join(createTempRoot('cindy-hardlink-'), 'alias.js');
    fs.linkSync(targetFile, externalHardlink);
    await expect(
      verifyWith(fs, fixture.root, fixture.target, fixture.pin),
    ).rejects.toThrow(/Invalid managed Host release/);
    fs.unlinkSync(externalHardlink);

    let fileSymlinkCreated = false;
    try {
      fs.unlinkSync(targetFile);
      fs.symlinkSync(siblingFile, targetFile);
      fileSymlinkCreated = true;
    } catch (error) {
      if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
      fs.writeFileSync(targetFile, original);
    }
    if (fileSymlinkCreated) {
      await expect(
        verifyWith(fs, fixture.root, fixture.target, fixture.pin),
      ).rejects.toThrow(/Invalid managed Host release/);
      fs.unlinkSync(targetFile);
      fs.writeFileSync(targetFile, original);
    }

    const subDir = path.join(fixture.root, 'node_modules', 'pkg-3');
    const shadowDir = path.join(createTempRoot('cindy-dirlink-'), 'pkg-3-real');
    fs.cpSync(subDir, shadowDir, { recursive: true });
    fs.rmSync(subDir, { recursive: true, force: true });
    fs.symlinkSync(shadowDir, subDir, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(
      verifyWith(fs, fixture.root, fixture.target, fixture.pin),
    ).rejects.toThrow(/Invalid managed Host release/);
  });

  it('rejects extra file, missing file, and tampered SHA256SUMS.json manifest', async () => {
    const fixture = createReleaseFixture({ extraSmallFiles: 48 });

    const extraPath = path.join(fixture.root, 'node_modules', 'pkg-0', 'injected.js');
    fs.writeFileSync(extraPath, 'evil');
    await expect(
      verifyWith(fs, fixture.root, fixture.target, fixture.pin),
    ).rejects.toThrow(/Invalid managed Host release/);
    fs.unlinkSync(extraPath);

    const victimPath = path.join(fixture.root, 'node_modules', 'pkg-4', 'file-4.js');
    const victimBytes = fs.readFileSync(victimPath);
    fs.unlinkSync(victimPath);
    await expect(
      verifyWith(fs, fixture.root, fixture.target, fixture.pin),
    ).rejects.toThrow(/Invalid managed Host release/);
    fs.writeFileSync(victimPath, victimBytes);

    const manifestPath = path.join(fixture.root, 'SHA256SUMS.json');
    const manifestBytes = fs.readFileSync(manifestPath);
    fs.writeFileSync(manifestPath, Buffer.concat([manifestBytes, Buffer.from(' ')]));
    await expect(
      verifyWith(fs, fixture.root, fixture.target, fixture.pin),
    ).rejects.toThrow(/Invalid managed Host release/);
    fs.writeFileSync(manifestPath, manifestBytes);

    const check = await verifyWith(fs, fixture.root, fixture.target, fixture.pin);
    expect(() => check()).not.toThrow();
  });

  it('rejects mid-verification file replacement during both hashing and post-verify check', async () => {
    const fixture = createReleaseFixture({
      extraSmallFiles: 48,
      includeLargeFiles: true,
    });
    const swappedFile = path.join(fixture.root, 'node_modules', 'pkg-0', 'file-0.js');
    const original = fs.readFileSync(swappedFile);

    await expect(
      verifyWith(fs, fixture.root, fixture.target, fixture.pin, (phase) => {
        if (phase === 'managed-release-metadata') {
          const staged = swappedFile + '.staged';
          fs.writeFileSync(staged, original);
          fs.renameSync(staged, swappedFile);
        }
      }),
    ).rejects.toThrow(/Invalid managed Host release/);

    const postCheck = await verifyWith(fs, fixture.root, fixture.target, fixture.pin);
    const stagedPost = swappedFile + '.post';
    fs.writeFileSync(stagedPost, original);
    fs.renameSync(stagedPost, swappedFile);
    expect(() => postCheck()).toThrow(/Invalid managed Host release/);
  });

  describe('when a verified file changes afterwards', () => {
    const SMALL = 'node_modules/pkg-0/file-0.js';
    const BOUNDARY = 'resources/harnesses/boundary-512k.bin';
    const CHUNKED = 'resources/harnesses/chunked-768k.bin';
    const FIXED_TIME = 1_700_000_000;
    const changeTimeOf = (file: string) => fs.lstatSync(file, { bigint: true }).ctimeNs;
    const everythingElse = (file: string) => {
      const { dev, ino, size, mtimeNs, mode, nlink } = fs.lstatSync(file, { bigint: true });
      return { dev, ino, size, mtimeNs, mode, nlink };
    };
    const prepare = () => {
      const fixture = createReleaseFixture({ extraSmallFiles: 48, includeLargeFiles: true });
      const files = Object.fromEntries([SMALL, BOUNDARY, CHUNKED]
        .map(name => [name, path.join(fixture.root, ...name.split('/'))]));
      for (const file of Object.values(files)) fs.utimesSync(file, FIXED_TIME, FIXED_TIME);
      return { fixture, files };
    };
    const changeOnlyChangeTime = (file: string, edit?: () => void) => {
      const before = everythingElse(file);
      const changedAt = changeTimeOf(file);
      edit?.();
      do fs.utimesSync(file, FIXED_TIME, FIXED_TIME);
      while (changeTimeOf(file) === changedAt);
      expect(everythingElse(file)).toEqual(before);
    };

    it('accepts a file whose change time alone moved, during verification and at the final check', async () => {
      const { fixture, files } = prepare();
      const check = await verifyWith(fs, fixture.root, fixture.target, fixture.pin, phase => {
        if (phase === 'managed-release-metadata') changeOnlyChangeTime(files[CHUNKED]!);
      });
      changeOnlyChangeTime(files[SMALL]!);
      expect(() => check()).not.toThrow();
      expect(() => check()).not.toThrow();
    });

    it('rejects new content behind the original size and modification time', async () => {
      const { fixture, files } = prepare();
      const check = await verifyWith(fs, fixture.root, fixture.target, fixture.pin);
      changeOnlyChangeTime(files[CHUNKED]!, () => {
        const fd = fs.openSync(files[CHUNKED]!, 'r+');
        fs.writeSync(fd, 'x', 700 * 1024);
        fs.closeSync(fd);
      });
      expect(() => check()).toThrow(/Invalid managed Host release/);
    });

    it('rejects a permission change even when the content is intact', async () => {
      const { fixture, files } = prepare();
      const check = await verifyWith(fs, fixture.root, fixture.target, fixture.pin);
      fs.chmodSync(files[SMALL]!, 0o444);
      expect(() => check()).toThrow(/Invalid managed Host release/);
      fs.chmodSync(files[SMALL]!, 0o644);
    });

    it('rejects a directory whose change time moved, since it has no content to compare', async () => {
      const { fixture } = prepare();
      const directory = path.join(fixture.root, 'node_modules', 'pkg-0');
      fs.utimesSync(directory, FIXED_TIME, FIXED_TIME);
      const check = await verifyWith(fs, fixture.root, fixture.target, fixture.pin);
      changeOnlyChangeTime(directory);
      expect(() => check()).toThrow(/Invalid managed Host release/);
    });

    it('rejects once the files to read again exceed the limit together', async () => {
      const { fixture, files } = prepare();
      const verify = () => verifyHostRelease(fs, fixture.root, fixture.target, fixture.pin, undefined, undefined,
        threaded ? threadsOption(workerFile) : undefined, 1024n * 1024n);
      const single = await verify();
      changeOnlyChangeTime(files[CHUNKED]!);
      expect(() => single()).not.toThrow();
      const both = await verify();
      changeOnlyChangeTime(files[CHUNKED]!);
      changeOnlyChangeTime(files[BOUNDARY]!);
      expect(() => both()).toThrow(/Invalid managed Host release/);
    });
  });

  it('rejects a subdirectory swapped to a symlink and restored mid-verification', async () => {
    const fixture = createReleaseFixture({
      extraSmallFiles: 48,
      includeLargeFiles: true,
    });
    const nodeModulesDir = path.join(fixture.root, 'node_modules');
    const subDir = path.join(nodeModulesDir, 'pkg-2');
    const externalDir = createTempRoot('cindy-dir-bounce-');
    const decoyDir = path.join(externalDir, 'pkg-2-decoy');
    const backupDir = path.join(externalDir, 'pkg-2-backup');
    fs.cpSync(subDir, decoyDir, { recursive: true });

    const bounceDirToSymlinkAndBack = () => {
      const parentStat = fs.lstatSync(nodeModulesDir, { bigint: true });
      fs.renameSync(subDir, backupDir);
      fs.symlinkSync(decoyDir, subDir, process.platform === 'win32' ? 'junction' : 'dir');
      if (process.platform === 'win32') fs.rmdirSync(subDir);
      else fs.unlinkSync(subDir);
      fs.renameSync(backupDir, subDir);
      fs.utimesSync(
        nodeModulesDir,
        Number(parentStat.atimeNs) / 1e9,
        Number(parentStat.mtimeNs) / 1e9,
      );
    };

    await expect(
      verifyWith(fs, fixture.root, fixture.target, fixture.pin, (phase) => {
        if (phase === 'managed-release-metadata') {
          bounceDirToSymlinkAndBack();
        }
      }),
    ).rejects.toThrow(/Invalid managed Host release/);

    const postCheck = await verifyWith(fs, fixture.root, fixture.target, fixture.pin);
    bounceDirToSymlinkAndBack();
    expect(() => postCheck()).toThrow(/Invalid managed Host release/);
  });

  it('rejects mid-read file swap in custom io path (before vs after stat mismatch)', async () => {
    const fixture = createReleaseFixture({ extraSmallFiles: 4 });
    const victim = path.join(fixture.root, 'node_modules', 'pkg-0', 'file-0.js');
    const original = fs.readFileSync(victim);
    let swapped = false;
    const hookedIo = Object.create(fs) as typeof fs;
    hookedIo.readFileSync = ((targetPath: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      const result = (fs.readFileSync as (...args: unknown[]) => Buffer)(targetPath, ...rest);
      if (!swapped && typeof targetPath === 'string' && targetPath === victim) {
        swapped = true;
        const staged = victim + '.swap';
        fs.writeFileSync(staged, original);
        fs.renameSync(staged, victim);
      }
      return result;
    }) as typeof fs.readFileSync;

    await expect(
      verifyWith(hookedIo, fixture.root, fixture.target, fixture.pin),
    ).rejects.toThrow(/Invalid managed Host release/);
  });

  it('emits no unhandledRejection when a file fails verification during the walk', async () => {
    const fixture = createReleaseFixture({
      extraSmallFiles: 48,
      includeLargeFiles: true,
    });
    const largeFile = path.join(fixture.root, 'resources', 'harnesses', 'chunked-768k.bin');
    const largeBytes = fs.readFileSync(largeFile);
    largeBytes[0] = largeBytes[0]! ^ 0xff;
    fs.writeFileSync(largeFile, largeBytes);
    fs.writeFileSync(path.join(fixture.root, 'node_modules', 'pkg-7', 'extra.js'), 'extra');

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(
        verifyWith(fs, fixture.root, fixture.target, fixture.pin),
      ).rejects.toThrow(/Invalid managed Host release/);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('enforces identical integrity rules for win32 and linux targets including rejecting symlinks', async () => {
    const targetPlatforms: Array<'win32' | 'linux'> = process.platform === 'win32' ? ['win32'] : ['win32', 'linux'];
    for (const targetPlatform of targetPlatforms) {
      const fixture = createReleaseFixture({
        platform: targetPlatform,
        arch: 'x64',
        extraSmallFiles: 36,
        includeLargeFiles: true,
      });
      const check = await verifyWith(fs, fixture.root, fixture.target, fixture.pin);
      expect(() => check(), targetPlatform).not.toThrow();

      const filePath = path.join(fixture.root, 'node_modules', 'pkg-0', 'file-0.js');
      const original = fs.readFileSync(filePath);
      fs.writeFileSync(filePath, Buffer.concat([original, Buffer.from('x')]));
      await expect(
        verifyWith(fs, fixture.root, fixture.target, fixture.pin),
        `${targetPlatform}-tamper`,
      ).rejects.toThrow(/Invalid managed Host release/);
      fs.writeFileSync(filePath, original);

      if (process.platform !== 'win32') {
        const linkPath = path.join(fixture.root, 'resources', 'chromium', 'disallowed-link');
        fs.mkdirSync(path.dirname(linkPath), { recursive: true });
        fs.symlinkSync(filePath, linkPath);
        await expect(
          verifyWith(fs, fixture.root, fixture.target, fixture.pin),
          `${targetPlatform}-symlink`,
        ).rejects.toThrow(/Invalid managed Host release/);
        fs.unlinkSync(linkPath);
      }
    }
  });

  it('enforces tree observer header, mode, >512KiB chunked header, empty-file tamper, and release metadata rules', async () => {
    const emptyTamperFixture = createReleaseFixture({ extraSmallFiles: 40 });
    const zeroPath = path.join(emptyTamperFixture.root, 'node_modules', 'empty', 'zero.txt');
    fs.writeFileSync(zeroPath, '1');
    await expect(
      verifyWith(fs, emptyTamperFixture.root, emptyTamperFixture.target, emptyTamperFixture.pin),
    ).rejects.toThrow(/Invalid managed Host release/);

    const badReleaseMeta = createReleaseFixture({
      extraSmallFiles: 40,
      releaseOverrides: { environment: 'prod' },
    });
    await expect(
      verifyWith(fs, badReleaseMeta.root, badReleaseMeta.target, badReleaseMeta.pin),
    ).rejects.toThrow(/Invalid managed Host release/);

    if (process.platform !== 'win32') {
      const largeObserverFixture = createReleaseFixture({
        extraSmallFiles: 40,
        observerSize: 600 * 1024,
      });
      const checkLargeObserver = await verifyWith(
        fs,
        largeObserverFixture.root,
        largeObserverFixture.target,
        largeObserverFixture.pin,
      );
      expect(() => checkLargeObserver()).not.toThrow();

      const obsPath = path.join(largeObserverFixture.root, 'resources', 'native', 'cindy-tree-observer');
      fs.chmodSync(obsPath, 0o775);
      await expect(
        verifyWith(fs, largeObserverFixture.root, largeObserverFixture.target, largeObserverFixture.pin),
      ).rejects.toThrow(/Invalid managed Host release: tree observer/);

      fs.chmodSync(obsPath, 0o644);
      await expect(
        verifyWith(fs, largeObserverFixture.root, largeObserverFixture.target, largeObserverFixture.pin),
      ).rejects.toThrow(/Invalid managed Host release: tree observer/);

      fs.chmodSync(obsPath, 0o755);
      const diagnostics: Array<[string, string | undefined]> = [];
      const blockedAccessIo = Object.create(fs) as typeof fs;
      blockedAccessIo.accessSync = ((targetPath: fs.PathLike, mode?: number) => {
        if (String(targetPath) === obsPath) {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        }
        return fs.accessSync(targetPath, mode);
      }) as typeof fs.accessSync;
      await expect(
        verifyWith(
          blockedAccessIo,
          largeObserverFixture.root,
          largeObserverFixture.target,
          largeObserverFixture.pin,
          undefined,
          (phase, code) => {
            diagnostics.push([phase, code]);
          },
        ),
      ).rejects.toThrow(/Invalid managed Host release: tree observer/);
      expect(diagnostics).toContainEqual(['managed-tree-observer', 'EACCES']);

      const nodePath = path.join(largeObserverFixture.root, 'bin', 'node');
      fs.chmodSync(nodePath, 0o644);
      await expect(
        verifyWith(fs, largeObserverFixture.root, largeObserverFixture.target, largeObserverFixture.pin),
      ).rejects.toThrow(/Invalid managed Host release/);
    }
  });

  it.skipIf(!hasElectronRuntime || threaded)('verifies release including physical .asar via Electron original-fs', () => {
    const fixture = createReleaseFixture({
      extraSmallFiles: 40,
      includeLargeFiles: true,
      includeAsarFile: true,
    });
    const modulePath = path.resolve(import.meta.dirname, '../releaseHandoverCore.ts');
    const script = `
      (async () => {
        const originalFs = require('original-fs');
        const { pathToFileURL } = require('node:url');
        const { verifyHostRelease } = await import(pathToFileURL(${JSON.stringify(modulePath)}).href);
        const check = await verifyHostRelease(
          originalFs,
          ${JSON.stringify(fixture.root)},
          ${JSON.stringify(fixture.target)},
          ${JSON.stringify(fixture.pin)},
        );
        check();
        process.stdout.write('ELECTRON_VERIFY_OK');
      })().catch((error) => {
        console.error(error);
        process.exit(1);
      });
    `;
    const result = spawnSync(electronPath!, ['--import', tsxLoaderPath!, '-e', script], {
      encoding: 'utf8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', TSX_DISABLE_CACHE: '1' },
      timeout: 30_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('ELECTRON_VERIFY_OK');
  });
});

const FAKE_WORKERS: Record<string, string> = {
  exitMidway: `
    const { parentPort, workerData } = require('node:worker_threads');
    parentPort.postMessage({ type: 'ready', fsKind: workerData.fsKind });
    parentPort.on('message', () => process.exit(3));
  `,
  noResults: `
    const { parentPort, workerData } = require('node:worker_threads');
    parentPort.postMessage({ type: 'ready', fsKind: workerData.fsKind });
    parentPort.on('message', (request) => parentPort.postMessage({ type: 'done', batch: request.batch, results: [] }));
  `,
  oneResultMissing: `
    const { parentPort, workerData } = require('node:worker_threads');
    parentPort.postMessage({ type: 'ready', fsKind: workerData.fsKind });
    parentPort.on('message', (request) => parentPort.postMessage({
      type: 'done',
      batch: request.batch,
      results: request.jobs.slice(1).map((job) => ({ index: job.index, id: 'x', header: null, size: 1n })),
    }));
  `,
  wrongIndex: `
    const { parentPort, workerData } = require('node:worker_threads');
    parentPort.postMessage({ type: 'ready', fsKind: workerData.fsKind });
    parentPort.on('message', (request) => parentPort.postMessage({
      type: 'done',
      batch: request.batch,
      results: request.jobs.map((job) => ({ index: job.index + 1000, id: 'x', header: null, size: 1n })),
    }));
  `,
  fsMismatch: `
    const { parentPort, workerData } = require('node:worker_threads');
    parentPort.postMessage({ type: 'ready', fsKind: workerData.fsKind === 'fs' ? 'original-fs' : 'fs' });
  `,
  throwsOnStart: `
    throw new Error('worker failed to start');
  `,
  silent: `
    const { parentPort, workerData } = require('node:worker_threads');
    parentPort.postMessage({ type: 'ready', fsKind: workerData.fsKind });
  `,
};

describe('multi-thread verification never turns a thread failure into a pass', () => {
  const failureCases = Object.keys(FAKE_WORKERS);

  function fakeWorkerFile(name: string): string {
    const file = path.join(createTempRoot('cindy-fake-worker-'), `${name}.cjs`);
    fs.writeFileSync(file, FAKE_WORKERS[name]!);
    return file;
  }

  it('uses real worker threads for a valid release and reports threaded mode', async () => {
    const fixture = createReleaseFixture({ extraSmallFiles: 80, includeLargeFiles: true });
    const modes: string[] = [];
    const check = await verifyHostRelease(fs, fixture.root, fixture.target, fixture.pin, undefined, undefined,
      threadsOption(workerFile, { onMode: mode => modes.push(mode) }));
    expect(() => check()).not.toThrow();
    expect(modes).toEqual(['threaded']);
  });

  it('stays single-thread below the minimum entry count', async () => {
    const fixture = createReleaseFixture({ extraSmallFiles: 20 });
    const modes: string[] = [];
    const check = await verifyHostRelease(fs, fixture.root, fixture.target, fixture.pin, undefined, undefined,
      threadsOption(workerFile, { minEntries: 5000, onMode: mode => modes.push(mode) }));
    expect(() => check()).not.toThrow();
    expect(modes).toEqual(['single']);
  });

  it('keeps recheck on the caller thread and rejects a file replaced after threaded verification', async () => {
    const fixture = createReleaseFixture({ extraSmallFiles: 40 });
    const check = await verifyHostRelease(fs, fixture.root, fixture.target, fixture.pin, undefined, undefined,
      threadsOption(workerFile));
    const victim = path.join(fixture.root, 'node_modules', 'pkg-1', 'file-1.js');
    const original = fs.readFileSync(victim);
    fs.writeFileSync(victim + '.staged', original);
    fs.renameSync(victim + '.staged', victim);
    expect(() => check()).toThrow(/Invalid managed Host release/);
  });

  it.each(failureCases)('redoes the whole verification single-threaded when the worker misbehaves: %s', async (name) => {
    const fixture = createReleaseFixture({ extraSmallFiles: 60 });
    const modes: string[] = [];
    const check = await verifyHostRelease(fs, fixture.root, fixture.target, fixture.pin, undefined, undefined,
      threadsOption(fakeWorkerFile(name), { stallMs: 400, onMode: mode => modes.push(mode) }));
    expect(() => check()).not.toThrow();
    expect(modes).toEqual(['fallback']);
  });

  it.each(failureCases)('still rejects a tampered release when the worker misbehaves: %s', async (name) => {
    const fixture = createReleaseFixture({ extraSmallFiles: 60 });
    fs.appendFileSync(path.join(fixture.root, 'node_modules', 'pkg-5', 'file-5.js'), 'x');
    await expect(verifyHostRelease(fs, fixture.root, fixture.target, fixture.pin, undefined, undefined,
      threadsOption(fakeWorkerFile(name), { stallMs: 400 }))).rejects.toThrow(/Invalid managed Host release/);
  });

  it('redoes single-threaded when the worker file does not exist', async () => {
    const fixture = createReleaseFixture({ extraSmallFiles: 30 });
    const modes: string[] = [];
    const check = await verifyHostRelease(fs, fixture.root, fixture.target, fixture.pin, undefined, undefined,
      threadsOption(path.join(os.tmpdir(), 'cindy-missing-worker.mjs'), { onMode: mode => modes.push(mode) }));
    expect(() => check()).not.toThrow();
    expect(modes).toEqual(['fallback']);
  });

  it('rejects a tampered release found by the worker through the single-thread redo', async () => {
    const fixture = createReleaseFixture({ extraSmallFiles: 60 });
    const victim = path.join(fixture.root, 'node_modules', 'pkg-0', 'file-0.js');
    const original = fs.readFileSync(victim);
    const stat = fs.lstatSync(victim, { bigint: true });
    const mutated = Buffer.from(original);
    mutated[0] = mutated[0]! ^ 0xff;
    fs.writeFileSync(victim, mutated);
    fs.utimesSync(victim, Number(stat.atimeNs) / 1e9, Number(stat.mtimeNs) / 1e9);
    const modes: string[] = [];
    await expect(verifyHostRelease(fs, fixture.root, fixture.target, fixture.pin, undefined, undefined,
      threadsOption(workerFile, { onMode: mode => modes.push(mode) }))).rejects.toThrow(/Invalid managed Host release/);
    expect(modes).toEqual(['fallback']);
  });

  it('chooses thread counts by platform, leaves a core for the UI, and keeps Linux single-thread', () => {
    expect(verifyThreadCount('darwin', 18)).toBe(6);
    expect(verifyThreadCount('darwin', 8)).toBe(6);
    expect(verifyThreadCount('darwin', 4)).toBe(3);
    expect(verifyThreadCount('darwin', 3)).toBe(2);
    expect(verifyThreadCount('darwin', 2)).toBe(0);
    expect(verifyThreadCount('win32', 32)).toBe(8);
    expect(verifyThreadCount('win32', 8)).toBe(7);
    expect(verifyThreadCount('win32', 1)).toBe(0);
    expect(verifyThreadCount('linux', 32)).toBe(0);
  });
});
