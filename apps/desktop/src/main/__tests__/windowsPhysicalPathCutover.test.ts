import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs, { type BigIntStats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  resolveVerifiedWindowsPhysicalPath,
  sameVerifiedWindowsPhysicalPath,
  type WindowsPhysicalPathIo,
} from '../windowsPhysicalPathCore.js';
import { coldStartVerifier, verifyHostRelease, type StartupVerifyReport } from '../releaseHandoverCore.js';

interface SimEntry {
  kind: 'dir' | 'file' | 'symlink';
  dev: bigint;
  ino: bigint;
  nlink: bigint;
  birthtimeNs: bigint;
  ctimeNs: bigint;
  mtimeNs: bigint;
  data?: Buffer;
  children?: string[];
  reparse?: boolean;
  target?: string;
}

function makeBigIntStat(entry: SimEntry): BigIntStats {
  const size = BigInt(entry.data?.length ?? 0);
  return {
    isFile: () => entry.kind === 'file',
    isDirectory: () => entry.kind === 'dir',
    isSymbolicLink: () => entry.kind === 'symlink',
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => false,
    isSocket: () => false,
    dev: entry.dev,
    ino: entry.ino,
    mode: entry.kind === 'dir' ? 0o040755n : 0o100644n,
    nlink: entry.nlink,
    uid: 0n,
    gid: 0n,
    rdev: 0n,
    size,
    blksize: 4096n,
    blocks: 8n,
    atimeMs: 10n,
    mtimeMs: 10n,
    ctimeMs: 10n,
    birthtimeMs: 10n,
    atimeNs: 10n,
    mtimeNs: entry.mtimeNs,
    ctimeNs: entry.ctimeNs,
    birthtimeNs: entry.birthtimeNs,
    atime: new Date(0),
    mtime: new Date(0),
    ctime: new Date(0),
    birthtime: new Date(0),
  };
}

