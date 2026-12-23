import { createHash } from 'node:crypto';
import fs, { type BigIntStats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { readPackagedDesktopExpectedRelease } from '../hostAttachConsistencyCore.js';
import { recoveryStage } from '../profileHandoverRecovery.js';
import { coldStartVerifier } from '../releaseHandoverCore.js';

interface SimEntry {
  kind: 'dir' | 'file' | 'symlink';
  dev: bigint;
  ino: bigint;
  nlink: bigint;
  mode?: bigint;
  birthtimeNs: bigint;
  ctimeNs: bigint;
  mtimeNs: bigint;
  data?: Buffer;
  children?: string[];
  reparse?: boolean;
}

function makeStat(entry: SimEntry): BigIntStats {
  const epoch = new Date(0);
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
    mode: entry.mode ?? (entry.kind === 'dir' ? 0o040755n : 0o100644n),
    nlink: entry.nlink,
    uid: 0n,
    gid: 0n,
    rdev: 0n,
    size: BigInt(entry.data?.length ?? 0),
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
    atime: epoch,
    mtime: epoch,
    ctime: epoch,
    birthtime: epoch,
  };
}

function expectVerifyFailure(fn: () => unknown, label?: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught, label).toBeInstanceOf(AdmissionError);
  expect(recoveryStage(caught as AdmissionError), label).toBe('VERIFY');
}

