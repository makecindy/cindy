import { engineRoot } from './managed-root.js';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { app } from 'electron';

import claudeLatest from '../../../../../tools/claude/latest.json';
import codexLatest from '../../../../../tools/codex/latest.json';
import type { DownloadOptions } from '../downloader/index.js';
import { downloadDiscardingRejected, type RunDownload } from './partial-download.js';

export type FallbackDownloadCallbacks = Partial<
  Pick<DownloadOptions, 'onProgress' | 'onRetry' | 'onVerifying'>
>;
import { parseBinaryVersionOutput, readBinaryVersionOutput } from './binary-version-probe.js';

export type LinuxRuntimeFallbackKind = 'claude-code' | 'codex';

interface RuntimeConfig {
  commandName: string;
  version: string;
}

interface OfficialAssetDescriptor {
  url: string;
  sha256: string;
  size?: number;
}

const CONFIG: Record<LinuxRuntimeFallbackKind, RuntimeConfig> = {
  'claude-code': {
    commandName: 'claude',
    version: (claudeLatest as { version: string }).version,
  },
  codex: {
    commandName: 'codex',
    version: (codexLatest as { version: string }).version,
  },
};

const STARTUP_INSTALL_TIMEOUT_MS = 5 * 60_000;
const VERIFY_TIMEOUT_MS = 15_000;
const LOOKUP_TIMEOUT_MS = 5_000;

function linuxPlatformKey(arch: string = process.arch): string {
  return `linux-${arch}`;
}

