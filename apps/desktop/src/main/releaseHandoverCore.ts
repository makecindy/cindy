import { admissionDiagnosticCode } from '@cindy/maker-core/handover-error';
import type { StartupDiagnostic } from './profileStartupDiagnostics.js';
import { createHash } from 'node:crypto';
import fs, { type BigIntStats } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  resolveVerifiedWindowsPhysicalPath,
  sameVerifiedWindowsPhysicalPath,
} from './windowsPhysicalPathCore.js';
import {
  createVerifyPool,
  defaultVerifyThreads,
  minThreadedEntries,
  VerifyThreadFailure,
  type VerifyFsKind,
  type VerifyJob,
  type VerifyPool,
  type VerifyThreadsOption,
} from './releaseVerifyPool.js';

type Files = typeof fs;
type RealFsKind = 'fs' | 'original-fs';
export type ReleaseTarget = { platform: string; arch: string; version: string; region: string; embedded?: boolean };
export type ReleasePin = { sha256: string; commit: string; modules: string };

const SMALL_FILE_BYTES = 512 * 1024;
const CHUNK_READ_BYTES = 512 * 1024;
const YIELD_EVERY_FILES = 256;
const YIELD_EVERY_BYTES = 32 * 1024 * 1024;
const RECHECK_LIMIT_BYTES = 512n * 1024n * 1024n;

function pathModuleFor(platform: string, sample: string) {
  return platform === 'win32' && /^[A-Za-z]:\\/.test(sample) ? path.win32 : path;
}

function asNodePlatform(platform: string): NodeJS.Platform {
  if (platform === 'darwin' || platform === 'linux' || platform === 'win32') return platform;
  throw new Error('Invalid managed Host release');
}

function requireRelease(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid managed Host release');
}

const DESKTOP_OWNED_FILES = ['bin/electron-codec.cjs'];
export const embeddedHostExclusions = (platform: string) => platform === 'darwin' ? DESKTOP_OWNED_FILES : [];

const TREE_OBSERVER = 'resources/native/cindy-tree-observer';
const TREE_OBSERVER_CPU: Record<string, { macho: number; elf: number }> = {
  arm64: { macho: 0x0100000c, elf: 0xb7 },
  x64: { macho: 0x01000007, elf: 0x3e },
};

function requireObserver(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid managed Host release: tree observer');
}

export function treeObserverHeaderMatches(header: Uint8Array, platform: string, arch: string) {
  const cpu = TREE_OBSERVER_CPU[arch];
  const view = Buffer.from(header.buffer, header.byteOffset, header.byteLength);
  if (!cpu) return false;
  if (platform === 'darwin') {
    return view.length >= 32 && view.readUInt32LE(0) === 0xfeedfacf && view.readUInt32LE(12) === 2 &&
      view.readUInt32LE(4) === cpu.macho;
  }
  return platform === 'linux' && view.length >= 64 && view.readUInt32BE(0) === 0x7f454c46 &&
    view[4] === 2 && view[5] === 1 && [2, 3].includes(view.readUInt16LE(16)) && view.readUInt16LE(18) === cpu.elf;
}

function identityWithoutChangeTime(s: BigIntStats): string {
  return [s.dev, s.ino, s.size, s.mtimeNs, s.mode, s.nlink].join('/');
}

function statIdentity(s: BigIntStats): string {
  return `${identityWithoutChangeTime(s)}/${s.ctimeNs}`;
}

function onlyChangeTimeDiffers(s: BigIntStats, id: string): boolean {
  return s.isFile() && identityWithoutChangeTime(s) === id.slice(0, id.lastIndexOf('/'));
}

function isReparse(io: Files, targetPath: string): boolean {
  const checker = (io as Files & { isReparsePoint?: (p: string) => boolean }).isReparsePoint;
  return checker?.(targetPath) === true;
}

function regular(io: Files, file: string) {
  requireRelease(!isReparse(io, file));
  const stat = io.lstatSync(file, { bigint: true });
  requireRelease(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n && io.realpathSync.native(file) === file);
  return stat;
}

export function readReleaseFile(io: Files, file: string, limit = 1024 * 1024) {
  requireRelease(regular(io, file).size <= BigInt(limit));
  return io.readFileSync(file);
}