function withTempDir<T>(prefix: string, fn: (root: string) => T): T {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function writePosixResourcesBundle(
  resourcesDir: string,
  version: string,
  commit: string,
  region: 'global' | 'cn',
) {
  const hostDir = path.join(resourcesDir, 'cindy-host');
  const sourceFile = path.join(resourcesDir, 'cindy-source.json');
  const releaseFile = path.join(hostDir, 'release.json');
  fs.mkdirSync(hostDir, { recursive: true });
  fs.writeFileSync(sourceFile, JSON.stringify({ sourceCommit: commit }));
  fs.writeFileSync(releaseFile, JSON.stringify({ version, commit, region }));
  return { hostDir, sourceFile, releaseFile };
}

function createPosixAliasIo(aliasRes: string, canonRes: string): typeof fs {
  const mapPath = (p: string) => p.replace(aliasRes, canonRes);
  return {
    ...fs,
    realpathSync: {
      ...fs.realpathSync,
      native: (p: string) => fs.realpathSync.native(mapPath(p)),
    },
    lstatSync: (p: string, o?: unknown) => fs.lstatSync(mapPath(p), o as never),
    readFileSync: (p: string, o?: unknown) => fs.readFileSync(mapPath(p), o as never),
  } as unknown as typeof fs;
}

function createReadSwapIo(triggerFile: string, onTrigger: () => void) {
  let swapped = false;
  const io = {
    ...fs,
    readFileSync: (p: string, o?: unknown) => {
      const data = fs.readFileSync(p, o as never);
      if (!swapped && p === triggerFile) {
        swapped = true;
        onTrigger();
      }
      return data;
    },
  } as unknown as typeof fs;
  return { io, wasSwapped: () => swapped };
}

interface SimOptions {
  commit?: string;
  sourceCommit?: unknown;
  releaseOverride?: Record<string, unknown>;
  omitHostDir?: boolean;
  omitReleaseJson?: boolean;
  omitSourceJson?: boolean;
  hostDirKind?: 'dir' | 'symlink' | 'file';
  hostDirReparse?: boolean;
  hostDirDev?: bigint;
  sourceKind?: 'file' | 'symlink';
  sourceNlink?: bigint;
  sourceIno?: bigint;
  sourceDev?: bigint;
  sourceReparse?: boolean;
  sourceRawBytes?: Buffer;
  releaseKind?: 'file' | 'symlink';
  releaseNlink?: bigint;
  releaseIno?: bigint;
  releaseDev?: bigint;
  releaseReparse?: boolean;
  releaseRawBytes?: Buffer;
  reparseOnPath?: string;
  onLstat?: (targetPath: string, callIndex: number, entry: SimEntry) => SimEntry | undefined;
  onReadFile?: (targetPath: string, callIndex: number, nodes: Map<string, SimEntry>) => void;
  onRealpath?: (targetPath: string, callIndex: number, resolved: string) => string;
}

const WIN_PF_RES = 'C:\\Program Files\\Cindy\\resources';
const WIN_PF_HOST = WIN_PF_RES + '\\cindy-host';
const WIN_PF_ALIAS = 'c:\\PROGRA~1\\Cindy\\resources';

function createWindowsResourcesSim(options: SimOptions = {}) {
  const commit = options.commit ?? '2'.repeat(40);
  const target = { platform: 'win32', arch: 'x64', version: '2.1.0', region: 'global' as const };
  const releaseObj = options.releaseOverride ?? {
    version: target.version,
    platform: target.platform,
    arch: target.arch,
    region: target.region,
    commit,
    runId: '42',
    modules: '127',
  };
  const releaseBuf = options.releaseRawBytes ?? Buffer.from(JSON.stringify(releaseObj), 'utf8');
  const sourceBuf = options.sourceRawBytes
    ?? Buffer.from(JSON.stringify({ sourceCommit: 'sourceCommit' in options ? options.sourceCommit : commit }), 'utf8');
  const nodeExe = Buffer.from('node-pe-bytes');
  const hostMjs = Buffer.from('export const ok = true;');
  const desktopExe = Buffer.from('cindy-pe-bytes');
  const sha = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
  const sums = Buffer.from(JSON.stringify({
    'bin/node.exe': sha(nodeExe),
    'bin/host.mjs': sha(hostMjs),
    'release.json': sha(releaseBuf),
  }));
  const pin = { sha256: sha(sums), commit, modules: '127' };

  const canonAliceApp = 'C:\\Users\\AliceUser\\AppData\\Local\\Cindy';
  const canonAliceRes = canonAliceApp + '\\resources';
  const canonAliceExe = canonAliceApp + '\\Cindy.exe';
  const canonAliceHost = canonAliceRes + '\\cindy-host';

  const canonPfApp = 'C:\\Program Files\\Cindy';
  const canonPfRes = WIN_PF_RES;
  const canonPfHost = WIN_PF_HOST;

  const canonTildeApp = 'C:\\Users\\dev~1\\Cindy';
  const canonTildeRes = canonTildeApp + '\\resources';
  const canonTildeHost = canonTildeRes + '\\cindy-host';

  const mk = (kind: SimEntry['kind'], ino: bigint, extra: Partial<SimEntry> = {}): SimEntry => ({
    kind,
    dev: 1001n,
    ino,
    nlink: 1n,
    birthtimeNs: 1000n,
    ctimeNs: 2000n,
    mtimeNs: 2000n,
    ...extra,
  });

  const nodes = new Map<string, SimEntry>([
    ['C:\\', mk('dir', 1n)],
    ['D:\\', mk('dir', 2n, { dev: 2002n })],
    ['X:\\', mk('dir', 3n)],
    ['C:\\Users', mk('dir', 10n)],
    ['C:\\Users\\AliceUser', mk('dir', 11n)],
    ['C:\\Users\\AliceUser\\AppData', mk('dir', 12n)],
    ['C:\\Users\\AliceUser\\AppData\\Local', mk('dir', 13n)],
    [canonAliceApp, mk('dir', 14n)],
    [canonAliceExe, mk('file', 15n, { data: desktopExe })],
    [canonAliceRes, mk('dir', 16n)],
    ['C:\\Program Files', mk('dir', 20n)],
    [canonPfApp, mk('dir', 21n)],
    [canonPfRes, mk('dir', 22n)],
    ['C:\\Users\\dev~1', mk('dir', 30n)],
    [canonTildeApp, mk('dir', 31n)],
    [canonTildeRes, mk('dir', 32n)],
    ['C:\\Program Files\\Cindy-Junction', mk('symlink', 40n, { reparse: true })],
    ['C:\\LinkDir', mk('symlink', 41n, { reparse: true })],
    ['C:\\Program Files\\Cindy-Reparse', mk('dir', 42n, { reparse: true })],
    ['D:\\Cindy', mk('dir', 43n, { dev: 2002n })],
    ['C:\\Program Files\\Cindy\\resources-alt', mk('dir', 44n)],
  ]);

  const attachBundle = (resRoot: string, hostRoot: string, baseIno: bigint) => {
    if (!options.omitSourceJson) {
      nodes.set(resRoot + '\\cindy-source.json', mk(options.sourceKind ?? 'file', options.sourceIno ?? (baseIno + 1n), {
        data: sourceBuf,
        nlink: options.sourceNlink ?? 1n,
        dev: options.sourceDev ?? 1001n,
        reparse: options.sourceReparse,
      }));
    }
    if (!options.omitHostDir) {
      nodes.set(hostRoot, mk(options.hostDirKind ?? 'dir', baseIno + 2n, {
        dev: options.hostDirDev ?? 1001n,
        reparse: options.hostDirReparse,
        children: ['SHA256SUMS.json', 'release.json', 'bin'],
      }));
      nodes.set(hostRoot + '\\SHA256SUMS.json', mk('file', baseIno + 3n, { data: sums }));
      if (!options.omitReleaseJson) {
        nodes.set(hostRoot + '\\release.json', mk(options.releaseKind ?? 'file', options.releaseIno ?? (baseIno + 4n), {
          data: releaseBuf,
          nlink: options.releaseNlink ?? 1n,
          dev: options.releaseDev ?? 1001n,
          reparse: options.releaseReparse,
        }));
      }
      nodes.set(hostRoot + '\\bin', mk('dir', baseIno + 5n, { children: ['node.exe', 'host.mjs'] }));
      nodes.set(hostRoot + '\\bin\\node.exe', mk('file', baseIno + 6n, { data: nodeExe }));
      nodes.set(hostRoot + '\\bin\\host.mjs', mk('file', baseIno + 7n, { data: hostMjs }));
    }
  };

  attachBundle(canonAliceRes, canonAliceHost, 100n);
  attachBundle(canonPfRes, canonPfHost, 200n);
  attachBundle(canonTildeRes, canonTildeHost, 300n);

  const prefixRedirects: Array<[RegExp, number, string]> = [
    [/^X:\\/i, 3, 'C:\\Program Files\\'],
    [/^C:\\LinkDir(?=\\|$)/i, 'C:\\LinkDir'.length, canonPfApp],
    [/^C:\\Program Files\\Cindy-Junction(?=\\|$)/i, 'C:\\Program Files\\Cindy-Junction'.length, canonPfApp],
    [/^C:\\Program Files\\Cindy-Reparse(?=\\|$)/i, 'C:\\Program Files\\Cindy-Reparse'.length, canonPfApp],
    [/^D:\\Cindy(?=\\|$)/i, 'D:\\Cindy'.length, canonPfApp],
  ];
  const rewriteRules: Array<[RegExp, string]> = [
    [/^C:\\users(?=\\|$)/i, 'C:\\Users'],
    [/^C:\\Users\\ALICE~1(?=\\|$)/i, 'C:\\Users\\AliceUser'],
    [/^C:\\Users\\AliceUser\\appdata(?=\\|$)/i, 'C:\\Users\\AliceUser\\AppData'],
    [/^C:\\Users\\AliceUser\\AppData\\local(?=\\|$)/i, 'C:\\Users\\AliceUser\\AppData\\Local'],
    [/^C:\\Users\\AliceUser\\AppData\\Local\\cindy(?=\\|$)/i, canonAliceApp],
    [/^C:\\PROGRA~1(?=\\|$)/i, 'C:\\Program Files'],
    [/^C:\\Program Files\\cindy(?=\\|$)/i, canonPfApp],
    [/^C:\\Users\\dev~1\\cindy(?=\\|$)/i, canonTildeApp],
    [/\\cindy\.exe$/i, '\\Cindy.exe'],
    [/\\resources(?=\\|$)/i, '\\resources'],
    [/\\cindy-host(?=\\|$)/i, '\\cindy-host'],
    [/\\cindy-source\.json$/i, '\\cindy-source.json'],
    [/\\SHA256SUMS\.json$/i, '\\SHA256SUMS.json'],
    [/\\release\.json$/i, '\\release.json'],
    [/\\bin(?=\\|$)/i, '\\bin'],
    [/\\node\.exe$/i, '\\node.exe'],
    [/\\host\.mjs$/i, '\\host.mjs'],
  ];

  const aliasToCanon = (p: string): string => {
    let out = /^[a-z]:\\/.test(p) ? p[0]!.toUpperCase() + p.slice(1) : p;
    for (const [pattern, cut, prefix] of prefixRedirects) {
      if (pattern.test(out)) return prefix + out.slice(cut);
    }
    for (const [pattern, replacement] of rewriteRules) {
      out = out.replace(pattern, replacement);
    }
    return out;
  };

  const directCaseLookups: Array<[RegExp, string]> = [
    [/^C:\\LinkDir$/i, 'C:\\LinkDir'],
    [/^C:\\Program Files\\Cindy-Junction$/i, 'C:\\Program Files\\Cindy-Junction'],
    [/^C:\\Program Files\\Cindy-Reparse$/i, 'C:\\Program Files\\Cindy-Reparse'],
    [/^D:\\Cindy$/i, 'D:\\Cindy'],
    [/^X:\\$/i, 'X:\\'],
  ];

  const lstatCounts = new Map<string, number>();
  const readCounts = new Map<string, number>();
  const realpathCounts = new Map<string, number>();

  const lookupEntry = (p: string): SimEntry | undefined => {
    const direct = nodes.get(p);
    if (direct) return direct;
    for (const [pattern, key] of directCaseLookups) {
      if (pattern.test(p)) return nodes.get(key);
    }
    return nodes.get(aliasToCanon(p));
  };

  const io = {
    isReparsePoint(p: string) {
      if (options.reparseOnPath && p === options.reparseOnPath) return true;
      return Boolean(nodes.get(p)?.reparse);
    },
    lstatSync(p: string, statOpts?: { bigint?: boolean; throwIfNoEntry?: boolean }) {
      const entry = lookupEntry(p);
      if (!entry) {
        if (statOpts?.throwIfNoEntry === false) return undefined;
        throw Object.assign(new Error('ENOENT ' + p), { code: 'ENOENT' });
      }
      const nextCount = (lstatCounts.get(p) ?? 0) + 1;
      lstatCounts.set(p, nextCount);
      return makeStat(options.onLstat?.(p, nextCount, entry) ?? entry);
    },
    realpathSync: {
      native(p: string) {
        const resolved = aliasToCanon(p);
        if (!nodes.has(resolved)) throw Object.assign(new Error('ENOENT ' + p), { code: 'ENOENT' });
        const nextCount = (realpathCounts.get(p) ?? 0) + 1;
        realpathCounts.set(p, nextCount);
        return options.onRealpath ? options.onRealpath(p, nextCount, resolved) : resolved;
      },
    },
    readFileSync(p: string) {
      const canon = aliasToCanon(p);
      const nextCount = (readCounts.get(p) ?? 0) + 1;
      readCounts.set(p, nextCount);
      options.onReadFile?.(p, nextCount, nodes);
      const entry = nodes.get(canon);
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
        return (nodes.get(canon)?.children ?? []).map(name => {
          const child = nodes.get(canon + '\\' + name)!;
          return { name, isDirectory: () => child.kind === 'dir', isSymbolicLink: () => child.kind === 'symlink' };
        });
      },
    },
  } as unknown as typeof fs;

  return {
    io,
    nodes,
    commit,
    target,
    pin,
    canonAliceRes,
    canonAliceExe,
    canonPfRes,
    canonPfHost,
    canonTildeRes,
  };
}