function codexLinuxAsset(arch: string = process.arch): string {
  const rustArch = arch === 'arm64' ? 'aarch64' : arch === 'x64' ? 'x86_64' : arch;
  return `codex-${rustArch}-unknown-linux-musl.tar.gz`;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function commandLookupScript(commandName: string): string {
  const quotedName = shellQuote(commandName);
  return `
name=${quotedName}
if command -v "$name" >/dev/null 2>&1; then
  command -v "$name"
  exit 0
fi
for dir in "$HOME/.local/bin" "$HOME/.npm-global/bin" "$HOME/.npm/bin" "/usr/local/bin" "/usr/bin"; do
  candidate="$dir/$name"
  if [ -x "$candidate" ]; then
    printf '%s\\n' "$candidate"
    exit 0
  fi
done
exit 1
`.trim();
}

export function runtimeInstallRoot(userDataPath: string, kind: LinuxRuntimeFallbackKind): string {
  return path.join(userDataPath, 'agent-runtime', kind);
}

export function privateBinaryPath(userDataPath: string, kind: LinuxRuntimeFallbackKind): string {
  return path.join(runtimeInstallRoot(userDataPath, kind), 'bin', CONFIG[kind].commandName);
}

function runtimeVersionMarkerPath(
  userDataPath: string,
  kind: LinuxRuntimeFallbackKind,
): string {
  return path.join(runtimeInstallRoot(userDataPath, kind), '.version');
}

export function legacyManagedBinaryPath(
  userDataPath: string,
  kind: LinuxRuntimeFallbackKind,
): string {
  return path.join(userDataPath, kind, CONFIG[kind].version, CONFIG[kind].commandName);
}

export function claudeLauncherScript(packageBinaryPath: string, nodeBinDir: string): string {
  return `#!/bin/sh
NODE_BIN_DIR=${shellQuote(nodeBinDir)}
export PATH="$NODE_BIN_DIR\${PATH:+:$PATH}"
exec ${shellQuote(packageBinaryPath)} "$@"
`;
}

function materializeSystemClaudeLauncher(candidate: string, nodeBinDir: string): string {
  const destination = privateBinaryPath(engineRoot(), 'claude-code');
  const tempPath = `${destination}.launcher-${process.pid}`;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  try {
    fs.writeFileSync(tempPath, claudeLauncherScript(candidate, nodeBinDir), {
      encoding: 'utf8',
      mode: 0o755,
    });
    fs.renameSync(tempPath, destination);
    return destination;
  } finally {
    try { fs.rmSync(tempPath, { force: true }); } catch { }
  }
}

function legacyVerifiedMarkerPath(
  userDataPath: string,
  kind: LinuxRuntimeFallbackKind,
): string {
  return path.join(path.dirname(legacyManagedBinaryPath(userDataPath, kind)), '.verified');
}

function readText(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

function writeRuntimeVersionMarker(userDataPath: string, kind: LinuxRuntimeFallbackKind): void {
  fs.writeFileSync(runtimeVersionMarkerPath(userDataPath, kind), `${CONFIG[kind].version}\n`);
}

function normalizeSha256(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/^sha256:/i, '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(normalized) ? normalized : null;
}

function parseVersionOutput(versionOutput: string): string | null {
  const match = versionOutput.trim().match(/\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/i);
  return match?.[1] ?? null;
}

export function runtimeVersionMatchesPin(
  kind: LinuxRuntimeFallbackKind,
  versionOutput: string,
): boolean {
  return parseVersionOutput(versionOutput) === CONFIG[kind].version;
}

export function systemRuntimeVersionSupportsPin(
  kind: LinuxRuntimeFallbackKind,
  versionOutput: string,
): boolean {
  const candidate = parseVersionOutput(versionOutput);
  const pinned = parseVersionOutput(CONFIG[kind].version);
  if (!candidate || !pinned) return false;
  if (candidate.includes('-')) return false;
  const candidateCore = candidate.split(/[-+]/, 1)[0].split('.').map(Number);
  const pinnedCore = pinned.split(/[-+]/, 1)[0].split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (candidateCore[index] !== pinnedCore[index]) {
      return candidateCore[index] > pinnedCore[index];
    }
  }
  return true;
}

function probeCancelledError(command: string): Error {
  return new Error(`${path.basename(command)} install cancelled`);
}

function execProbe(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(probeCancelledError(command));
      return;
    }
    execFile(
      command,
      args,
      {
        encoding: 'utf8',
        env: options.env,
        signal: options.signal,
        timeout: options.timeoutMs,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(options.signal?.aborted ? probeCancelledError(command) : error);
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

async function findCommandAsync(
  commandName: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const result = await execProbe('/bin/sh', ['-c', commandLookupScript(commandName)], {
      signal,
      timeoutMs: LOOKUP_TIMEOUT_MS,
    });
    return result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? null;
  } catch {
    if (signal?.aborted) throw probeCancelledError(commandName);
    return null;
  }
}

async function readExecutableVersion(
  binaryPath: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    if (signal?.aborted) throw probeCancelledError(binaryPath);
    fs.accessSync(binaryPath, fs.constants.X_OK);
    return await readBinaryVersionOutput(binaryPath, signal, VERIFY_TIMEOUT_MS);
  } catch {
    if (signal?.aborted) throw probeCancelledError(binaryPath);
    return null;
  }
}

async function findSystemBinaryAsync(
  kind: LinuxRuntimeFallbackKind,
  signal?: AbortSignal,
): Promise<string | null> {
  const candidate = await findCommandAsync(CONFIG[kind].commandName, signal);
  if (!candidate) return null;
  const versionOutput = await readExecutableVersion(candidate, signal);
  if (!versionOutput) return null;
  if (kind === 'claude-code') {
    if (!systemRuntimeVersionSupportsPin(kind, versionOutput)) return null;
    const nodePath = await findCommandAsync('node', signal);
    if (!nodePath) return candidate;
    try {
      const launcher = materializeSystemClaudeLauncher(candidate, path.dirname(nodePath));
      return await readExecutableVersion(launcher, signal) ? launcher : candidate;
    } catch {
      if (signal?.aborted) throw probeCancelledError(candidate);
      return candidate;
    }
  }
  if (runtimeVersionMatchesPin(kind, versionOutput)) return candidate;
  return null;
}

function privateBinaryCandidates(
  userDataPath: string,
  kind: LinuxRuntimeFallbackKind,
): string[] {
  const canonical = privateBinaryPath(userDataPath, kind);
  if (kind !== 'codex') return [canonical];
  return [
    canonical,
    path.join(
      runtimeInstallRoot(userDataPath, kind),
      'codex-home',
      'packages',
      'standalone',
      'current',
      'codex',
    ),
  ];
}

async function findPrivateBinaryAsync(
  kind: LinuxRuntimeFallbackKind,
  signal?: AbortSignal,
): Promise<string | null> {
  const userDataPath = engineRoot();
  for (const candidate of privateBinaryCandidates(userDataPath, kind)) {
    const versionOutput = await readExecutableVersion(candidate, signal);
    if (versionOutput && runtimeVersionMatchesPin(kind, versionOutput)) {
      writeRuntimeVersionMarker(userDataPath, kind);
      return candidate;
    }
  }
  try { fs.rmSync(runtimeVersionMarkerPath(userDataPath, kind), { force: true }); } catch { }
  return null;
}

async function migrateLegacyManagedBinary(
  kind: LinuxRuntimeFallbackKind,
  signal?: AbortSignal,
): Promise<string | null> {
  const userDataPath = engineRoot();
  const legacyPath = legacyManagedBinaryPath(userDataPath, kind);
  if (!fs.existsSync(legacyVerifiedMarkerPath(userDataPath, kind))) return null;
  const versionOutput = await readExecutableVersion(legacyPath, signal);
  if (!versionOutput || !runtimeVersionMatchesPin(kind, versionOutput)) return null;

  const destination = privateBinaryPath(userDataPath, kind);
  const tempPath = `${destination}.migrate-${process.pid}`;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  try {
    fs.copyFileSync(legacyPath, tempPath, fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(tempPath, 0o755);
    fs.renameSync(tempPath, destination);
    writeRuntimeVersionMarker(userDataPath, kind);
    return destination;
  } finally {
    try { fs.rmSync(tempPath, { force: true }); } catch { }
  }
}

export function findCachedLinuxRuntimeFallbackBinary(
  kind: LinuxRuntimeFallbackKind,
  checkForUpdates = true,
): string | null {
  if (!app.isPackaged || process.platform !== 'linux') return null;
  const userDataPath = engineRoot();
  const installedVersion = readText(runtimeVersionMarkerPath(userDataPath, kind));
  if (installedVersion && (!checkForUpdates || installedVersion === CONFIG[kind].version)) {
    for (const candidate of privateBinaryCandidates(userDataPath, kind)) {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
      }
    }
  }

  const legacyPath = legacyManagedBinaryPath(userDataPath, kind);
  try {
    fs.accessSync(legacyPath, fs.constants.X_OK);
    fs.accessSync(legacyVerifiedMarkerPath(userDataPath, kind));
    return legacyPath;
  } catch {
    return null;
  }
}

export function pinnedOfficialAssetDescriptor(
  kind: LinuxRuntimeFallbackKind,
  version: string,
  pin: unknown,
  arch: string = process.arch,
): OfficialAssetDescriptor {
  const platformKey = linuxPlatformKey(arch);
  const entry = (pin as {
    runtimeAssets?: Record<string, { url?: unknown; sha256?: unknown; size?: unknown }>;
  })?.runtimeAssets?.[platformKey];
  const sha256 = normalizeSha256(entry?.sha256);
  const expectedUrl = kind === 'claude-code'
    ? `https://downloads.claude.ai/claude-code-releases/${version}/${platformKey}/claude`
    : `https://github.com/openai/codex/releases/download/rust-v${version}/${codexLinuxAsset(arch)}`;
  if (entry?.url !== expectedUrl || !sha256) {
    throw new Error(`${kind} ${version} pin lacks a trusted ${platformKey} asset`);
  }
  const size = typeof entry.size === 'number' && entry.size > 0 ? entry.size : undefined;
  return {
    url: expectedUrl,
    sha256,
    ...(size ? { size } : {}),
  };
}

function parseTarString(buffer: Buffer, start: number, length: number): string {
  const end = buffer.indexOf(0, start);
  const sliceEnd = end >= start && end < start + length ? end : start + length;
  return buffer.subarray(start, sliceEnd).toString('utf8').trim();
}

export async function extractCodexBinaryFromTarGz(
  archivePath: string,
  destinationPath: string,
  arch: string = process.arch,
): Promise<void> {
  const tarPath = `${archivePath}.tar-${process.pid}`;
  const tempDestination = `${destinationPath}.extract-${process.pid}`;
  const expectedBinaryName = codexLinuxAsset(arch).replace(/\.tar\.gz$/, '');
  try {
    await pipeline(
      fs.createReadStream(archivePath),
      createGunzip(),
      fs.createWriteStream(tarPath, { mode: 0o600 }),
    );
    const tarSize = fs.statSync(tarPath).size;
    const fd = fs.openSync(tarPath, 'r');
    try {
      let offset = 0;
      while (offset + 512 <= tarSize) {
        const header = Buffer.alloc(512);
        if (fs.readSync(fd, header, 0, header.length, offset) !== header.length) break;
        if (header.every((byte) => byte === 0)) break;
        const name = parseTarString(header, 0, 100);
        const prefix = parseTarString(header, 345, 155);
        const fullName = prefix ? `${prefix}/${name}` : name;
        const sizeText = parseTarString(header, 124, 12).replace(/\0/g, '').trim();
        const entrySize = Number.parseInt(sizeText || '0', 8);
        if (!Number.isSafeInteger(entrySize) || entrySize < 0) {
          throw new Error(`invalid tar entry size for ${fullName}`);
        }
        const dataOffset = offset + 512;
        const nextOffset = dataOffset + Math.ceil(entrySize / 512) * 512;
        if (nextOffset > tarSize) throw new Error(`truncated tar entry: ${fullName}`);
        const typeFlag = header[156];
        const isRegularFile = typeFlag === 0 || typeFlag === 48;
        if (isRegularFile && path.basename(fullName) === expectedBinaryName && entrySize > 0) {
          fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
          await pipeline(
            fs.createReadStream(tarPath, { start: dataOffset, end: dataOffset + entrySize - 1 }),
            fs.createWriteStream(tempDestination, { mode: 0o755 }),
          );
          fs.chmodSync(tempDestination, 0o755);
          fs.renameSync(tempDestination, destinationPath);
          return;
        }
        offset = nextOffset;
      }
    } finally {
      fs.closeSync(fd);
    }
    throw new Error(`Codex binary not found in ${archivePath}`);
  } finally {
    try { fs.rmSync(tarPath, { force: true }); } catch { }
    try { fs.rmSync(tempDestination, { force: true }); } catch { }
  }
}

async function installClaudeFromOfficialAsset(
  signal?: AbortSignal,
  callbacks: FallbackDownloadCallbacks = {},
  run?: RunDownload,
): Promise<string> {
  const version = CONFIG['claude-code'].version;
  const descriptor = pinnedOfficialAssetDescriptor('claude-code', version, claudeLatest);
  const binaryPath = privateBinaryPath(engineRoot(), 'claude-code');
  fs.mkdirSync(path.dirname(binaryPath), { recursive: true });
  await downloadDiscardingRejected(engineRoot(), {
    url: descriptor.url,
    targetPath: binaryPath,
    sha256: descriptor.sha256,
    expectedSize: descriptor.size,
    signal,
    ...callbacks,
  }, run);
  fs.chmodSync(binaryPath, 0o755);
  const versionOutput = await readExecutableVersion(binaryPath, signal);
  if (!versionOutput || !runtimeVersionMatchesPin('claude-code', versionOutput)) {
    throw new Error(`Claude Code ${version} downloaded but failed version verification`);
  }
  writeRuntimeVersionMarker(engineRoot(), 'claude-code');
  return binaryPath;
}

async function installCodexFromOfficialAsset(
  signal?: AbortSignal,
  callbacks: FallbackDownloadCallbacks = {},
  run?: RunDownload,
): Promise<string> {
  const version = CONFIG.codex.version;
  const descriptor = pinnedOfficialAssetDescriptor('codex', version, codexLatest);
  const root = runtimeInstallRoot(engineRoot(), 'codex');
  const archivePath = path.join(root, `${codexLinuxAsset()}.${version}`);
  const binaryPath = privateBinaryPath(engineRoot(), 'codex');
  fs.mkdirSync(root, { recursive: true });
  try {
    await downloadDiscardingRejected(engineRoot(), {
      url: descriptor.url,
      targetPath: archivePath,
      sha256: descriptor.sha256,
      expectedSize: descriptor.size,
      signal,
      ...callbacks,
    }, run);
    await extractCodexBinaryFromTarGz(archivePath, binaryPath);
  } finally {
    try { fs.rmSync(archivePath, { force: true }); } catch { }
  }
  const versionOutput = await readExecutableVersion(binaryPath, signal);
  if (!versionOutput || !runtimeVersionMatchesPin('codex', versionOutput)) {
    throw new Error(`Codex ${version} downloaded but failed version verification`);
  }
  writeRuntimeVersionMarker(engineRoot(), 'codex');
  return binaryPath;
}

export async function findUsableLinuxRuntimeFallbackBinary(
  kind: LinuxRuntimeFallbackKind,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!app.isPackaged || process.platform !== 'linux') return null;
  const cachedPath = findCachedLinuxRuntimeFallbackBinary(kind, false);
  if (cachedPath) {
    const versionOutput = await readExecutableVersion(cachedPath, signal);
    if (versionOutput && parseBinaryVersionOutput(versionOutput, '')) return cachedPath;
  }
  return findSystemBinaryAsync(kind, signal);
}

