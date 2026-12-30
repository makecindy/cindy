import { admissionDiagnosticCode } from '@cindy/maker-core/handover-error';
import type { StartupDiagnostic } from './profileStartupDiagnostics.js';
import { createHash } from 'node:crypto';
import fs, { type BigIntStats } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
// eslint-disable-next-line no-restricted-imports -- Parallel release verification runs outside the main thread before Electron windows open.
import { Worker } from 'node:worker_threads';
import {
  resolveVerifiedWindowsPhysicalPath,
  sameVerifiedWindowsPhysicalPath,
} from './windowsPhysicalPathCore.js';

type Files = typeof fs;
type RealFsKind = 'fs' | 'original-fs';
export type ReleaseTarget = { platform: string; arch: string; version: string; region: string; embedded?: boolean };
export type ReleasePin = { sha256: string; commit: string; modules: string };

const SMALL_FILE_BYTES = 512 * 1024;
const CHUNK_READ_BYTES = 512 * 1024;
const MAX_VERIFY_WORKERS = 6;
const MIN_FILES_FOR_WORKERS = 32;
const SMALL_BATCH_SIZE = 256;
const WALK_YIELD_DIRS = 64;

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

function statIdentity(s: BigIntStats): string {
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.mode, s.nlink].join('/');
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

