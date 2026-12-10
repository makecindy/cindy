import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  FEISHU_LOCAL_REQUIRED_SCOPES,
  isValidImageRef,
  isValidVerificationUrl,
  isVersionSupported,
  mapCliFailure,
  parseAuthStatus,
  parseUpdateCheck,
  parseVersionOutput,
} from './descriptor.js';
import type {
  FeishuLocalAuthState,
  FeishuLocalBinaryProbe,
  FeishuLocalCliResult,
  FeishuLocalConnectInput,
  FeishuLocalHostPort,
  FeishuLocalImageHandoff,
  FeishuLocalOperationBinding,
  FeishuLocalReasonCode,
  FeishuLocalSetupInput,
  FeishuLocalUpdateProbe,
} from './types.js';

const MAX_OUTPUT_BYTES = 1024 * 1024;
export const FEISHU_LOCAL_MAX_ARCHIVE_CONTENT_BYTES = 2 * 1024 * 1024;
export const FEISHU_LOCAL_TERMINATION_GRACE_MS = 1_000;

export interface FeishuLocalNodeLauncherChild {
  stdout: {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
    once?(event: 'end', listener: () => void): unknown;
  };
  stderr: {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
    once?(event: 'end', listener: () => void): unknown;
  };
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'close', listener: (code: number | null, signal: string | null) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export type FeishuLocalNodeLauncher = (
  entrypoint: string,
  argv: string[],
  env: Record<string, string | undefined>,
  cwd: string,
) => FeishuLocalNodeLauncherChild;

type CredentialWriter = (value: string, assertCanCommit: () => void) => Promise<void>;

export interface NodeFeishuLocalPortOptions {
  platform?: string;
  homeDir: string;
  profileDir: string;
  deviceId(): string | Promise<string>;
  credentials: {
    read(): Promise<string | null>;
    write: CredentialWriter;
    bind?(): BoundCredentials | null;
  };
  ownerBinding?(): FeishuLocalOperationBinding | null;
  resolveManagedImage(
    imageRef: string,
    operation?: FeishuLocalOperationBinding,
  ): Promise<{ absPath: string; mimeType: string } | null>;
  managedBinaryPath?: string;
  additionalBinaryPaths?: readonly string[];
  shellNvmBin?: string;
  requestSetup?: (input: FeishuLocalSetupInput) => Promise<{ ok: boolean; reasonCode?: FeishuLocalReasonCode; message?: string }>;
  spawnFn?: typeof spawn;
  nodeLauncher?: FeishuLocalNodeLauncher;
}

interface ArchiveFile { rel: string; data: string }
interface CredentialArchive { v: 1; files: ArchiveFile[] }
interface BoundCredentials {
  read(): Promise<string | null>;
  write: CredentialWriter;
  assertCurrent(): void;
}

interface CredentialSnapshot {
  archive: string | null;
  loginGeneration: string;
}

class OwnerBindingChangedError extends Error {}

function assertBound(bound: BoundCredentials): void {
  try {
    bound.assertCurrent();
  } catch {
    throw new OwnerBindingChangedError('owner binding changed');
  }
}

function assertOperation(operation?: FeishuLocalOperationBinding): void {
  if (!operation) return;
  try {
    operation.assertCurrent();
  } catch {
    throw new OwnerBindingChangedError('owner binding changed');
  }
}

function withCredentialAssertions(
  bound: BoundCredentials,
  operation?: FeishuLocalOperationBinding,
  assertInput?: () => void,
): BoundCredentials {
  if (!operation && !assertInput) return bound;
  return {
    read: bound.read,
    write: bound.write,
    assertCurrent: () => {
      bound.assertCurrent();
      operation?.assertCurrent();
      assertInput?.();
    },
  };
}

function setupRequiredCliResult(): FeishuLocalCliResult {
  return { ok: false, stdout: '', stderr: '', exitCode: -1, reasonCode: 'SETUP_REQUIRED' };
}

function createCredentialHome(profileDir: string, kind: 'home' | 'login'): Promise<string> {
  return fs.mkdtemp(path.join(profileDir, `feishu-local-${kind}-${process.pid}-`));
}

async function removeCredentialHome(home: string): Promise<void> {
  await fs.rm(home, { recursive: true, force: true }).catch(() => {});
}

function credentialHomeOwnerExited(pid: number): boolean {
  if (pid === process.pid || pid > 0x7fff_ffff) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

async function reapAbandonedCredentialHomes(profileDir: string): Promise<void> {
  const root = await fs.realpath(profileDir).catch(() => null);
  if (!root) return;
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const userId = process.geteuid?.();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = /^feishu-local-(?:home|login)-([1-9]\d{0,9})-[A-Za-z0-9]{6}$/.exec(entry.name);
    if (!match || !credentialHomeOwnerExited(Number(match[1]))) continue;
    const home = path.join(root, entry.name);
    const info = await fs.lstat(home).catch(() => null);
    if (!info?.isDirectory() || (userId !== undefined && info.uid !== userId)) continue;
    if (await fs.realpath(home).catch(() => null) !== home) continue;
    await removeCredentialHome(home);
  }
}

const credentialQueues = new Map<string, Promise<void>>();

async function withCredentialQueue<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = credentialQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const next = previous.then(() => gate);
  credentialQueues.set(key, next);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (credentialQueues.get(key) === next) credentialQueues.delete(key);
  }
}