describe('readPackagedDesktopExpectedRelease physical path verification (G5 x G4-stage1 P1-2)', () => {
  it('matches coldStartVerifier on Windows 8.3 short names, drive-letter case, directory case, literal tilde, and simulated POSIX aliases', async () => {
    const sim = createWindowsResourcesSim();
    const expected = { version: '2.1.0', commit: sim.commit, region: 'global' as const };
    const aliceAliasRes = 'c:\\users\\ALICE~1\\AppData\\Local\\Cindy\\resources';
    const aliceAliasExe = 'c:\\users\\ALICE~1\\AppData\\Local\\Cindy\\Cindy.exe';

    const verifier = coldStartVerifier(sim.io, sim.pin, {
      ...sim.target,
      resources: aliceAliasRes,
      executable: aliceAliasExe,
      packaged: true,
      custom: false,
      reset: false,
      api: false,
      unused: false,
    });
    expect(verifier).toBeDefined();
    const coldCheck = await verifier!();
    expect(coldCheck.release).toEqual(expected);
    coldCheck();

    const validWindowsAliases: Array<[string, string]> = [
      ['original-P1-2-alice-8.3-lower-drive', aliceAliasRes],
      ['alice-canonical', sim.canonAliceRes],
      ['pf-canonical', sim.canonPfRes],
      ['pf-lowercase-drive', 'c:\\Program Files\\Cindy\\resources'],
      ['pf-dir-case-variant', 'C:\\Program Files\\cindy\\Resources'],
      ['pf-8.3-progra~1', 'C:\\PROGRA~1\\Cindy\\resources'],
      ['pf-mixed-drive-8.3-case', 'c:\\PROGRA~1\\cindy\\Resources'],
      ['literal-tilde-canonical', sim.canonTildeRes],
      ['literal-tilde-lower-drive', 'c:\\Users\\dev~1\\cindy\\Resources'],
    ];
    for (const [label, resPath] of validWindowsAliases) {
      expect(readPackagedDesktopExpectedRelease(sim.io, resPath, '2.1.0', 'global', 'win32'), label).toEqual(expected);
    }
  });

  it('accepts simulated Windows POSIX 8.3 alias on platform=win32 where unpatched readReleaseFile threw PH-VERIFY', () => {
    const commit = '2'.repeat(40);
    withTempDir('p1-2-sim-posix-', posixRoot => {
      const canonPosixRes = path.join(posixRoot, 'Resources');
      writePosixResourcesBundle(canonPosixRes, '2.1.0', commit, 'global');
      const aliasPosixRes = path.join(posixRoot, 'RES~1');
      const posixAliasIo = createPosixAliasIo(aliasPosixRes, canonPosixRes);
      expect(readPackagedDesktopExpectedRelease(posixAliasIo, aliasPosixRes, '2.1.0', 'global', 'win32')).toEqual({
        version: '2.1.0',
        commit,
        region: 'global',
      });
    });
  }, 25_000);

  it('preserves null when cindy-host or release.json is absent on verified resources while keeping all release, commit, region, size and signing checks strict', () => {
    for (const absentOpts of [{ omitHostDir: true }, { omitReleaseJson: true }] as SimOptions[]) {
      const sim = createWindowsResourcesSim(absentOpts);
      expect(readPackagedDesktopExpectedRelease(sim.io, 'c:\\PROGRA~1\\cindy\\resources', '2.1.0', 'global', 'win32')).toBeNull();
    }

    const strictChecks: Array<{
      label: string;
      opts?: SimOptions;
      resPath?: string;
      version?: string;
      region?: 'global' | 'cn';
    }> = [
      { label: 'symlink cindy-host must fail closed', opts: { hostDirKind: 'symlink', omitReleaseJson: true } },
      { label: 'reparse cindy-host must fail closed', opts: { hostDirReparse: true, omitReleaseJson: true } },
      { label: 'missing cindy-source.json', opts: { omitSourceJson: true } },
      { label: 'version mismatch', resPath: WIN_PF_ALIAS, version: '2.1.1' },
      { label: 'region mismatch', resPath: WIN_PF_ALIAS, region: 'cn' },
      { label: 'sourceCommit mismatch', opts: { sourceCommit: '3'.repeat(40) } },
      { label: 'non-string sourceCommit', opts: { sourceCommit: 12345 } },
      { label: 'forbidden environment field', opts: { releaseOverride: { version: '2.1.0', commit: '2'.repeat(40), region: 'global', environment: 'prod' } } },
      { label: 'malformed JSON', opts: { releaseRawBytes: Buffer.from('{not-json', 'utf8') } },
      { label: 'oversized cindy-source.json', opts: { sourceRawBytes: Buffer.alloc(1024 * 1024 + 8, 0x20) } },
    ];
    for (const c of strictChecks) {
      const sim = createWindowsResourcesSim(c.opts);
      expectVerifyFailure(
        () => readPackagedDesktopExpectedRelease(sim.io, c.resPath ?? sim.canonPfRes, c.version ?? '2.1.0', c.region ?? 'global', 'win32'),
        c.label,
      );
    }
  });

  it('rejects reparse points, junctions, symlinks, hardlinks, zero-ino, subst, cross-volume, UNC, extended, ADS and malformed Windows paths', () => {
    const sim = createWindowsResourcesSim();
    const rejectedPaths = [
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
      'C:\\Program Files\\Cindy\\missing-resources',
    ];
    for (const badPath of rejectedPaths) {
      expectVerifyFailure(() => readPackagedDesktopExpectedRelease(sim.io, badPath, '2.1.0', 'global', 'win32'), badPath);
    }

    const badVariants: Array<[string, SimOptions]> = [
      ['reparse-ancestor', { reparseOnPath: 'C:\\Program Files\\Cindy' }],
      ['source-symlink', { sourceKind: 'symlink' }],
      ['source-hardlink', { sourceNlink: 2n }],
      ['source-zero-ino', { sourceIno: 0n }],
      ['source-reparse', { sourceReparse: true }],
      ['release-symlink', { releaseKind: 'symlink' }],
      ['release-hardlink', { releaseNlink: 2n }],
      ['release-zero-ino', { releaseIno: 0n }],
      ['release-reparse', { releaseReparse: true }],
    ];
    for (const [label, opts] of badVariants) {
      const variant = createWindowsResourcesSim(opts);
      expectVerifyFailure(() => readPackagedDesktopExpectedRelease(variant.io, WIN_PF_ALIAS, '2.1.0', 'global', 'win32'), label);
    }
  });

  it('rejects TOCTOU directory swap, file replacement, and same-case different-physical-entity substitution', () => {
    const mutateOnRead = (suffix: string, nodeKey: string, patch: (cur: SimEntry) => SimEntry): SimOptions => ({
      onReadFile(targetPath, _count, nodes) {
        if (targetPath.endsWith(suffix)) {
          const cur = nodes.get(nodeKey)!;
          nodes.set(nodeKey, patch(cur));
        }
      },
    });
    const mutateOnLstat = (matchPath: string, predicate: (count: number) => boolean, patch: (e: SimEntry) => SimEntry, extra: SimOptions = {}): SimOptions => ({
      ...extra,
      onLstat(targetPath, count, entry) {
        return targetPath === matchPath && predicate(count) ? patch(entry) : undefined;
      },
    });

    let savedSourceEntry: SimEntry | undefined;
    const toctouCases: Array<[string, string, SimOptions]> = [
      ['resources directory swap during read', WIN_PF_ALIAS, mutateOnRead('cindy-source.json', WIN_PF_RES, cur => ({ ...cur, ino: cur.ino + 5000n }))],
      ['cindy-host directory swap during read', WIN_PF_ALIAS, mutateOnRead('release.json', WIN_PF_HOST, cur => ({ ...cur, birthtimeNs: cur.birthtimeNs + 1n }))],
      ['resources swap while probing absent release.json', WIN_PF_RES, mutateOnLstat(WIN_PF_RES, c => c >= 3, e => ({ ...e, ino: e.ino + 777n }), { omitReleaseJson: true })],
      ['resources canonical target redirect mid-call', WIN_PF_ALIAS, {
        onRealpath(targetPath, count, resolved) {
          return targetPath === WIN_PF_ALIAS && count >= 3 ? 'C:\\Program Files\\Cindy\\resources-alt' : resolved;
        },
      }],
      ['cindy-source.json replacement mid-read', WIN_PF_RES, mutateOnRead('cindy-source.json', WIN_PF_RES + '\\cindy-source.json', cur => ({ ...cur, ino: cur.ino + 999n }))],
      ['release.json mtime/replacement mid-read', WIN_PF_RES, mutateOnRead('release.json', WIN_PF_HOST + '\\release.json', cur => ({ ...cur, mtimeNs: cur.mtimeNs + 1n }))],
      ['same case resources path resolving to different physical entity', WIN_PF_RES, mutateOnLstat(WIN_PF_RES, c => c === 2, e => ({ ...e, ino: e.ino + 1234n }))],
      ['same case cindy-host mounted on different volume', WIN_PF_RES, { hostDirDev: 2002n }],
      ['same case cindy-source.json on different volume', WIN_PF_RES, { sourceDev: 2002n }],
      ['same case release.json resolving to different physical entity', WIN_PF_RES, mutateOnLstat(WIN_PF_HOST + '\\release.json', c => c === 2, e => ({ ...e, birthtimeNs: e.birthtimeNs + 50n }))],
      ['alias and canonical resolving to different physical entities', WIN_PF_ALIAS, mutateOnLstat(WIN_PF_ALIAS, () => true, e => ({ ...e, ino: e.ino + 4321n }))],
      ['transient cindy-source.json replacement caught immediately after read', WIN_PF_RES, {
        onReadFile(targetPath, _count, nodes) {
          const key = WIN_PF_RES + '\\cindy-source.json';
          if (targetPath === key) {
            savedSourceEntry = nodes.get(key)!;
            nodes.set(key, { ...savedSourceEntry, ino: savedSourceEntry.ino + 333n });
          } else if (targetPath.endsWith('release.json') && savedSourceEntry) {
            nodes.set(key, savedSourceEntry);
          }
        },
      }],
    ];
    for (const [label, resPath, opts] of toctouCases) {
      const sim = createWindowsResourcesSim(opts);
      expectVerifyFailure(() => readPackagedDesktopExpectedRelease(sim.io, resPath, '2.1.0', 'global', 'win32'), label);
    }
  });

  it('preserves strict non-Windows (darwin and linux) behavior including alias rejection and same-case entity checks', () => {
    const commit = '4'.repeat(40);
    withTempDir('p1-2-posix-', root => {
      const resources = path.join(root, 'Resources');
      const { hostDir } = writePosixResourcesBundle(resources, '2.2.0', commit, 'cn');
      const emptyResources = path.join(root, 'EmptyResources');
      fs.mkdirSync(emptyResources, { recursive: true });

      for (const nonWin of ['darwin', 'linux'] as const) {
        expect(readPackagedDesktopExpectedRelease(fs, resources, '2.2.0', 'cn', nonWin)).toEqual({
          version: '2.2.0',
          commit,
          region: 'cn',
        });

        for (const [aliasName, reason] of [['RES~1', 'POSIX alias'], ['resources', 'case alias']] as const) {
          const aliasRes = path.join(root, aliasName);
          expectVerifyFailure(
            () => readPackagedDesktopExpectedRelease(createPosixAliasIo(aliasRes, resources), aliasRes, '2.2.0', 'cn', nonWin),
            `${nonWin} must reject ${reason}`,
          );
        }

        let hostDirLstatCount = 0;
        const sameCaseDiffDevIo = {
          ...fs,
          lstatSync: (p: string, o?: unknown) => {
            const st = fs.lstatSync(p, o as never) as unknown as BigIntStats | undefined;
            if (p === hostDir && st) {
              hostDirLstatCount += 1;
              return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
                dev: st.dev + 99n,
                isDirectory: () => true,
                isFile: () => false,
                isSymbolicLink: () => false,
              });
            }
            return st;
          },
        } as unknown as typeof fs;
        expectVerifyFailure(
          () => readPackagedDesktopExpectedRelease(sameCaseDiffDevIo, resources, '2.2.0', 'cn', nonWin),
          `${nonWin} must reject same-case cross-device cindy-host`,
        );
        expect(hostDirLstatCount).toBeGreaterThan(0);

        const winSim = createWindowsResourcesSim();
        expectVerifyFailure(
          () => readPackagedDesktopExpectedRelease(winSim.io, 'c:\\Program Files\\Cindy\\resources', '2.1.0', 'global', nonWin),
          `${nonWin} must reject Windows drive alias`,
        );
        expect(readPackagedDesktopExpectedRelease(fs, emptyResources, '2.2.0', 'cn', nonWin)).toBeNull();
      }
    });
  }, 25_000);

  it('enforces real host filesystem symlinks, hardlinks, directory swap and file replacement TOCTOU', () => {
    const commit = '5'.repeat(40);
    withTempDir('p1-2-realfs-', root => {
      const resources = path.join(root, 'Resources');
      const { sourceFile, releaseFile } = writePosixResourcesBundle(resources, '2.3.0', commit, 'global');

      expect(readPackagedDesktopExpectedRelease(fs, resources, '2.3.0', 'global')).toEqual({
        version: '2.3.0',
        commit,
        region: 'global',
      });

      const linkResources = path.join(root, 'ResourcesLink');
      fs.symlinkSync(resources, linkResources, 'dir');
      expectVerifyFailure(() => readPackagedDesktopExpectedRelease(fs, linkResources, '2.3.0', 'global'), 'real symlink resources');

      const emptyDir = path.join(root, 'EmptyTarget');
      fs.mkdirSync(emptyDir);
      const resWithLinkHost = path.join(root, 'ResLinkHost');
      fs.mkdirSync(resWithLinkHost);
      fs.symlinkSync(emptyDir, path.join(resWithLinkHost, 'cindy-host'), 'dir');
      expectVerifyFailure(() => readPackagedDesktopExpectedRelease(fs, resWithLinkHost, '2.3.0', 'global'), 'real symlink cindy-host pointing to empty dir');

      for (const [targetFile, copyName, label] of [
        [releaseFile, 'release-hardlink.json', 'real hardlinked release.json'],
        [sourceFile, 'source-hardlink.json', 'real hardlinked cindy-source.json'],
      ] as const) {
        const hardlinkCopy = path.join(root, copyName);
        fs.linkSync(targetFile, hardlinkCopy);
        expectVerifyFailure(() => readPackagedDesktopExpectedRelease(fs, resources, '2.3.0', 'global'), label);
        fs.unlinkSync(hardlinkCopy);
      }

      const fileSwap = createReadSwapIo(sourceFile, () => {
        const replacement = path.join(root, 'replacement-source.json');
        fs.writeFileSync(replacement, JSON.stringify({ sourceCommit: commit }));
        fs.renameSync(replacement, sourceFile);
      });
      expectVerifyFailure(() => readPackagedDesktopExpectedRelease(fileSwap.io, resources, '2.3.0', 'global'), 'real atomic file replacement during read');
      expect(fileSwap.wasSwapped()).toBe(true);

      const altResources = path.join(root, 'AltResources');
      writePosixResourcesBundle(altResources, '2.3.0', commit, 'global');
      const parked = path.join(root, 'ParkedResources');
      const dirSwap = createReadSwapIo(sourceFile, () => {
        fs.renameSync(resources, parked);
        fs.renameSync(altResources, resources);
      });
      expectVerifyFailure(() => readPackagedDesktopExpectedRelease(dirSwap.io, resources, '2.3.0', 'global'), 'real directory swap with identical path and casing during read');
      expect(dirSwap.wasSwapped()).toBe(true);
    });
  }, 25_000);
});