function captureFiles(io: Files) {
  const files = new Map<string, string>();
  function identity(file: string) {
    return statIdentity(io.lstatSync(file, { bigint: true }));
  }
  return {
    remember(file: string) { files.set(file, identity(file)); },
    rememberStat(file: string, stat: BigIntStats) { files.set(file, statIdentity(stat)); },
    rememberId(file: string, id: string) { files.set(file, id); },
    entries() { return Array.from(files.entries()); },
    check() {
      for (const [file, id] of files) requireRelease(identity(file) === id);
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

function detectRealFsKind(io: Files): RealFsKind | null {
  if (io === fs) return 'fs';
  const getBuiltin = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof getBuiltin === 'function' && io === getBuiltin('node:fs')) return 'fs';
  const originalFs = tryLoadOriginalFs();
  if (originalFs && io === originalFs) return 'original-fs';
  return null;
}

function resolveVerifyWorkerCount(entryCount: number): number {
  if (entryCount < MIN_FILES_FOR_WORKERS) return 1;
  const cpuCount = typeof os.availableParallelism === 'function'
    ? os.availableParallelism()
    : os.cpus().length;
  return Math.max(1, Math.min(MAX_VERIFY_WORKERS, cpuCount, Math.max(2, Math.floor(cpuCount / 2))));
}

function isLargeFileCandidate(name: string): boolean {
  return name.startsWith('bin/')
    || name.startsWith('resources/harnesses/')
    || name.startsWith('resources/chromium/')
    || name.startsWith('resources/credential-runtime/');
}

type FileTask = {
  file: string;
  name: string;
  expected: string;
  isObserver: boolean;
};

type VerifiedFileRecord = [file: string, name: string, id: string, header: Uint8Array | null];

function verifyRegularFileWithFd(
  io: Files,
  item: FileTask,
  platform: string,
  nodeName: string,
  rootDev: bigint,
  reusable: Buffer,
  openFlags: number,
  hasNoFollow: boolean,
): VerifiedFileRecord {
  let before: BigIntStats | null = null;
  if (!hasNoFollow) {
    before = io.lstatSync(item.file, { bigint: true });
    requireRelease(before.isFile() && !before.isSymbolicLink() && before.nlink === 1n);
  }
  const hash = createHash('sha256');
  let header: Buffer | null = null;
  let fdStat: BigIntStats;
  const fd = io.openSync(item.file, openFlags);
  try {
    fdStat = io.fstatSync(fd, { bigint: true });
    requireRelease(fdStat.isFile() && !fdStat.isSymbolicLink() && fdStat.nlink === 1n);
    if (before) {
      const modeMatches = process.platform === 'win32'
        ? (fdStat.mode & ~0o111n) === (before.mode & ~0o111n)
        : fdStat.mode === before.mode;
      requireRelease(
        fdStat.dev === before.dev
        && fdStat.ino === before.ino
        && fdStat.size === before.size
        && fdStat.ctimeNs === before.ctimeNs
        && fdStat.mtimeNs === before.mtimeNs
        && modeMatches,
      );
    }
    if (item.name === nodeName || item.name === 'bin/host.mjs') requireRelease(fdStat.size > 0n);
    if (item.name === nodeName && platform !== 'win32') requireRelease((fdStat.mode & 0o111n) !== 0n);
    if (item.isObserver) {
      requireObserver((fdStat.mode & 0o111n) !== 0n && (fdStat.mode & 0o022n) === 0n && fdStat.dev === rootDev);
    }
    if (fdStat.size === 0n) {
      if (item.isObserver) header = Buffer.alloc(0);
    } else if (fdStat.size <= BigInt(SMALL_FILE_BYTES)) {
      const size = Number(fdStat.size);
      let offset = io.readSync(fd, reusable, 0, size + 1, 0);
      if (offset < size) {
        while (offset < size) {
          const bytesRead = io.readSync(fd, reusable, offset, size + 1 - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
      }
      requireRelease(offset === size);
      const view = reusable.subarray(0, offset);
      if (item.isObserver) header = Buffer.from(view.subarray(0, Math.min(64, view.length)));
      hash.update(view);
    } else {
      let total = 0n;
      for (;;) {
        const bytesRead = io.readSync(fd, reusable, 0, CHUNK_READ_BYTES, null);
        if (bytesRead === 0) break;
        if (item.isObserver && header === null) {
          header = Buffer.from(reusable.subarray(0, Math.min(64, bytesRead)));
        }
        hash.update(reusable.subarray(0, bytesRead));
        total += BigInt(bytesRead);
      }
      requireRelease(total === fdStat.size);
    }
  } finally {
    io.closeSync(fd);
  }
  let finalStat = fdStat;
  if (before) {
    const after = io.lstatSync(item.file, { bigint: true });
    requireRelease(
      after.isFile()
      && !after.isSymbolicLink()
      && after.nlink === 1n
      && after.dev === before.dev
      && after.ino === before.ino
      && after.size === before.size
      && after.mtimeNs === before.mtimeNs
      && after.ctimeNs === before.ctimeNs
      && after.mode === before.mode,
    );
    finalStat = after;
  }
  requireRelease(hash.digest('hex') === item.expected);
  return [item.file, item.name, statIdentity(finalStat), header];
}

const FILE_VERIFY_WORKER_SOURCE = `
'use strict';
process.noAsar = true;
const { parentPort, workerData } = require('node:worker_threads');
const { createHash } = require('node:crypto');
let fs;
if (workerData.fsKind === 'original-fs') {
  try {
    fs = (typeof process.getBuiltinModule === 'function' && process.getBuiltinModule('original-fs')) || require('original-fs');
  } catch {
    fs = require('node:fs');
  }
} else {
  fs = require('node:fs');
}

const { smallLimit, chunkSize, platform, nodeName } = workerData;
const isWinHost = process.platform === 'win32';
const hasNoFollow = !isWinHost && Boolean(fs.constants.O_NOFOLLOW);
const rootDev = BigInt(workerData.rootDev);
const openFlags = fs.constants.O_RDONLY
  | (hasNoFollow ? fs.constants.O_NOFOLLOW : 0)
  | (hasNoFollow && fs.constants.O_NONBLOCK ? fs.constants.O_NONBLOCK : 0);
const reusable = Buffer.allocUnsafe(Math.max(smallLimit + 1, chunkSize));

function fail(message, code) {
  const err = new Error(message);
  if (code) err.code = code;
  throw err;
}

function statId(s) {
  return s.dev + '/' + s.ino + '/' + s.size + '/' + s.mtimeNs + '/' + s.ctimeNs + '/' + s.mode + '/' + s.nlink;
}

parentPort.on('message', (msg) => {
  try {
    if (msg.kind === 'hash') {
      const batch = msg.batch;
      const out = new Array(batch.length);
      for (let i = 0; i < batch.length; i++) {
        const item = batch[i];
        let before = null;
        if (!hasNoFollow) {
          before = fs.lstatSync(item.file, { bigint: true });
          if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) {
            fail('Invalid managed Host release');
          }
        }
        const hash = createHash('sha256');
        let header = null;
        let fdStat;
        const fd = fs.openSync(item.file, openFlags);
        try {
          fdStat = fs.fstatSync(fd, { bigint: true });
          if (!fdStat.isFile() || fdStat.isSymbolicLink() || fdStat.nlink !== 1n) {
            fail('Invalid managed Host release');
          }
          if (before) {
            const modeMatches = isWinHost
              ? (fdStat.mode & ~0o111n) === (before.mode & ~0o111n)
              : fdStat.mode === before.mode;
            if (fdStat.dev !== before.dev || fdStat.ino !== before.ino || fdStat.size !== before.size ||
                fdStat.ctimeNs !== before.ctimeNs || fdStat.mtimeNs !== before.mtimeNs || !modeMatches) {
              fail('Invalid managed Host release');
            }
          }
          if ((item.name === nodeName || item.name === 'bin/host.mjs') && !(fdStat.size > 0n)) {
            fail('Invalid managed Host release');
          }
          if (item.name === nodeName && platform !== 'win32' && (fdStat.mode & 0o111n) === 0n) {
            fail('Invalid managed Host release');
          }
          if (item.isObserver) {
            if ((fdStat.mode & 0o111n) === 0n || (fdStat.mode & 0o022n) !== 0n || fdStat.dev !== rootDev) {
              fail('Invalid managed Host release: tree observer');
            }
          }
          if (fdStat.size === 0n) {
            if (item.isObserver) header = Buffer.alloc(0);
          } else if (fdStat.size <= BigInt(smallLimit)) {
            const size = Number(fdStat.size);
            let offset = fs.readSync(fd, reusable, 0, size + 1, 0);
            if (offset < size) {
              while (offset < size) {
                const bytesRead = fs.readSync(fd, reusable, offset, size + 1 - offset, offset);
                if (bytesRead === 0) break;
                offset += bytesRead;
              }
            }
            if (offset !== size) {
              fail('Invalid managed Host release');
            }
            const view = reusable.subarray(0, offset);
            if (item.isObserver) header = Buffer.from(view.subarray(0, Math.min(64, view.length)));
            hash.update(view);
          } else {
            let total = 0n;
            for (;;) {
              const bytesRead = fs.readSync(fd, reusable, 0, chunkSize, null);
              if (bytesRead === 0) break;
              if (item.isObserver && header === null) {
                header = Buffer.from(reusable.subarray(0, Math.min(64, bytesRead)));
              }
              hash.update(reusable.subarray(0, bytesRead));
              total += BigInt(bytesRead);
            }
            if (total !== fdStat.size) {
              fail('Invalid managed Host release');
            }
          }
        } finally {
          fs.closeSync(fd);
        }
        let finalStat = fdStat;
        if (before) {
          const after = fs.lstatSync(item.file, { bigint: true });
          if (!after.isFile() || after.isSymbolicLink() || after.nlink !== 1n || after.dev !== before.dev ||
              after.ino !== before.ino || after.size !== before.size || after.mtimeNs !== before.mtimeNs ||
              after.ctimeNs !== before.ctimeNs || after.mode !== before.mode) {
            fail('Invalid managed Host release');
          }
          finalStat = after;
        }
        if (hash.digest('hex') !== item.expected) {
          fail('Invalid managed Host release');
        }
        out[i] = [item.file, item.name, statId(finalStat), header];
      }
      parentPort.postMessage({ id: msg.id, kind: 'hash', ok: true, out });
    } else if (msg.kind === 'recheck') {
      const pairs = msg.pairs;
      for (let i = 0; i < pairs.length; i++) {
        const pair = pairs[i];
        const s = fs.lstatSync(pair[0], { bigint: true });
        if (statId(s) !== pair[1]) {
          fail('Invalid managed Host release');
        }
      }
      parentPort.postMessage({ id: msg.id, kind: 'recheck', ok: true });
    }
  } catch (error) {
    parentPort.postMessage({
      id: msg.id,
      kind: msg.kind,
      ok: false,
      message: error && typeof error.message === 'string' ? error.message : 'Invalid managed Host release',
      code: error && typeof error.code === 'string' ? error.code : undefined,
    });
  }
});
`;

function workerReplyError(message: string, code?: string): Error {
  const error = new Error(message) as NodeJS.ErrnoException;
  if (code) error.code = code;
  return error;
}

type ManagedPackageCheck = 'managed-host-package' | 'managed-host-directory' | 'managed-checksum-manifest' |
  'managed-package-files' | 'managed-tree-observer' | 'managed-release-metadata';

export async function verifyHostRelease(io: Files, root: string, target: ReleaseTarget, pin: ReleasePin,
  checking?: (check: ManagedPackageCheck) => void, diagnostic?: StartupDiagnostic) {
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
  const files = captureFiles(io);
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
  const workerCount = realFsKind ? resolveVerifyWorkerCount(remaining.size) : 1;

  if (realFsKind && workerCount > 1) {
    const workers: Worker[] = [];
    let workerFailure: Error | null = null;
    const onWorkerFailureCallbacks = new Set<(error: Error) => void>();
    const recordWorkerFailure = (error: Error) => {
      workerFailure ??= error;
      for (const listener of onWorkerFailureCallbacks) listener(workerFailure);
    };
    try {
      for (let i = 0; i < workerCount; i += 1) {
        const worker = new Worker(FILE_VERIFY_WORKER_SOURCE, {
          eval: true,
          execArgv: [],
          workerData: {
            fsKind: realFsKind,
            smallLimit: SMALL_FILE_BYTES,
            chunkSize: CHUNK_READ_BYTES,
            platform,
            nodeName: node,
            rootDev: rootDev.toString(),
          },
        });
        worker.on('error', (error) => {
          recordWorkerFailure(error instanceof Error ? error : new Error('Invalid managed Host release'));
        });
        worker.on('exit', () => {
          recordWorkerFailure(new Error('Invalid managed Host release'));
        });
        workers.push(worker);
      }

      let msgId = 0;
      const queue: FileTask[][] = [];
      const idle: Worker[] = [];
      let inflight = 0;
      let firstError: Error | null = workerFailure;
      let walkDone = false;
      let resolveAll!: () => void;
      let rejectAll!: (error: Error) => void;
      const allDone = new Promise<void>((resolve, reject) => {
        resolveAll = resolve;
        rejectAll = reject;
      });
      void allDone.catch(() => undefined);
      let settled = false;
      const maybeFinish = () => {
        if (settled) return;
        const fatal = firstError ?? workerFailure;
        if (fatal) {
          settled = true;
          rejectAll(fatal);
          return;
        }
        if (walkDone && queue.length === 0 && inflight === 0) {
          settled = true;
          resolveAll();
        }
      };
      const onHashWorkerFailure = (error: Error) => {
        firstError ??= error;
        maybeFinish();
      };
      onWorkerFailureCallbacks.add(onHashWorkerFailure);
      const dispatch = (worker: Worker) => {
        if (firstError || workerFailure) return;
        const batch = queue.shift();
        if (!batch) {
          idle.push(worker);
          maybeFinish();
          return;
        }
        inflight += 1;
        worker.postMessage({ id: ++msgId, kind: 'hash', batch });
      };
      const hashMessageCleanups: Array<() => void> = [];
      for (const worker of workers) {
        const onMessage = (msg: {
          kind: string;
          ok: boolean;
          out?: VerifiedFileRecord[];
          message?: string;
          code?: string;
        }) => {
          if (msg.kind !== 'hash') return;
          inflight -= 1;
          if (!msg.ok) {
            firstError ??= workerReplyError(msg.message ?? 'Invalid managed Host release', msg.code);
            maybeFinish();
            return;
          }
          try {
            for (const [file, name, id, header] of msg.out ?? []) {
              files.rememberId(file, id);
              if (observes && name === TREE_OBSERVER) {
                verifyObserverPostRead(file, header);
              }
            }
          } catch (error) {
            firstError ??= error instanceof Error ? error : new Error('Invalid managed Host release');
            maybeFinish();
            return;
          }
          dispatch(worker);
        };
        worker.on('message', onMessage);
        hashMessageCleanups.push(() => {
          worker.off('message', onMessage);
        });
        idle.push(worker);
      }
      let currentBatch: FileTask[] = [];
      const enqueueBatch = (batch: FileTask[]) => {
        const worker = idle.pop();
        if (worker) {
          inflight += 1;
          worker.postMessage({ id: ++msgId, kind: 'hash', batch });
        } else {
          queue.push(batch);
        }
      };
      const flushBatch = () => {
        if (currentBatch.length === 0) return;
        const batch = currentBatch;
        currentBatch = [];
        enqueueBatch(batch);
      };

      const stack: Array<[dir: string, relPrefix: string]> = [[canonicalRoot, '']];
      let dirsVisited = 0;
      while (stack.length > 0 && !firstError && !workerFailure) {
        const [dir, relPrefix] = stack.pop()!;
        const items = io.readdirSync(dir, { withFileTypes: true });
        if (relPrefix === '') {
          items.sort((a, b) => {
            if (a.name === 'node_modules') return -1;
            if (b.name === 'node_modules') return 1;
            return 0;
          });
        }
        for (let i = 0; i < items.length; i += 1) {
          if (firstError || workerFailure) break;
          const item = items[i]!;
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
            if (platform === 'win32' || process.platform === 'win32') {
              requireRelease(io.realpathSync.native(file) === file);
            }
            const stat = io.lstatSync(file, { bigint: true });
            requireRelease(stat.isDirectory() && !stat.isSymbolicLink());
            files.rememberStat(file, stat);
            stack.push([file, name]);
            continue;
          }
          if (isLink) {
            verifySymlink(file, name);
            continue;
          }
          const expected = remaining.get(name);
          requireRelease(typeof expected === 'string');
          remaining.delete(name);
          const task: FileTask = {
            file,
            name,
            expected,
            isObserver: observes && name === TREE_OBSERVER,
          };
          if (isLargeFileCandidate(name)) {
            flushBatch();
            enqueueBatch([task]);
          } else {
            currentBatch.push(task);
            if (currentBatch.length >= SMALL_BATCH_SIZE) flushBatch();
          }
        }
        dirsVisited += 1;
        if (dirsVisited % WALK_YIELD_DIRS === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      if (!firstError && !workerFailure) flushBatch();
      walkDone = true;
      maybeFinish();
      await allDone;

      onWorkerFailureCallbacks.delete(onHashWorkerFailure);
      for (const cleanup of hashMessageCleanups) {
        cleanup();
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
      if (workerFailure) throw workerFailure;
      const allPairs = files.entries();
      const perWorker = Math.ceil(allPairs.length / workers.length);
      await Promise.all(workers.map((worker, idx) => {
        const slice = allPairs.slice(idx * perWorker, (idx + 1) * perWorker);
        if (slice.length === 0) return Promise.resolve();
        return new Promise<void>((resolve, reject) => {
          if (workerFailure) {
            reject(workerFailure);
            return;
          }
          const onFailure = (error: Error) => {
            cleanup();
            reject(error);
          };
          const onMessage = (msg: { kind: string; ok: boolean; message?: string; code?: string }) => {
            if (msg.kind !== 'recheck') return;
            cleanup();
            if (msg.ok) resolve();
            else reject(workerReplyError(msg.message ?? 'Invalid managed Host release', msg.code));
          };
          const cleanup = () => {
            worker.off('message', onMessage);
            onWorkerFailureCallbacks.delete(onFailure);
          };
          worker.on('message', onMessage);
          onWorkerFailureCallbacks.add(onFailure);
          worker.postMessage({ id: ++msgId, kind: 'recheck', pairs: slice });
        });
      }));
      return files.check;
    } finally {
      onWorkerFailureCallbacks.clear();
      await Promise.allSettled(workers.map((worker) => worker.terminate()));
    }
  }

  const hasNoFollow = Boolean(realFsKind && process.platform !== 'win32' && io.constants.O_NOFOLLOW);
  const reusable = realFsKind ? Buffer.allocUnsafe(Math.max(SMALL_FILE_BYTES + 1, CHUNK_READ_BYTES)) : null;
  const openFlags = realFsKind
    ? (io.constants.O_RDONLY
      | (hasNoFollow ? io.constants.O_NOFOLLOW : 0)
      | (hasNoFollow && io.constants.O_NONBLOCK ? io.constants.O_NONBLOCK : 0))
    : 0;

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
      if (realFsKind && reusable) {
        const [, , id, header] = verifyRegularFileWithFd(
          io,
          { file, name, expected, isObserver: observer },
          platform,
          node,
          rootDev,
          reusable,
          openFlags,
          hasNoFollow,
        );
        files.rememberId(file, id);
        if (observer) verifyObserverPostRead(file, header);
      } else {
        const before = regular(io, file);
        if (name === node || name === 'bin/host.mjs') requireRelease(before.size > 0n);
        if (name === node && platform !== 'win32') requireRelease((before.mode & 0o111n) !== 0n);
        if (observer) {
          requireObserver((before.mode & 0o111n) !== 0n && (before.mode & 0o022n) === 0n && before.dev === rootDev);
        }
        const hash = createHash('sha256');
        let header: Buffer | null = null;
        if (before.size <= BigInt(SMALL_FILE_BYTES) && typeof io.readFileSync === 'function') {
          const data = io.readFileSync(file);
          requireRelease(BigInt(data.length) === before.size);
          if (observer) header = data.subarray(0, Math.min(64, data.length));
          hash.update(data);
        } else {
          for await (const chunk of io.createReadStream(file)) {
            if (observer && header === null) header = chunk as Buffer;
            hash.update(chunk);
          }
        }
        const after = regular(io, file);
        requireRelease(
          before.dev === after.dev
          && before.ino === after.ino
          && before.size === after.size
          && before.mtimeNs === after.mtimeNs
          && before.ctimeNs === after.ctimeNs
          && before.mode === after.mode,
        );
        files.rememberStat(file, after);
        if (observer) verifyObserverPostRead(file, header);
        requireRelease(hash.digest('hex') === expected);
      }
    }
  }
  await visit(canonicalRoot, '');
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
  reset: boolean; api: boolean; unused: boolean; result?: string;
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
        current => { check = current; }, diagnostic);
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