function platformOf(options: NodeFeishuLocalPortOptions): string {
  return options.platform ?? process.platform;
}

function selectedNvmBin(home: string, shellNvmBin?: string): string | undefined {
  const versions = path.resolve(home, '.nvm', 'versions', 'node');
  const runningNodeBin = path.basename(process.execPath) === 'node' ? path.dirname(process.execPath) : undefined;
  for (const bin of [runningNodeBin, process.env.NVM_BIN, shellNvmBin]) {
    if (!bin || !path.isAbsolute(bin) || bin.includes(path.delimiter)) continue;
    const parts = path.relative(versions, bin).split(path.sep);
    if (parts.length === 2 && /^v\d+\.\d+\.\d+$/.test(parts[0]) && parts[1] === 'bin') {
      return path.join(versions, parts[0], 'bin');
    }
  }
}

async function hasNvmCli(home: string, bin: string, cli: string): Promise<boolean> {
  try {
    const node = path.join(bin, 'node');
    const [realHome, realBin, realNode, realCli] = await Promise.all([
      fs.realpath(home), fs.realpath(bin), fs.realpath(node), fs.realpath(cli),
    ]);
    if (realBin !== path.join(realHome, path.relative(home, bin)) || realNode !== path.join(realBin, 'node')) return false;
    const relativeCli = path.relative(path.dirname(realBin), realCli);
    if (!relativeCli || relativeCli === '..' || relativeCli.startsWith('..' + path.sep) || path.isAbsolute(relativeCli)) return false;
    const [nodeStat, cliStat] = await Promise.all([fs.stat(realNode), fs.stat(realCli)]);
    if (!nodeStat.isFile() || !cliStat.isFile()) return false;
    await Promise.all([fs.access(realNode, fsConstants.X_OK), fs.access(realCli, fsConstants.X_OK)]);
    return true;
  } catch {
    return false;
  }
}

function configDir(home: string, platform: string): string {
  if (platform === 'win32') return path.join(home, 'AppData', 'Roaming', 'lark-cli');
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'lark-cli');
  return path.join(home, '.config', 'lark-cli');
}

function baseEnv(home: string, platform: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  const windows = platform === 'win32';
  for (const [key, value] of Object.entries(process.env)) {
    const cliOverride = windows
      ? key.toUpperCase().startsWith('LARKSUITE_CLI_')
      : key.startsWith('LARKSUITE_CLI_');
    if (!cliOverride) env[key] = value;
  }
  env.HOME = home;
  env.XDG_CONFIG_HOME = path.join(home, '.config');
  if (platform === 'win32') {
    env.USERPROFILE = home;
    env.APPDATA = path.join(home, 'AppData', 'Roaming');
  }
  return env;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first < 0 || last <= first) return null;
  try {
    const value: unknown = JSON.parse(raw.slice(first, last + 1));
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function normalizedArchive(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as Partial<CredentialArchive>;
    if (parsed.v !== 1 || !Array.isArray(parsed.files)) return null;
    const files = parsed.files
      .filter((file): file is ArchiveFile => !!file && typeof file.rel === 'string' && typeof file.data === 'string')
      .map(file => ({ rel: file.rel, data: file.data }))
      .sort((a, b) => a.rel.localeCompare(b.rel));
    return JSON.stringify({ v: 1, files });
  } catch {
    return null;
  }
}