export async function prepareLinuxRuntimeFallback(
  kind: LinuxRuntimeFallbackKind,
  options: { signal?: AbortSignal; download?: RunDownload } & FallbackDownloadCallbacks = {},
): Promise<{
  ready: boolean;
  binaryPath: string;
  installed: boolean;
  source: 'private' | 'legacy' | 'system' | 'installed';
  error?: string;
}> {
  if (!app.isPackaged || process.platform !== 'linux') {
    return { ready: false, binaryPath: '', installed: false, source: 'system', error: 'not_linux_packaged' };
  }

  const timeoutSignal = AbortSignal.timeout(STARTUP_INSTALL_TIMEOUT_MS);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  const privatePath = await findPrivateBinaryAsync(kind, signal);
  if (privatePath) return { ready: true, binaryPath: privatePath, installed: false, source: 'private' };

  const legacyPath = await migrateLegacyManagedBinary(kind, signal);
  if (legacyPath) return { ready: true, binaryPath: legacyPath, installed: false, source: 'legacy' };

  const systemPath = await findSystemBinaryAsync(kind, signal);
  if (systemPath) return { ready: true, binaryPath: systemPath, installed: false, source: 'system' };

  if (signal.aborted) throw new Error(`${kind} install cancelled`);
  const callbacks: FallbackDownloadCallbacks = {
    onProgress: options.onProgress,
    onRetry: options.onRetry,
    onVerifying: options.onVerifying,
  };
  const binaryPath = kind === 'codex'
    ? await installCodexFromOfficialAsset(signal, callbacks, options.download)
    : await installClaudeFromOfficialAsset(signal, callbacks, options.download);
  return { ready: true, binaryPath, installed: true, source: 'installed' };
}