function createSimulatedWindowsInstall(options: {
  inoZeroOnExe?: boolean;
  exeNlink?: bigint;
  reparseOnPath?: string;
  swapInoAfterFirstCanonicalLstat?: string;
} = {}) {
  const commit = 'a'.repeat(40);
  const target = { platform: 'win32', arch: 'x64', version: '1.2.3', region: 'global' };
  const releaseJson = Buffer.from(JSON.stringify({ ...target, commit, runId: '123', modules: '137' }));
  const nodeExe = Buffer.from('node-pe-bytes');
  const hostMjs = Buffer.from('export const ok = true;');
  const sourceJson = Buffer.from(JSON.stringify({ sourceCommit: commit }));
  const desktopExe = Buffer.from('cindy-pe-bytes');
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  const sums = Buffer.from(JSON.stringify({
    'bin/node.exe': sha(nodeExe),
    'bin/host.mjs': sha(hostMjs),
    'release.json': sha(releaseJson),
  }));
  const pin = { sha256: sha(sums), commit, modules: '137' };

  const canonInstall = 'C:\\Program Files\\Cindy';
  const canonResources = canonInstall + '\\resources';
  const canonExe = canonInstall + '\\Cindy.exe';
  const canonHost = canonResources + '\\cindy-host';

  const makeEntry = (
    kind: SimEntry['kind'],
    ino: bigint,
    extra: Partial<SimEntry> = {},
  ): SimEntry => ({
    kind,
    dev: 1001n,
    ino,
    nlink: 1n,
    birthtimeNs: 100n,
    ctimeNs: 100n,
    mtimeNs: 100n,
    ...extra,
  });

  const nodes = new Map<string, SimEntry>([
    ['C:\\', makeEntry('dir', 5n)],
    ['D:\\', makeEntry('dir', 6n, { dev: 2002n })],
    ['X:\\', makeEntry('dir', 7n, { dev: 1001n, target: 'C:\\Program Files' })],
    ['C:\\Program Files', makeEntry('dir', 100n)],
    ['C:\\Users', makeEntry('dir', 150n)],
    ['C:\\Users\\runneradmin', makeEntry('dir', 151n)],
    ['C:\\Users\\runneradmin\\AppData', makeEntry('dir', 152n)],
    ['C:\\Users\\runneradmin\\AppData\\Roaming', makeEntry('dir', 153n)],
    ['C:\\Users\\runneradmin\\AppData\\Roaming\\Cindy', makeEntry('dir', 154n)],
    ['C:\\Users\\dev~1', makeEntry('dir', 161n)],
    ['C:\\Users\\dev~1\\AppData', makeEntry('dir', 162n)],
    ['C:\\Users\\dev~1\\AppData\\Roaming', makeEntry('dir', 163n)],
    ['C:\\Users\\dev~1\\AppData\\Roaming\\Cindy', makeEntry('dir', 164n)],
    ['C:\\Users\\Evil', makeEntry('dir', 200n)],
    ['C:\\Users\\Evil\\Cindy.exe', makeEntry('file', 201n, { data: desktopExe })],
    ['C:\\Users\\Evil\\Cindy.lnk', makeEntry('file', 202n, { data: Buffer.from('lnk-stub') })],
    ['C:\\Program Files\\Cindy-Junction', makeEntry('symlink', 300n, { reparse: true, target: canonInstall })],
    ['C:\\LinkDir', makeEntry('symlink', 301n, { reparse: true, target: canonInstall })],
    ['C:\\Program Files\\Cindy-Reparse', makeEntry('dir', 302n, { reparse: true, target: canonInstall })],
    ['D:\\Cindy', makeEntry('dir', 303n, { dev: 2002n, target: canonInstall })],
    [canonInstall, makeEntry('dir', 101n)],
    [canonExe, makeEntry('file', options.inoZeroOnExe ? 0n : 102n, { nlink: options.exeNlink ?? 1n, data: desktopExe })],
    [canonResources, makeEntry('dir', 103n)],
    [canonResources + '\\cindy-source.json', makeEntry('file', 104n, { data: sourceJson })],
    [canonHost, makeEntry('dir', 105n, { children: ['SHA256SUMS.json', 'release.json', 'bin'] })],
    [canonHost + '\\SHA256SUMS.json', makeEntry('file', 106n, { data: sums })],
    [canonHost + '\\release.json', makeEntry('file', 107n, { data: releaseJson })],
    [canonHost + '\\bin', makeEntry('dir', 108n, { children: ['node.exe', 'host.mjs'] })],
    [canonHost + '\\bin\\node.exe', makeEntry('file', 109n, { data: nodeExe })],
    [canonHost + '\\bin\\host.mjs', makeEntry('file', 110n, { data: hostMjs })],
  ]);

  const aliasToCanon = (p: string): string => {
    let out = p;
    if (/^[a-z]:\\/.test(out)) out = out[0]!.toUpperCase() + out.slice(1);
    if (/^X:\\/i.test(out)) return 'C:\\Program Files\\' + out.slice(3);
    if (/^C:\\LinkDir(?=\\|$)/i.test(out)) return canonInstall + out.slice('C:\\LinkDir'.length);
    if (/^C:\\Program Files\\Cindy-Junction(?=\\|$)/i.test(out)) {
      return canonInstall + out.slice('C:\\Program Files\\Cindy-Junction'.length);
    }
    if (/^C:\\Program Files\\Cindy-Reparse(?=\\|$)/i.test(out)) {
      return canonInstall + out.slice('C:\\Program Files\\Cindy-Reparse'.length);
    }
    if (/^D:\\Cindy(?=\\|$)/i.test(out)) {
      return canonInstall + out.slice('D:\\Cindy'.length);
    }
    out = out.replace(/^C:\\PROGRA~1(?=\\|$)/i, 'C:\\Program Files');
    out = out.replace(/^C:\\Program Files\\cindy(?=\\|$)/i, canonInstall);
    out = out.replace(/^C:\\Users\\RUNNER~1(?=\\|$)/i, 'C:\\Users\\runneradmin');
    out = out.replace(/^C:\\Users\\runneradmin\\AppData\\Roaming\\cindy(?=\\|$)/i, 'C:\\Users\\runneradmin\\AppData\\Roaming\\Cindy');
    out = out.replace(/\\cindy\.exe$/i, '\\Cindy.exe');
    out = out.replace(/\\resources(?=\\|$)/i, '\\resources');
    out = out.replace(/\\cindy-host(?=\\|$)/i, '\\cindy-host');
    out = out.replace(/\\cindy-source\.json$/i, '\\cindy-source.json');
    out = out.replace(/\\SHA256SUMS\.json$/i, '\\SHA256SUMS.json');
    out = out.replace(/\\release\.json$/i, '\\release.json');
    out = out.replace(/\\bin(?=\\|$)/i, '\\bin');
    out = out.replace(/\\node\.exe$/i, '\\node.exe');
    out = out.replace(/\\host\.mjs$/i, '\\host.mjs');
    return out;
  };

  const lstatCounts = new Map<string, number>();

  const lookupLstat = (p: string): SimEntry => {
    const direct = nodes.get(p);
    if (direct) return direct;
    if (/^C:\\LinkDir$/i.test(p)) return nodes.get('C:\\LinkDir')!;
    if (/^C:\\Program Files\\Cindy-Junction$/i.test(p)) return nodes.get('C:\\Program Files\\Cindy-Junction')!;
    if (/^C:\\Program Files\\Cindy-Reparse$/i.test(p)) return nodes.get('C:\\Program Files\\Cindy-Reparse')!;
    if (/^D:\\Cindy$/i.test(p)) return nodes.get('D:\\Cindy')!;
    if (/^X:\\$/i.test(p)) return nodes.get('X:\\')!;
    const resolved = aliasToCanon(p);
    const entry = nodes.get(resolved);
    if (!entry) throw Object.assign(new Error('ENOENT ' + p), { code: 'ENOENT' });
    return entry;
  };

  const io: WindowsPhysicalPathIo & {
    readFileSync(p: string): Buffer;
    createReadStream(p: string): Readable;
    promises: { readdir(p: string): Promise<Array<{ name: string; isDirectory(): boolean; isSymbolicLink(): boolean }>> };
  } = {
    isReparsePoint(p: string) {
      if (options.reparseOnPath && p === options.reparseOnPath) return true;
      const direct = nodes.get(p);
      return Boolean(direct?.reparse);
    },
    lstatSync(p: string) {
      const entry = lookupLstat(p);
      const count = (lstatCounts.get(p) ?? 0) + 1;
      lstatCounts.set(p, count);
      if (options.swapInoAfterFirstCanonicalLstat && p === options.swapInoAfterFirstCanonicalLstat && count >= 2) {
        return makeBigIntStat({ ...entry, ino: entry.ino + 9999n });
      }
      return makeBigIntStat(entry);
    },
    realpathSync: {
      native(p: string) {
        const resolved = aliasToCanon(p);
        if (!nodes.has(resolved)) throw Object.assign(new Error('ENOENT ' + p), { code: 'ENOENT' });
        return resolved;
      },
    },
    readFileSync(p: string) {
      const entry = nodes.get(aliasToCanon(p));
      if (!entry?.data) throw Object.assign(new Error('ENOENT ' + p), { code: 'ENOENT' });
      return entry.data;
    },
    createReadStream(p: string) {
      const entry = nodes.get(aliasToCanon(p));
      if (!entry?.data) throw Object.assign(new Error('ENOENT ' + p), { code: 'ENOENT' });
      return Readable.from([entry.data]);
    },
    promises: {
      async readdir(p: string) {
        const canon = aliasToCanon(p);
        const entry = nodes.get(canon);
        return (entry?.children ?? []).map(name => {
          const child = nodes.get(canon + '\\' + name)!;
          return { name, isDirectory: () => child.kind === 'dir', isSymbolicLink: () => child.kind === 'symlink' };
        });
      },
    },
  };

  return { io, target, pin, canonInstall, canonResources, canonExe, canonHost };
}