function sameCredentialArchive(a: string, b: string): boolean {
  const left = normalizedArchive(a);
  const right = normalizedArchive(b);
  return left !== null && left === right;
}

function archiveFingerprint(archive: string | null): string | null {
  return archive === null ? null : createHash('sha256').update(archive).digest('hex');
}

async function archiveDir(dir: string): Promise<string | null> {
  const files: ArchiveFile[] = [];
  let total = 0;
  async function walk(current: string, relPrefix: string): Promise<void> {
    let entries;
    try { entries = await fs.readdir(current, { withFileTypes: true }); }
    catch (error) {
      if (current === dir && (error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute, rel);
      } else if (entry.isFile()) {
        const data = await fs.readFile(absolute);
        total += data.byteLength;
        if (total > FEISHU_LOCAL_MAX_ARCHIVE_CONTENT_BYTES || files.length >= 64) throw new Error('credential archive too large');
        files.push({ rel, data: data.toString('base64') });
      }
    }
  }
  await walk(dir, '');
  return files.length ? JSON.stringify({ v: 1, files } satisfies CredentialArchive) : null;
}

async function materializeDir(raw: string, target: string): Promise<void> {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object') throw new Error('invalid credential archive');
  const archive = parsed as Partial<CredentialArchive>;
  if (archive.v !== 1 || !Array.isArray(archive.files)) throw new Error('invalid credential archive');
  await fs.mkdir(target, { recursive: true, mode: 0o700 });
  for (const file of archive.files) {
    if (!file || typeof file.rel !== 'string' || typeof file.data !== 'string' ||
      file.rel.includes('\0') || file.rel.startsWith('/') || file.rel.includes('..') || path.isAbsolute(file.rel)) {
      throw new Error('invalid credential archive path');
    }
    const dest = path.resolve(target, file.rel);
    const rel = path.relative(target, dest);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('invalid credential archive path');
    await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    await fs.writeFile(dest, Buffer.from(file.data, 'base64'), { mode: 0o600 });
  }
}

function cliFailure(result: FeishuLocalCliResult): { ok: false; reasonCode: FeishuLocalReasonCode; message: string } {
  if (result.reasonCode) return { ok: false, reasonCode: result.reasonCode, message: 'Feishu CLI command failed; raw output was withheld.' };
  const mapped = mapCliFailure(result.stdout, result.stderr, result.exitCode);
  return { ok: false, reasonCode: mapped.reasonCode, message: mapped.message };
}

function authStateFromStatus(result: FeishuLocalCliResult): FeishuLocalAuthState | null {
  if (!result.ok || result.outputTruncated) return null;
  const parsed = parseAuthStatus(result.stdout);
  const scopes = parsed.scope ? parsed.scope.split(/\s+/).filter(Boolean) : [];
  let state: FeishuLocalAuthState['state'] = 'ready';
  if (!parsed.available || parsed.tokenStatus === 'expired') state = 'missing';
  else if (!FEISHU_LOCAL_REQUIRED_SCOPES.every(scope => scopes.includes(scope))) state = 'scope_missing';
  return {
    state,
    identity_alias: parsed.userName,
    scopes,
    ...(state === 'missing' ? { reason_code: 'NOT_AUTHORIZED' as const } : {}),
    ...(state === 'scope_missing' ? { reason_code: 'SCOPE_MISSING' as const } : {}),
  };
}

