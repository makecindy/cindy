import { admissionDiagnosticCode } from '@cindy/maker-core/handover-error';
import type { StartupDiagnostic } from './profileStartupDiagnostics.js';
import { createHash } from 'node:crypto';
import type fs from 'node:fs';
import path from 'node:path';
import {
  resolveVerifiedWindowsPhysicalPath,
  sameVerifiedWindowsPhysicalPath,
} from './windowsPhysicalPathCore.js';

type Files = typeof fs;
export type ReleaseTarget = { platform: string; arch: string; version: string; region: string; embedded?: boolean };
export type ReleasePin = { sha256: string; commit: string; modules: string };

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

function regular(io: Files, file: string) {
  const stat = io.lstatSync(file, { bigint: true });
  requireRelease(stat.isFile() && stat.nlink === 1n && io.realpathSync.native(file) === file);
  return stat;
}

export function readReleaseFile(io: Files, file: string, limit = 1024 * 1024) {
  requireRelease(regular(io, file).size <= BigInt(limit));
  return io.readFileSync(file);
}

function captureFiles(io: Files) {
  const files = new Map<string, string>();
  function identity(file: string) {
    const s = io.lstatSync(file, { bigint: true });
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, s.mode, s.nlink].join('/');
  }
  return {
    remember(file: string) { files.set(file, identity(file)); },
    check() {
      for (const [file, id] of files) requireRelease(identity(file) === id);
    },
  };
}

export function checksumPin(io: Files, root: string) {
  const bytes = readReleaseFile(io, path.join(root, 'SHA256SUMS.json'), 32 * 1024 * 1024);
  return createHash('sha256').update(bytes).digest('hex');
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
  files.remember(canonicalRoot);
  checking?.('managed-checksum-manifest');
  files.remember(pathApi.join(canonicalRoot, 'SHA256SUMS.json'));
  const bytes = readReleaseFile(io, pathApi.join(canonicalRoot, 'SHA256SUMS.json'), 32 * 1024 * 1024);
  requireRelease(createHash('sha256').update(bytes).digest('hex') === pin.sha256);
  const entries = JSON.parse(bytes.toString('utf8'));
  requireRelease(entries && typeof entries === 'object' && !Array.isArray(entries));
  const remaining = new Map(Object.entries(entries));
  if (target.embedded) for (const name of embeddedHostExclusions(platform)) remaining.delete(name);
  const node = platform === 'win32' ? 'bin/node.exe' : 'bin/node';
  for (const name of [node, 'bin/host.mjs', 'release.json']) requireRelease(remaining.has(name));
  const observes = platform === 'darwin' || platform === 'linux';
  checking?.('managed-package-files');
  const rootDev = io.lstatSync(canonicalRoot, { bigint: true }).dev;
  let observerSeen = false;
  async function visit(dir: string) {
    for (const item of await io.promises.readdir(dir, { withFileTypes: true })) {
      const file = pathApi.join(dir, item.name);
      const name = pathApi.relative(canonicalRoot, file).split(pathApi.sep).join('/');
      if (name === 'SHA256SUMS.json') continue;
      files.remember(file);
      if (item.isDirectory()) {
        requireRelease(io.realpathSync.native(file) === file);
        await visit(file);
        continue;
      }
      const hash = createHash('sha256');
      if (item.isSymbolicLink()) {
        const link = io.readlinkSync(file);
        requireRelease(platform === 'darwin' && /^resources\/(chromium|credential-runtime)\//.test(name) &&
          !pathApi.isAbsolute(link) && io.realpathSync.native(file).startsWith(canonicalRoot + pathApi.sep));
        hash.update('link\0' + link);
      } else {
        const before = regular(io, file);
        const observer = observes && name === TREE_OBSERVER;
        if (name === node || name === 'bin/host.mjs') requireRelease(before.size > 0n);
        if (name === node && platform !== 'win32') requireRelease((before.mode & 0o111n) !== 0n);
        if (observer) {
          requireObserver((before.mode & 0o111n) !== 0n && (before.mode & 0o022n) === 0n && before.dev === rootDev);
        }
        let header: Buffer | undefined;
        for await (const chunk of io.createReadStream(file)) {
          header ??= chunk;
          hash.update(chunk);
        }
        const after = regular(io, file);
        requireRelease(before.dev === after.dev && before.ino === after.ino && before.ctimeNs === after.ctimeNs);
        if (observer) {
          requireObserver(header && treeObserverHeaderMatches(header, platform, arch));
          try {
            io.accessSync(file, io.constants.X_OK);
          } catch (error) {
            diagnostic?.('managed-tree-observer', admissionDiagnosticCode(error));
            requireObserver(false);
          }
          observerSeen = true;
        }
      }
      requireRelease(remaining.get(name) === hash.digest('hex'));
      remaining.delete(name);
    }
  }
  await visit(canonicalRoot);
  checking?.('managed-tree-observer');
  requireObserver(!observes || observerSeen);
  checking?.('managed-checksum-manifest');
  requireRelease(!remaining.size && createHash('sha256').update(readReleaseFile(io, pathApi.join(canonicalRoot, 'SHA256SUMS.json'), 32 * 1024 * 1024)).digest('hex') === pin.sha256);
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