function requireSameContent(io: Files, file: string, stat: BigIntStats, expected: string) {
  const fd = io.openSync(file, io.constants.O_RDONLY | (io.constants.O_NOFOLLOW ?? 0) | (io.constants.O_NONBLOCK ?? 0));
  const hash = createHash('sha256');
  try {
    assertSameFileStat(io.fstatSync(fd, { bigint: true }), stat, true);
    const chunk = Buffer.allocUnsafe(CHUNK_READ_BYTES);
    for (let size = io.readSync(fd, chunk); size > 0; size = io.readSync(fd, chunk)) hash.update(chunk.subarray(0, size));
  } finally {
    io.closeSync(fd);
  }
  requireRelease(hash.digest('hex') === expected);
  requireRelease(statIdentity(io.lstatSync(file, { bigint: true })) === statIdentity(stat));
}

function captureFiles(io: Files, recheckLimitBytes = RECHECK_LIMIT_BYTES) {
  const files = new Map<string, { id: string; expected?: string }>();
  return {
    remember(file: string) { files.set(file, { id: statIdentity(io.lstatSync(file, { bigint: true })) }); },
    rememberStat(file: string, stat: BigIntStats) { files.set(file, { id: statIdentity(stat) }); },
    rememberContent(file: string, id: string, expected: string) { files.set(file, { id, expected }); },
    check() {
      let recheckBytes = 0n;
      for (const [file, known] of files) {
        const stat = io.lstatSync(file, { bigint: true });
        if (statIdentity(stat) === known.id) continue;
        requireRelease(known.expected !== undefined && onlyChangeTimeDiffers(stat, known.id));
        recheckBytes += stat.size;
        requireRelease(recheckBytes <= recheckLimitBytes);
        requireSameContent(io, file, stat, known.expected);
        known.id = statIdentity(stat);
      }
    },
  };
}

export function checksumPin(io: Files, root: string) {
  const bytes = readReleaseFile(io, path.join(root, 'SHA256SUMS.json'), 32 * 1024 * 1024);
  return createHash('sha256').update(bytes).digest('hex');
}