export function createNodeFeishuLocalPort(options: NodeFeishuLocalPortOptions): FeishuLocalHostPort {
  const platform = platformOf(options);
  const spawnFn = options.spawnFn ?? spawn;
  const queueKey = path.resolve(options.profileDir);
  const nvmBin = platform === 'darwin' || platform === 'linux' ? selectedNvmBin(options.homeDir, options.shellNvmBin) : undefined;
  const nvmCli = nvmBin && path.join(nvmBin, 'lark-cli');
  let cachedProbe: { expiresAt: number; value: FeishuLocalBinaryProbe } | null = null;
  let loginGeneration = randomUUID();
  let knownArchiveFingerprint: string | null | undefined;

  function currentCredentials(): BoundCredentials | null {
    const bound = options.credentials.bind?.();
    if (bound === null) return null;
    if (bound) return bound;
    return {
      read: options.credentials.read,
      write: options.credentials.write,
      assertCurrent: () => {},
    };
  }

  async function readBound(bound: BoundCredentials): Promise<string | null> {
    assertBound(bound);
    const value = await bound.read().catch(() => null);
    assertBound(bound);
    return value;
  }

  async function readCredentialSnapshot(bound: BoundCredentials): Promise<CredentialSnapshot> {
    const archive = await readBound(bound);
    const fingerprint = archiveFingerprint(archive);
    if (knownArchiveFingerprint !== undefined && knownArchiveFingerprint !== fingerprint) {
      loginGeneration = randomUUID();
    }
    knownArchiveFingerprint = fingerprint;
    return { archive, loginGeneration };
  }

  async function commitCredentialArchive(
    bound: BoundCredentials,
    expected: CredentialSnapshot,
    archive: string,
    kind: 'refresh' | 'setup',
  ): Promise<boolean> {
    return withCredentialQueue(queueKey, async () => {
      const current = await readCredentialSnapshot(bound);
      if (current.loginGeneration !== expected.loginGeneration) return false;
      if (kind === 'refresh' && current.archive !== expected.archive) return false;
      const assertCanCommit = () => assertBound(bound);
      assertCanCommit();
      await bound.write(archive, assertCanCommit).catch(error => {
        assertCanCommit();
        throw error;
      });
      knownArchiveFingerprint = archiveFingerprint(archive);
      if (kind === 'setup') loginGeneration = randomUUID();
      assertBound(bound);
      return true;
    });
  }

  function isWindowsCmdShim(binary: string): boolean {
    return platform === 'win32' && path.extname(binary).toLowerCase() === '.cmd';
  }

  async function resolveWindowsCmdShim(
    binary: string,
    assertBeforeLaunch?: () => void,
  ): Promise<string | null> {
    let raw: string;
    try {
      raw = await fs.readFile(binary, 'utf8');
    } catch {
      return null;
    }
    assertBeforeLaunch?.();
    const match = raw.match(/"%(?:~dp0|dp0%)([^"\r\n]*\.js)"/i);
    if (!match) return null;
    const parts = match[1].split(/[\\/]+/).filter(Boolean);
    const target = path.resolve(path.dirname(binary), ...parts);
    const homeRoot = path.resolve(options.homeDir);
    const relative = path.relative(homeRoot, target);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
    try {
      await fs.access(target, fsConstants.R_OK);
    } catch {
      return null;
    }
    assertBeforeLaunch?.();
    return target;
  }

  async function spawnCli(
    binary: string,
    argv: string[],
    env: Record<string, string | undefined>,
    cwd: string,
    timeoutMs: number,
    assertBeforeLaunch?: () => void,
    signal?: AbortSignal,
  ): Promise<FeishuLocalCliResult> {
    let child: FeishuLocalNodeLauncherChild;
    if (isWindowsCmdShim(binary)) {
      const entrypoint = await resolveWindowsCmdShim(binary, assertBeforeLaunch);
      const launcher = options.nodeLauncher;
      if (!entrypoint || !launcher) {
        return {
          ok: false,
          stdout: '',
          stderr: '',
          exitCode: -1,
          reasonCode: 'CLI_FAILED',
        };
      }
      assertBeforeLaunch?.();
      signal?.throwIfAborted();
      child = launcher(entrypoint, argv, env, cwd);
    } else {
      const cliEnv = nvmBin && binary === nvmCli
        ? { ...env, PATH: [nvmBin, env.PATH].filter(Boolean).join(path.delimiter) }
        : env;
      assertBeforeLaunch?.();
      signal?.throwIfAborted();
      child = spawnFn(binary, argv, {
        cwd,
        env: cliEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      }) as unknown as FeishuLocalNodeLauncherChild;
    }
    return new Promise<FeishuLocalCliResult>((resolve) => {
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      let outputTruncated = false;
      let settled = false;
      let termination: 'timeout' | 'abort' | undefined;
      let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
      const pushBounded = (chunks: Buffer[], chunk: Buffer | string, used: number): number => {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        const room = MAX_OUTPUT_BYTES - used;
        if (room <= 0) {
          outputTruncated = true;
          return used;
        }
        if (buffer.byteLength > room) {
          chunks.push(buffer.subarray(0, room));
          outputTruncated = true;
          return MAX_OUTPUT_BYTES;
        }
        chunks.push(buffer);
        return used + buffer.byteLength;
      };
      const terminate = (cause: 'timeout' | 'abort') => {
        if (settled || termination) return;
        termination = cause;
        clearTimeout(timer);
        try { child.kill('SIGTERM'); } catch { }
        if (settled) return;
        forceKillTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { }
          finish(-1);
        }, FEISHU_LOCAL_TERMINATION_GRACE_MS);
      };
      const onAbort = () => terminate('abort');
      const timer = setTimeout(() => terminate('timeout'), timeoutMs);
      child.stdout.on('data', (chunk: Buffer | string) => {
        outBytes = pushBounded(stdout, chunk, outBytes);
      });
      child.stderr.on('data', (chunk: Buffer | string) => {
        errBytes = pushBounded(stderr, chunk, errBytes);
      });
      const finish = (exitCode: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        signal?.removeEventListener('abort', onAbort);
        resolve({
          ok: exitCode === 0 && !termination && !outputTruncated,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
          exitCode: termination ? -1 : exitCode,
          ...(termination || outputTruncated ? { reasonCode: 'CLI_FAILED' as const } : {}),
          ...(termination === 'timeout' ? { timedOut: true as const } : {}),
          ...(outputTruncated ? { outputTruncated: true as const } : {}),
        });
      };
      child.on('error', () => finish(-1));
      child.on('close', code => finish(typeof code === 'number' ? code : -1));
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  async function resolveBinary(): Promise<{ path: string; source: 'managed' | 'fixed-path' } | null> {
    const home = options.homeDir;
    const fixed = platform === 'win32'
      ? [
          path.join(home, 'AppData', 'Local', 'pnpm', 'lark-cli.exe'),
          path.join(home, 'AppData', 'Local', 'pnpm', 'lark-cli.cmd'),
          path.join(home, 'AppData', 'Roaming', 'npm', 'lark-cli.cmd'),
          path.join(home, 'AppData', 'Roaming', 'npm', 'lark-cli.exe'),
          path.join(home, '.local', 'share', 'pnpm', 'bin', 'lark-cli'),
        ]
      : [
          path.join(home, '.local', 'share', 'pnpm', 'lark-cli'),
          path.join(home, 'Library', 'pnpm', 'lark-cli'),
          path.join(home, '.local', 'share', 'pnpm', 'bin', 'lark-cli'),
          path.join(home, '.local', 'bin', 'lark-cli'),
          '/opt/homebrew/bin/lark-cli',
          '/usr/local/bin/lark-cli',
        ];
    const managed = options.managedBinaryPath ? [options.managedBinaryPath] : [];
    const candidates: Array<{ path: string; source: 'managed' | 'fixed-path' }> = [
      ...managed.map(item => ({ path: item, source: 'managed' as const })),
      ...(options.additionalBinaryPaths ?? []).map(item => ({ path: item, source: 'fixed-path' as const })),
      ...fixed.map(item => ({ path: item, source: 'fixed-path' as const })),
    ];
    for (const candidate of candidates) {
      try {
        await fs.access(candidate.path, fsConstants.X_OK);
        return candidate;
      } catch {
      }
    }
    if (nvmBin && nvmCli && await hasNvmCli(home, nvmBin, nvmCli)) {
      return { path: nvmCli, source: 'fixed-path' };
    }
    return null;
  }

  async function resolveBoundBinary(
    bound: BoundCredentials,
  ): Promise<{ path: string; source: 'managed' | 'fixed-path' } | null> {
    assertBound(bound);
    const resolved = await resolveBinary();
    assertBound(bound);
    return resolved;
  }

  async function spawnBoundCli(
    bound: BoundCredentials,
    binary: string,
    argv: string[],
    env: Record<string, string | undefined>,
    cwd: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<FeishuLocalCliResult> {
    assertBound(bound);
    const spawnResult = await spawnCli(binary, argv, env, cwd, timeoutMs, () => assertBound(bound), signal);
    assertBound(bound);
    return spawnResult;
  }

  async function probeVersion(binary: string, assertCurrent: () => void, signal?: AbortSignal): Promise<string | null> {
    const result = await spawnCli(binary, ['--version'], baseEnv(options.homeDir, platform), options.profileDir, 10_000, assertCurrent, signal);
    signal?.throwIfAborted();
    assertCurrent();
    return result.ok ? parseVersionOutput(result.stdout) : null;
  }

  async function supportsCredentialProfile(bound: BoundCredentials, binary: string, signal?: AbortSignal): Promise<boolean> {
    return isVersionSupported(await probeVersion(binary, () => assertBound(bound), signal));
  }

  async function probeBinary(operation?: FeishuLocalOperationBinding, signal?: AbortSignal): Promise<FeishuLocalBinaryProbe> {
    signal?.throwIfAborted();
    const now = Date.now();
    if (cachedProbe && cachedProbe.expiresAt > now) return cachedProbe.value;
    try {
      const resolved = await resolveBinary();
      signal?.throwIfAborted();
      if (!resolved) {
        const value: FeishuLocalBinaryProbe = { installed: false, binary_source: 'unavailable', version: null, version_supported: false };
        cachedProbe = { expiresAt: now + 60_000, value };
        return value;
      }
      const version = await probeVersion(resolved.path, () => assertOperation(operation), signal);
      signal?.throwIfAborted();
      const value: FeishuLocalBinaryProbe = {
        installed: true,
        binary_source: resolved.source,
        version,
        version_supported: isVersionSupported(version),
      };
      cachedProbe = { expiresAt: now + 60_000, value };
      return value;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof OwnerBindingChangedError) {
        return { installed: false, binary_source: 'unavailable', version: null, version_supported: false };
      }
      throw error;
    }
  }

  async function withMaterializedProfile(
    bound: BoundCredentials,
    run: (home: string) => Promise<FeishuLocalCliResult>,
  ): Promise<FeishuLocalCliResult | null> {
    let snapshot: CredentialSnapshot | null;
    let tempHome: string | null = null;
    try {
      assertBound(bound);
      snapshot = await withCredentialQueue(queueKey, async () => {
        const expected = await readCredentialSnapshot(bound);
        if (!expected.archive) return null;
        tempHome = await createCredentialHome(queueKey, 'home');
        assertBound(bound);
        await materializeDir(expected.archive, configDir(tempHome, platform));
        return expected;
      });
      assertBound(bound);
    } catch {
      if (tempHome) await removeCredentialHome(tempHome);
      return null;
    }
    const home = tempHome;
    if (!snapshot?.archive || !home) return null;
    try {
      assertBound(bound);
      const result = await run(home);
      assertBound(bound);
      if (result.ok) {
        const refreshed = await archiveDir(configDir(home, platform)).catch(() => null);
        if (refreshed && !sameCredentialArchive(refreshed, snapshot.archive)) {
          await commitCredentialArchive(bound, snapshot, refreshed, 'refresh').catch(() => {});
        }
      }
      return result;
    } catch (error) {
      if (error instanceof OwnerBindingChangedError) return null;
      throw error;
    } finally {
      await removeCredentialHome(home);
    }
  }

  return {
    bindOperation: kind => {
      const owner = options.ownerBinding
        ? options.ownerBinding()
        : { ownerKey: 'local', assertCurrent: () => {} };
      if (!owner || kind !== 'write') return owner;
      const generation = loginGeneration;
      return {
        ownerKey: owner.ownerKey,
        loginGeneration: generation,
        assertCurrent: () => {
          owner.assertCurrent();
          if (loginGeneration !== generation) throw new OwnerBindingChangedError('Feishu login changed');
        },
      };
    },

    deviceId: () => options.deviceId(),

    probeBinary,

    async readAuth(operation?: FeishuLocalOperationBinding, signal?: AbortSignal): Promise<FeishuLocalAuthState> {
      try {
        signal?.throwIfAborted();
        assertOperation(operation);
        const rawBound = currentCredentials();
        const bound = rawBound
          ? withCredentialAssertions(rawBound, operation, signal ? () => signal.throwIfAborted() : undefined)
          : null;
        await reapAbandonedCredentialHomes(queueKey);
        signal?.throwIfAborted();
        const resolved = await (bound ? resolveBoundBinary(bound) : resolveBinary());
        signal?.throwIfAborted();
        if (!resolved) return { state: 'missing', identity_alias: null, scopes: [], reason_code: 'LOCAL_CLI_NOT_INSTALLED' };
        if (!bound) return { state: 'missing', identity_alias: null, scopes: [], reason_code: 'SETUP_UNAVAILABLE' };
        const raw = await withCredentialQueue(queueKey, () => readBound(bound)).catch(() => null);
        signal?.throwIfAborted();
        if (!raw) return { state: 'missing', identity_alias: null, scopes: [], reason_code: 'SETUP_REQUIRED' };
        if (!await supportsCredentialProfile(bound, resolved.path, signal)) {
          return { state: 'missing', identity_alias: null, scopes: [], reason_code: 'LOCAL_CLI_VERSION_UNSUPPORTED' };
        }
        const result = await withMaterializedProfile(bound, async home =>
          spawnBoundCli(bound, resolved.path, ['auth', 'status', '--json'], baseEnv(home, platform), options.profileDir, 15_000, signal));
        signal?.throwIfAborted();
        assertOperation(operation);
        const auth = result ? authStateFromStatus(result) : null;
        return auth ?? { state: 'missing', identity_alias: null, scopes: [], reason_code: result ? cliFailure(result).reasonCode : 'SETUP_REQUIRED' };
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof OwnerBindingChangedError) {
          return { state: 'missing', identity_alias: null, scopes: [], reason_code: 'SETUP_REQUIRED' };
        }
        throw error;
      }
    },

    async checkUpdate(operation?: FeishuLocalOperationBinding): Promise<FeishuLocalUpdateProbe | null> {
      try {
        const resolved = await resolveBinary();
        if (!resolved) return null;
        const result = await spawnCli(resolved.path, ['update', '--check', '--json'], baseEnv(options.homeDir, platform), options.profileDir, 30_000, () => assertOperation(operation));
        return result.ok ? parseUpdateCheck(result.stdout) : null;
      } catch (error) {
        if (error instanceof OwnerBindingChangedError) return null;
        throw error;
      }
    },

    async runCli(invocation): Promise<FeishuLocalCliResult> {
      const operation = invocation.operation;
      try {
        assertOperation(operation);
        const rawBound = invocation.withCredential ? currentCredentials() : null;
        const bound = rawBound ? withCredentialAssertions(rawBound, operation) : null;
        if (invocation.withCredential) await reapAbandonedCredentialHomes(queueKey);
        const resolved = await (bound ? resolveBoundBinary(bound) : resolveBinary());
        if (!resolved) {
          return { ok: false, stdout: '', stderr: '', exitCode: -1, reasonCode: 'LOCAL_CLI_NOT_INSTALLED' };
        }
        if (!invocation.withCredential) {
          const result = await spawnCli(resolved.path, invocation.argv, baseEnv(options.homeDir, platform), invocation.cwd ?? options.profileDir, invocation.timeoutMs ?? 30_000, () => assertOperation(operation));
          assertOperation(operation);
          return result;
        }
        if (!bound) return setupRequiredCliResult();
        if (!await supportsCredentialProfile(bound, resolved.path)) {
          return { ok: false, stdout: '', stderr: '', exitCode: -1, reasonCode: 'LOCAL_CLI_VERSION_UNSUPPORTED' };
        }
        const result = await withMaterializedProfile(bound, async home =>
          spawnBoundCli(bound, resolved.path, invocation.argv, baseEnv(home, platform), invocation.cwd ?? options.profileDir, invocation.timeoutMs ?? 30_000));
        assertOperation(operation);
        return result ?? setupRequiredCliResult();
      } catch (error) {
        if (error instanceof OwnerBindingChangedError) return setupRequiredCliResult();
        throw error;
      }
    },

    async resolveImage(imageRef: string, operation?: FeishuLocalOperationBinding): Promise<FeishuLocalImageHandoff> {
      assertOperation(operation);
      if (!isValidImageRef(imageRef)) throw new Error('invalid managed image reference');
      const resolved = await options.resolveManagedImage(imageRef, operation);
      assertOperation(operation);
      if (!resolved || !resolved.mimeType.startsWith('image/')) throw new Error('managed image reference rejected');
      const tempDir = await fs.mkdtemp(path.join(options.profileDir, 'feishu-local-image-'));
      try {
        assertOperation(operation);
        const basename = path.basename(resolved.absPath).replace(/[^A-Za-z0-9._-]/g, '_');
        const relativePath = basename || 'image.png';
        await fs.copyFile(resolved.absPath, path.join(tempDir, relativePath));
        assertOperation(operation);
        return {
          cwd: tempDir,
          relativePath,
          async cleanup() { await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {}); },
        };
      } catch (error) {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    },

    async requestSetup(input: FeishuLocalSetupInput) {
      if (!options.requestSetup) {
        return { ok: false as const, reasonCode: 'SETUP_UNAVAILABLE' as const, message: 'A native setup card is unavailable in this host.' };
      }
      return options.requestSetup(input);
    },

    async connect(input: FeishuLocalConnectInput) {
      const mode = input.mode ?? 'login';
      const { signal } = input;
      try {
        assertOperation(input.operation);
        const bound = currentCredentials();
        if (!bound) return { ok: false as const, reasonCode: 'SETUP_UNAVAILABLE' as const };
        const connectBound = withCredentialAssertions(bound, input.operation, () => {
          signal?.throwIfAborted();
          input.assertCurrent?.();
        });
        assertBound(connectBound);
        await reapAbandonedCredentialHomes(queueKey);
        const expected = await withCredentialQueue(queueKey, () => readCredentialSnapshot(connectBound));
        const resolved = await resolveBoundBinary(connectBound);
        if (!resolved) return { ok: false as const, reasonCode: 'LOCAL_CLI_NOT_INSTALLED' as const };
        const binary = resolved.path;
        if (!await supportsCredentialProfile(connectBound, binary, signal)) {
          return { ok: false as const, reasonCode: 'LOCAL_CLI_VERSION_UNSUPPORTED' as const };
        }
        const setupHome = await createCredentialHome(queueKey, 'login');
        try {
          assertBound(connectBound);
          const env = baseEnv(setupHome, platform);
          const profileDir = configDir(setupHome, platform);
          if (mode === 'import-terminal') {
            const terminalArchive = await archiveDir(configDir(options.homeDir, platform));
            assertBound(connectBound);
            if (!terminalArchive) return { ok: false as const, reasonCode: 'NOT_AUTHORIZED' as const, message: 'Feishu CLI profile was not created.' };
            await materializeDir(terminalArchive, profileDir);
          } else {
            const start = await spawnBoundCli(connectBound, binary,
              ['auth', 'login', '--domain', 'sheets,drive', '--no-wait', '--json'],
              env, options.profileDir, 30_000, signal);
            if (!start.ok) return cliFailure(start);
            const payload = parseJsonObject(start.stdout);
            const url = typeof payload?.verification_url === 'string' ? payload.verification_url : null;
            const deviceCode = typeof payload?.device_code === 'string' ? payload.device_code : null;
            if (!url || !deviceCode || !isValidVerificationUrl(url)) {
              return { ok: false as const, reasonCode: 'CLI_FAILED' as const, message: 'Feishu CLI did not return a valid device authorization URL.' };
            }
            try {
              if (input.onAuthorizationUrl) await input.onAuthorizationUrl(url);
            } catch {
              return { ok: false as const, reasonCode: 'SETUP_UNAVAILABLE' as const, message: 'Feishu Local CLI setup was cancelled or unavailable.' };
            }
            assertBound(connectBound);
            const complete = await spawnBoundCli(connectBound, binary,
              ['auth', 'login', '--device-code', deviceCode, '--json'],
              env, options.profileDir, 10 * 60_000, signal);
            if (!complete.ok) return cliFailure(complete);
          }
          const status = await spawnBoundCli(connectBound, binary, ['auth', 'status', '--json'],
            env, options.profileDir, 15_000, signal);
          const auth = authStateFromStatus(status);
          if (!auth || auth.state !== 'ready') {
            return { ok: false as const, reasonCode: auth?.reason_code ?? (status.ok ? 'NOT_AUTHORIZED' : cliFailure(status).reasonCode) };
          }
          assertBound(connectBound);
          const archive = await archiveDir(profileDir);
          assertBound(connectBound);
          if (!archive) return { ok: false as const, reasonCode: 'NOT_AUTHORIZED' as const, message: 'Feishu CLI profile was not created.' };
          if (input.beforeCommit) await input.beforeCommit();
          assertBound(connectBound);
          if (!await commitCredentialArchive(connectBound, expected, archive, 'setup')) {
            return { ok: false as const, reasonCode: 'SETUP_REQUIRED' as const, message: 'Feishu CLI credentials changed; retry setup.' };
          }
          assertBound(connectBound);
          return { ok: true as const };
        } finally {
          await removeCredentialHome(setupHome);
        }
      } catch {
        return { ok: false as const, reasonCode: 'SETUP_UNAVAILABLE' as const, message: 'Feishu Local CLI setup could not be completed.' };
      }
    },
  };
}