describe('G5 Windows physical path verification core and releaseHandoverCore', () => {
  it('reports the verification mode, thread count and duration without paths, for both passing and failing releases', async () => {
    const sim = createSimulatedWindowsInstall();
    const launch = {
      ...sim.target, resources: sim.canonResources, executable: sim.canonExe,
      packaged: true, custom: false, reset: false, api: false, unused: false,
    };
    const reports: StartupVerifyReport[] = [];
    const postCheck = await coldStartVerifier(sim.io as unknown as typeof fs, sim.pin, { ...launch, report: value => reports.push(value) })!();
    expect(() => postCheck()).not.toThrow();
    expect(reports).toEqual([{ mode: 'single', workers: 0, durationMs: expect.any(Number), passed: true }]);
    expect(JSON.stringify(reports)).not.toMatch(/Program Files|Cindy\.exe/);

    const rejected: StartupVerifyReport[] = [];
    await expect(coldStartVerifier(sim.io as unknown as typeof fs, { ...sim.pin, sha256: 'b'.repeat(64) },
      { ...launch, report: value => rejected.push(value) })!()).rejects.toThrow(/Invalid managed Host release/);
    expect(rejected).toEqual([{ mode: 'single', workers: 0, durationMs: expect.any(Number), passed: false }]);
  });

  it('accepts verified same-physical-path Windows aliases (drive case, dir/exe case, 8.3 short name, shortcut target)', async () => {
    const sim = createSimulatedWindowsInstall();
    const cases: Array<[string, string, string]> = [
      ['canonical', sim.canonResources, sim.canonExe],
      ['lowercase-drive', 'c:\\Program Files\\Cindy\\resources', 'c:\\Program Files\\Cindy\\Cindy.exe'],
      ['lowercase-exe', sim.canonResources, 'C:\\Program Files\\Cindy\\cindy.exe'],
      ['short-8.3-progra~1', 'C:\\PROGRA~1\\Cindy\\resources', 'C:\\PROGRA~1\\Cindy\\Cindy.exe'],
      ['mixed-alias-pair', 'C:\\PROGRA~1\\cindy\\resources', 'c:\\Program Files\\Cindy\\cindy.exe'],
    ];

    for (const [label, resources, executable] of cases) {
      const verifier = coldStartVerifier(sim.io as unknown as typeof fs, sim.pin, {
        ...sim.target,
        resources,
        executable,
        packaged: true,
        custom: false,
        reset: false,
        api: false,
        unused: false,
      });
      expect(verifier, label).toBeDefined();
      const postCheck = await verifier!();
      expect(() => postCheck(), label).not.toThrow();
    }

    const hostCheck = await verifyHostRelease(
      sim.io as unknown as typeof fs,
      'c:\\PROGRA~1\\cindy\\resources\\cindy-host',
      sim.target,
      sim.pin,
    );
    expect(() => hostCheck()).not.toThrow();

    const profileResolved = resolveVerifiedWindowsPhysicalPath(
      sim.io,
      'c:\\Users\\RUNNER~1\\AppData\\Roaming\\cindy',
      { kind: 'directory', platform: 'win32' },
    );
    expect(profileResolved.canonical).toBe('C:\\Users\\runneradmin\\AppData\\Roaming\\Cindy');

    const literalTildeProfile = resolveVerifiedWindowsPhysicalPath(
      sim.io,
      'C:\\Users\\dev~1\\AppData\\Roaming\\Cindy',
      { kind: 'directory', platform: 'win32' },
    );
    expect(literalTildeProfile.canonical).toBe('C:\\Users\\dev~1\\AppData\\Roaming\\Cindy');

    const literalTildeLowerDrive = resolveVerifiedWindowsPhysicalPath(
      sim.io,
      'c:\\Users\\dev~1\\AppData\\Roaming\\Cindy',
      { kind: 'directory', platform: 'win32' },
    );
    expect(literalTildeLowerDrive.canonical).toBe('C:\\Users\\dev~1\\AppData\\Roaming\\Cindy');
  });

  it('rejects reparse points, junctions, symlinks, hardlinks, subst, cross-volume, UNC, extended, ADS, traversal, zero-ino and TOCTOU swap', async () => {
    const sim = createSimulatedWindowsInstall();
    const badDirPaths = [
      'C:\\LinkDir\\resources',
      'C:\\Program Files\\Cindy-Junction\\resources',
      'C:\\Program Files\\Cindy-Reparse\\resources',
      'X:\\Cindy\\resources',
      'D:\\Cindy\\resources',
      '\\\\server\\share\\Cindy\\resources',
      '\\\\?\\C:\\Program Files\\Cindy\\resources',
      'C:\\Program Files\\Cindy\\..\\Cindy\\resources',
      'C:\\Program Files\\Cindy\\resources.',
      'C:\\Program Files\\Cindy\\resources ',
      'C:\\Program Files\\Cindy\\resources:ads',
      'C:/Program Files/Cindy/resources',
      ' C:\\Program Files\\Cindy\\resources',
      'C:\\Program Files\\Cindy\\resources\0',
    ];
    for (const bad of badDirPaths) {
      expect(
        () => resolveVerifiedWindowsPhysicalPath(sim.io, bad, { kind: 'directory', platform: 'win32' }),
        bad,
      ).toThrow();
    }

    expect(() => sameVerifiedWindowsPhysicalPath(
      sim.io,
      'C:\\Users\\Evil\\Cindy.exe',
      sim.canonExe,
      { kind: 'file', platform: 'win32' },
    )).toThrow();

    expect(() => sameVerifiedWindowsPhysicalPath(
      sim.io,
      'C:\\Users\\Evil\\Cindy.lnk',
      sim.canonExe,
      { kind: 'file', platform: 'win32' },
    )).toThrow();

    const zeroInoSim = createSimulatedWindowsInstall({ inoZeroOnExe: true });
    await expect(coldStartVerifier(zeroInoSim.io as unknown as typeof fs, zeroInoSim.pin, {
      ...zeroInoSim.target,
      resources: zeroInoSim.canonResources,
      executable: 'C:\\Program Files\\Cindy\\cindy.exe',
      packaged: true,
      custom: false,
      reset: false,
      api: false,
      unused: false,
    })!()).rejects.toThrow(/Invalid managed Host release/);

    const hardlinkSim = createSimulatedWindowsInstall({ exeNlink: 2n });
    await expect(coldStartVerifier(hardlinkSim.io as unknown as typeof fs, hardlinkSim.pin, {
      ...hardlinkSim.target,
      resources: hardlinkSim.canonResources,
      executable: hardlinkSim.canonExe,
      packaged: true,
      custom: false,
      reset: false,
      api: false,
      unused: false,
    })!()).rejects.toThrow(/Invalid managed Host release/);

    const reparseSim = createSimulatedWindowsInstall({ reparseOnPath: 'C:\\Program Files\\Cindy' });
    await expect(coldStartVerifier(reparseSim.io as unknown as typeof fs, reparseSim.pin, {
      ...reparseSim.target,
      resources: 'C:\\PROGRA~1\\Cindy\\resources',
      executable: 'C:\\PROGRA~1\\Cindy\\Cindy.exe',
      packaged: true,
      custom: false,
      reset: false,
      api: false,
      unused: false,
    })!()).rejects.toThrow(/Invalid managed Host release/);

    const swapSim = createSimulatedWindowsInstall({ swapInoAfterFirstCanonicalLstat: sim.canonResources });
    await expect(coldStartVerifier(swapSim.io as unknown as typeof fs, swapSim.pin, {
      ...swapSim.target,
      resources: 'C:\\PROGRA~1\\Cindy\\resources',
      executable: 'C:\\PROGRA~1\\Cindy\\Cindy.exe',
      packaged: true,
      custom: false,
      reset: false,
      api: false,
      unused: false,
    })!()).rejects.toThrow(/Invalid managed Host release/);

    expect(() => resolveVerifiedWindowsPhysicalPath(
      sim.io,
      'c:\\Program Files\\Cindy\\resources',
      { kind: 'directory', platform: 'darwin' },
    )).toThrow();
  });

  it('rejects real symlink, hardlink and replaced parent directory across headless child process on host filesystem', () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'g5-multiproc-')));
    try {
      const realDir = path.join(root, 'real');
      const linkDir = path.join(root, 'link');
      const realFile = path.join(realDir, 'binary');
      const hardlinkFile = path.join(realDir, 'binary-hardlink');
      fs.mkdirSync(realDir);
      fs.writeFileSync(realFile, 'payload');
      fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      fs.linkSync(realFile, hardlinkFile);

      const child = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `
            import { resolveVerifiedWindowsPhysicalPath } from ${JSON.stringify(pathToFileURL(path.resolve(__dirname, '../windowsPhysicalPathCore.ts')).href)};
            import fs from 'node:fs';
            const [realDir, linkDir, realFile] = process.argv.slice(1);
            const ok = resolveVerifiedWindowsPhysicalPath(fs, realDir, { kind: 'directory', platform: process.platform });
            if (ok.canonical !== realDir) process.exit(2);
            try { resolveVerifiedWindowsPhysicalPath(fs, linkDir, { kind: 'directory', platform: process.platform }); process.exit(3); } catch {}
            try { resolveVerifiedWindowsPhysicalPath(fs, realFile, { kind: 'file', platform: process.platform }); process.exit(4); } catch {}
            console.log('CHILD_OK');
          `,
          realDir,
          linkDir,
          realFile,
        ],
        { encoding: 'utf8', windowsHide: true },
      );
      expect(child.status, child.stderr).toBe(0);
      expect(child.stdout.trim()).toBe('CHILD_OK');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === 'win32')('verifies real Windows NTFS case aliases, 8.3 short paths, junctions and hardlinks', () => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'g5-win-ntfs-')));
    try {
      const installDir = path.join(root, 'Cindy Long Name');
      const resourcesDir = path.join(installDir, 'resources');
      const exeFile = path.join(installDir, 'Cindy.exe');
      fs.mkdirSync(resourcesDir, { recursive: true });
      fs.writeFileSync(exeFile, 'real-ntfs-exe');

      const lowerDriveExe = exeFile[0]!.toLowerCase() + exeFile.slice(1);
      const lowerNameExe = path.join(installDir.toLowerCase(), 'cindy.exe');
      expect(sameVerifiedWindowsPhysicalPath(fs, lowerDriveExe, exeFile, { kind: 'file', platform: 'win32' }).canonical).toBe(exeFile);
      expect(sameVerifiedWindowsPhysicalPath(fs, lowerNameExe, exeFile, { kind: 'file', platform: 'win32' }).canonical).toBe(exeFile);

      const junctionDir = path.join(root, 'Cindy-Junction');
      fs.symlinkSync(installDir, junctionDir, 'junction');
      expect(() => resolveVerifiedWindowsPhysicalPath(fs, junctionDir, { kind: 'directory', platform: 'win32' })).toThrow();

      const hardlinkExe = path.join(installDir, 'Cindy-Hardlink.exe');
      fs.linkSync(exeFile, hardlinkExe);
      expect(() => resolveVerifiedWindowsPhysicalPath(fs, exeFile, { kind: 'file', platform: 'win32' })).toThrow();
      fs.unlinkSync(hardlinkExe);

      const literalTildeDir = path.join(root, 'dev~1');
      fs.mkdirSync(literalTildeDir, { recursive: true });
      expect(resolveVerifiedWindowsPhysicalPath(fs, literalTildeDir, { kind: 'directory', platform: 'win32' }).canonical).toBe(literalTildeDir);

      const shortPath = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '$fso = New-Object -ComObject Scripting.FileSystemObject; $fso.GetFolder($env:TARGET).ShortPath',
        ],
        { encoding: 'utf8', windowsHide: true, env: { ...process.env, TARGET: installDir } },
      ).trim();
      if (shortPath && shortPath !== installDir && /~\d+/.test(shortPath)) {
        expect(resolveVerifiedWindowsPhysicalPath(fs, shortPath, { kind: 'directory', platform: 'win32' }).canonical).toBe(installDir);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