function tryLoadOriginalFs(): unknown {
  const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof getBuiltin === 'function') {
    const builtin = getBuiltin('original-fs');
    if (builtin) return builtin;
  }
  if (typeof process.versions.electron === 'string') {
    try {
      const moduleName = 'original-fs';
      const loader = typeof require === 'function' ? require : createRequire(import.meta.url);
      return loader(moduleName);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function loadRealFs(kind: RealFsKind): Files | null {
  if (kind === 'fs') return fs;
  return (tryLoadOriginalFs() as Files | undefined) ?? null;
}

function detectRealFsKind(io: Files): RealFsKind | null {
  if (io === fs) return 'fs';
  const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof getBuiltin === 'function' && io === getBuiltin('node:fs')) return 'fs';
  const originalFs = tryLoadOriginalFs();
  if (originalFs && io === originalFs) return 'original-fs';
  return null;
}

export type RegularReleaseFileInput = {
  file: string;
  name: string;
  expected: string;
  isObserver: boolean;
};

export type RegularReleaseFilePolicy = {
  platform: string;
  nodeName: string;
  rootDev: bigint;
  useRealFsPath: boolean;
};

export type RegularReleaseFileBuffers = {
  reusable: Buffer;
};

export type VerifiedFileRecord = { id: string; header: Uint8Array | null; size: bigint };

export function createVerifyBuffers(): RegularReleaseFileBuffers {
  return { reusable: Buffer.allocUnsafe(Math.max(SMALL_FILE_BYTES + 1, CHUNK_READ_BYTES)) };
}

function assertFileEntryChecks(
  stat: BigIntStats,
  item: RegularReleaseFileInput,
  policy: RegularReleaseFilePolicy,
): void {
  requireRelease(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n);
  if (item.name === policy.nodeName || item.name === 'bin/host.mjs') {
    requireRelease(stat.size > 0n);
  }
  if (item.name === policy.nodeName && policy.platform !== 'win32') {
    requireRelease((stat.mode & 0o111n) !== 0n);
  }
  if (item.isObserver) {
    requireObserver(
      (stat.mode & 0o111n) !== 0n
      && (stat.mode & 0o022n) === 0n
      && stat.dev === policy.rootDev,
    );
  }
}

function assertSameFileStat(a: BigIntStats, b: BigIntStats, maskWinExecBits: boolean): void {
  const modeMatches = maskWinExecBits && process.platform === 'win32'
    ? (a.mode & ~0o111n) === (b.mode & ~0o111n)
    : a.mode === b.mode;
  requireRelease(
    a.isFile()
    && !a.isSymbolicLink()
    && a.nlink === 1n
    && a.dev === b.dev
    && a.ino === b.ino
    && a.size === b.size
    && a.mtimeNs === b.mtimeNs
    && a.ctimeNs === b.ctimeNs
    && modeMatches,
  );
}

function finalizeRegularFileVerification(
  io: Files,
  item: RegularReleaseFileInput,
  policy: RegularReleaseFilePolicy,
  before: BigIntStats | null,
  readStat: BigIntStats,
  digest: string,
  header: Uint8Array | null,
): VerifiedFileRecord {
  let finalStat = readStat;
  if (before) {
    const after = policy.useRealFsPath
      ? io.lstatSync(item.file, { bigint: true })
      : regular(io, item.file);
    assertSameFileStat(after, before, false);
    finalStat = after;
  }
  requireRelease(digest === item.expected);
  return { id: statIdentity(finalStat), header, size: finalStat.size };
}

export async function verifyRegularReleaseFile(
  io: Files,
  item: RegularReleaseFileInput,
  policy: RegularReleaseFilePolicy,
  buffers: RegularReleaseFileBuffers,
  afterChunk?: (bytesRead: number) => Promise<void>,
): Promise<VerifiedFileRecord> {
  const hasFdOps = policy.useRealFsPath
    && typeof io.openSync === 'function'
    && typeof io.fstatSync === 'function'
    && typeof io.readSync === 'function'
    && typeof io.closeSync === 'function';
  const hasNoFollow = Boolean(hasFdOps && process.platform !== 'win32' && io.constants?.O_NOFOLLOW);

  let before: BigIntStats | null = null;
  if (!hasNoFollow) {
    before = policy.useRealFsPath
      ? io.lstatSync(item.file, { bigint: true })
      : regular(io, item.file);
    assertFileEntryChecks(before, item, policy);
  }

  const hash = createHash('sha256');
  let header: Buffer | null = null;
  let readStat: BigIntStats;

  if (hasFdOps) {
    const openFlags = io.constants.O_RDONLY
      | (hasNoFollow ? io.constants.O_NOFOLLOW : 0)
      | (hasNoFollow && io.constants.O_NONBLOCK ? io.constants.O_NONBLOCK : 0);
    const fd = io.openSync(item.file, openFlags);
    try {
      readStat = io.fstatSync(fd, { bigint: true });
      if (before) {
        assertSameFileStat(readStat, before, true);
      } else {
        assertFileEntryChecks(readStat, item, policy);
      }
      if (readStat.size === 0n) {
        if (item.isObserver) header = Buffer.alloc(0);
      } else if (readStat.size <= BigInt(SMALL_FILE_BYTES)) {
        const size = Number(readStat.size);
        let offset = io.readSync(fd, buffers.reusable, 0, size + 1, 0);
        if (offset < size) {
          while (offset < size) {
            const bytesRead = io.readSync(fd, buffers.reusable, offset, size + 1 - offset, offset);
            if (bytesRead === 0) break;
            offset += bytesRead;
          }
        }
        requireRelease(offset === size);
        const view = buffers.reusable.subarray(0, offset);
        if (item.isObserver) header = Buffer.from(view.subarray(0, Math.min(64, view.length)));
        hash.update(view);
      } else {
        let total = 0n;
        for (;;) {
          const bytesRead = io.readSync(fd, buffers.reusable, 0, CHUNK_READ_BYTES, null);
          if (bytesRead === 0) break;
          if (item.isObserver && header === null) {
            header = Buffer.from(buffers.reusable.subarray(0, Math.min(64, bytesRead)));
          }
          hash.update(buffers.reusable.subarray(0, bytesRead));
          total += BigInt(bytesRead);
          if (afterChunk) await afterChunk(bytesRead);
        }
        requireRelease(total === readStat.size);
      }
    } finally {
      io.closeSync(fd);
    }
  } else {
    readStat = before!;
    const data = io.readFileSync(item.file);
    requireRelease(BigInt(data.length) === readStat.size);
    if (item.isObserver) header = data.subarray(0, Math.min(64, data.length));
    hash.update(data);
  }

  return finalizeRegularFileVerification(io, item, policy, before, readStat, hash.digest('hex'), header);
}

type ManagedPackageCheck = 'managed-host-package' | 'managed-host-directory' | 'managed-checksum-manifest' |
  'managed-package-files' | 'managed-tree-observer' | 'managed-release-metadata';

export async function verifyHostRelease(io: Files, root: string, target: ReleaseTarget, pin: ReleasePin,
  checking?: (check: ManagedPackageCheck) => void, diagnostic?: StartupDiagnostic, threads?: VerifyThreadsOption,
  recheckLimitBytes?: bigint) {
  if (threads && threads.workers >= 2) {
    try {
      return await verifyHostReleaseOnce(io, root, target, pin, checking, diagnostic, threads, recheckLimitBytes);
    } catch (error) {
      if (!(error instanceof VerifyThreadFailure)) throw error;
      threads.onMode?.('fallback');
    }
  }
  return verifyHostReleaseOnce(io, root, target, pin, checking, diagnostic, undefined, recheckLimitBytes);
}

async function verifyHostReleaseOnce(io: Files, root: string, target: ReleaseTarget, pin: ReleasePin,
  checking: ((check: ManagedPackageCheck) => void) | undefined, diagnostic: StartupDiagnostic | undefined,
  threads: VerifyThreadsOption | undefined, recheckLimitBytes: bigint | undefined) {
  const { platform, arch, version, region } = target;
  requireRelease(['darwin', 'linux', 'win32'].includes(platform) && ['arm64', 'x64'].includes(arch) &&
    ['global', 'cn'].includes(region) && /^\d+\.\d+\.\d+$/.test(version) && version !== '0.0.0' &&
    /^[a-f0-9]{40}$/.test(pin.commit) && /^[1-9]\d*$/.test(pin.modules));
  checking?.('managed-host-directory');
  let canonicalRoot: string;
  try {
    canonicalRoot = resolveVerifiedWindowsPhysicalPath(io, root, {
      kind: 'directory',
      platform: asNodePlatform(platform),
    }).canonical;
  } catch (error) {
    diagnostic?.('managed-host-directory', admissionDiagnosticCode(error));
    throw new Error('Invalid managed Host release');
  }
  const pathApi = pathModuleFor(platform, canonicalRoot);
  const files = captureFiles(io, recheckLimitBytes);
  const rootStat = io.lstatSync(canonicalRoot, { bigint: true });
  files.rememberStat(canonicalRoot, rootStat);
  checking?.('managed-checksum-manifest');
  const manifestPath = pathApi.join(canonicalRoot, 'SHA256SUMS.json');
  files.remember(manifestPath);
  const bytes = readReleaseFile(io, manifestPath, 32 * 1024 * 1024);
  requireRelease(createHash('sha256').update(bytes).digest('hex') === pin.sha256);
  const entries = JSON.parse(bytes.toString('utf8'));
  requireRelease(entries && typeof entries === 'object' && !Array.isArray(entries));
  const remaining = new Map(Object.entries(entries));
  if (target.embedded) for (const name of embeddedHostExclusions(platform)) remaining.delete(name);
  const node = platform === 'win32' ? 'bin/node.exe' : 'bin/node';
  for (const name of [node, 'bin/host.mjs', 'release.json']) requireRelease(remaining.has(name));
  const observes = platform === 'darwin' || platform === 'linux';
  checking?.('managed-package-files');
  const rootDev = rootStat.dev;
  let observerSeen = false;

  const verifyObserverPostRead = (file: string, header: Uint8Array | null) => {
    requireObserver(header && treeObserverHeaderMatches(header, platform, arch));
    try {
      io.accessSync(file, io.constants.X_OK);
    } catch (error) {
      diagnostic?.('managed-tree-observer', admissionDiagnosticCode(error));
      requireObserver(false);
    }
    observerSeen = true;
  };

  const verifySymlink = (file: string, name: string) => {
    const stat = io.lstatSync(file, { bigint: true });
    requireRelease(stat.isSymbolicLink());
    files.rememberStat(file, stat);
    const link = io.readlinkSync(file);
    requireRelease(platform === 'darwin' && /^resources\/(chromium|credential-runtime)\//.test(name) &&
      !pathApi.isAbsolute(link) && io.realpathSync.native(file).startsWith(canonicalRoot + pathApi.sep));
    const expected = remaining.get(name);
    requireRelease(typeof expected === 'string' && createHash('sha256').update('link\0' + link).digest('hex') === expected);
    remaining.delete(name);
  };

  const realFsKind = detectRealFsKind(io);
  const useThreads = Boolean(threads && realFsKind && Object.keys(entries).length >= minThreadedEntries(threads));
  if (threads && !useThreads) threads.onMode?.('single');
  const verifyBuffers = createVerifyBuffers();
  const verifyPolicy: RegularReleaseFilePolicy = {
    platform,
    nodeName: node,
    rootDev,
    useRealFsPath: Boolean(realFsKind),
  };

  let filesSinceYield = 0;
  let bytesSinceYield = 0n;
  async function yieldToMainThread() {
    await new Promise<void>((resolve) => setImmediate(resolve));
    filesSinceYield = 0;
    bytesSinceYield = 0n;
  }

  async function noteChunkBytes(bytesRead: number) {
    bytesSinceYield += BigInt(bytesRead);
    if (bytesSinceYield >= BigInt(YIELD_EVERY_BYTES)) await yieldToMainThread();
  }

  let pool: VerifyPool | undefined;
  const dispatched: Array<{ file: string; expected: string; observer: boolean }> = [];

  async function visit(dir: string, relPrefix: string) {
    const items = realFsKind
      ? io.readdirSync(dir, { withFileTypes: true })
      : await io.promises.readdir(dir, { withFileTypes: true });
    for (const item of items) {
      const file = pathApi.join(dir, item.name);
      const name = relPrefix ? `${relPrefix}/${item.name}` : item.name;
      if (name === 'SHA256SUMS.json') continue;
      let isDir = item.isDirectory();
      let isLink = item.isSymbolicLink();
      if (!isDir && !isLink && typeof item.isFile === 'function' && !item.isFile()) {
        const probe = io.lstatSync(file, { bigint: true });
        isDir = probe.isDirectory();
        isLink = probe.isSymbolicLink();
      }
      if (isDir) {
        requireRelease(!isReparse(io, file));
        if (!realFsKind || platform === 'win32' || process.platform === 'win32') {
          requireRelease(io.realpathSync.native(file) === file);
        }
        const stat = io.lstatSync(file, { bigint: true });
        requireRelease(stat.isDirectory() && !stat.isSymbolicLink());
        files.rememberStat(file, stat);
        await visit(file, name);
        continue;
      }
      if (isLink) {
        verifySymlink(file, name);
        continue;
      }
      const expected = remaining.get(name);
      requireRelease(typeof expected === 'string');
      remaining.delete(name);
      const observer = observes && name === TREE_OBSERVER;
      if (pool) {
        const job: VerifyJob = { index: dispatched.length, file, name, expected, isObserver: observer };
        dispatched.push({ file, expected, observer });
        const room = pool.add(job);
        filesSinceYield += 1;
        if (room) await room;
        if (filesSinceYield >= YIELD_EVERY_FILES) await yieldToMainThread();
        continue;
      }
      const { id, header, size } = await verifyRegularReleaseFile(
        io,
        { file, name, expected, isObserver: observer },
        verifyPolicy,
        verifyBuffers,
        noteChunkBytes,
      );
      files.rememberContent(file, id, expected);
      if (observer) verifyObserverPostRead(file, header);
      filesSinceYield += 1;
      if (size <= BigInt(SMALL_FILE_BYTES)) bytesSinceYield += size;
      if (filesSinceYield >= YIELD_EVERY_FILES || bytesSinceYield >= BigInt(YIELD_EVERY_BYTES)) {
        await yieldToMainThread();
      }
    }
  }
  if (useThreads && threads && realFsKind) {
    pool = createVerifyPool({
      workers: threads.workers,
      launcher: threads.launcher,
      init: { fsKind: realFsKind satisfies VerifyFsKind, platform, nodeName: node, rootDev },
      ...(threads.stallMs !== undefined ? { stallMs: threads.stallMs } : {}),
    });
  }
  try {
    await visit(canonicalRoot, '');
    if (pool) {
      const results = await pool.finish();
      requireRelease(results.length === dispatched.length);
      for (const [index, result] of results.entries()) {
        const { file, expected, observer } = dispatched[index]!;
        files.rememberContent(file, result.id, expected);
        if (observer) verifyObserverPostRead(file, result.header);
      }
      threads?.onMode?.('threaded');
    }
  } finally {
    if (pool) await pool.abort();
  }
  checking?.('managed-tree-observer');
  requireObserver(!observes || observerSeen);
  checking?.('managed-checksum-manifest');
  requireRelease(!remaining.size && createHash('sha256').update(readReleaseFile(io, manifestPath, 32 * 1024 * 1024)).digest('hex') === pin.sha256);
  checking?.('managed-release-metadata');
  const raw = readReleaseFile(io, pathApi.join(canonicalRoot, 'release.json'));
  requireRelease(createHash('sha256').update(raw).digest('hex') === entries['release.json']);
  const release = JSON.parse(raw.toString('utf8'));
  requireRelease(release.version === version && release.platform === platform && release.arch === arch &&
    release.region === region && !('environment' in release) && release.modules === pin.modules &&
    release.commit === pin.commit && typeof release.runId === 'string' && /^[1-9]\d*$/.test(release.runId));
  checking?.('managed-package-files');
  files.check();
  return files.check;
}

type Launch = ReleaseTarget & {
  resources: string; executable: string; packaged: boolean; custom: boolean;
  reset: boolean; api: boolean; unused: boolean; result?: string; verifyWorker?: string;
};

export function coldStartVerifier(io: Files, pin: ReleasePin | null, launch: Launch, diagnostic?: StartupDiagnostic) {
  if (!pin || !launch.packaged || launch.custom || launch.reset || launch.api ||
      launch.region === 'dev' || (launch.unused && !launch.result)) return;
  return async () => {
    const { resources, platform, executable } = launch;
    const nodePlatform = asNodePlatform(platform);
    const name = platform === 'darwin' ? 'MacOS/Cindy' : platform === 'win32' ? 'Cindy.exe' : 'Cindy';
    let canonicalResources: string;
    let canonicalExecutable: string;
    let pathApi: typeof path;
    try {
      canonicalResources = resolveVerifiedWindowsPhysicalPath(io, resources, {
        kind: 'directory',
        platform: nodePlatform,
      }).canonical;
      pathApi = pathModuleFor(platform, canonicalResources);
      const expectedExecutable = pathApi.join(pathApi.dirname(canonicalResources), name);
      const verifiedExe = sameVerifiedWindowsPhysicalPath(io, executable, expectedExecutable, {
        kind: 'file',
        platform: nodePlatform,
      });
      requireRelease(verifiedExe.stat.size > 0n);
      canonicalExecutable = verifiedExe.canonical;
    } catch (error) {
      diagnostic?.('managed-executable', admissionDiagnosticCode(error));
      throw new Error('Invalid managed Host release');
    }
    let check: Parameters<StartupDiagnostic>[0] = 'managed-source-metadata';
    try {
      const files = captureFiles(io);
      files.remember(canonicalExecutable);
      files.remember(pathApi.join(canonicalResources, 'cindy-source.json'));
      const source = readReleaseFile(io, pathApi.join(canonicalResources, 'cindy-source.json'));
      requireRelease(JSON.parse(source.toString('utf8')).sourceCommit === pin.commit);
      check = 'managed-host-package';
      const checkHost = await verifyHostRelease(io, pathApi.join(canonicalResources, 'cindy-host'), { ...launch, embedded: true }, pin,
        current => { check = current; }, diagnostic,
        defaultVerifyThreads(launch.platform, launch.verifyWorker));
      const release = Object.freeze({
        version: launch.version,
        commit: pin.commit,
        region: launch.region as 'global' | 'cn',
      });
      return Object.assign(() => {
        try {
          files.check();
          checkHost();
        } catch (error) {
          diagnostic?.('managed-package-recheck', admissionDiagnosticCode(error));
          throw error;
        }
      }, { release });
    } catch (error) {
      diagnostic?.(check, admissionDiagnosticCode(error));
      throw error;
    }
  };
}
