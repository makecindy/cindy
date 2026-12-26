import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import net from 'node:net';
import { readBoundedFileNoFollow, readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';
import { createLogger } from '../logger.js';

const log = createLogger('browser-native');

type WindowsManifestReader = (key: string) => string | null;

export interface NativeBindingOptions {
  hostName: string;
  binaryDir: string;
  platform?: NodeJS.Platform;
  arch?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  root?: string;
  registrationKey?: string;
  confirmTakeover?(): Promise<boolean>;
  assertCurrent?(): void;
  admit?(): void;
  loadWindowsManifestReader?(): Promise<WindowsManifestReader | undefined>;
  profiles?: string[];
  run?: (
    file: string,
    args: string[],
    options: { windowsHide: boolean; timeout: number },
  ) => Promise<unknown>;
}

export type NativeBindingState = 'preparing' | 'ready' | 'unavailable';

interface NativeInstallRequest {
  takeover?: boolean;
  admit?(): void;
}

export interface NativeBinding {
  readonly token: string;
  install(
    port: number,
    extensionIds: readonly string[],
    options?: NativeInstallRequest,
  ): Promise<{ ok: true } | { ok: false; error: 'NATIVE_BINDING_UNAVAILABLE'; reason: string }>;
  close(): Promise<void>;
  status(): NativeBindingState;
}

function registryReadFailureCode(error: unknown): string {
  if (error instanceof Error) {
    switch (error.message) {
      case 'REGISTRY_READ_TIMEOUT':
      case 'REGISTRY_READ_PARSE_FAILED':
      case 'REGISTRY_READ_INVALID':
      case 'REGISTRY_READ_INCOMPLETE':
      case 'NATIVE_PATH_UNSAFE':
        return error.message;
    }
    if (error instanceof SyntaxError) return 'REGISTRY_READ_PARSE_FAILED';
  }
  if ((error as { killed?: boolean })?.killed === true
      || (error as NodeJS.ErrnoException)?.code === 'ETIMEDOUT') return 'REGISTRY_READ_TIMEOUT';
  return 'REGISTRY_READ_FAILED';
}

function nativeBinarySourceCandidates(
  binaryDir: string,
  platform: NodeJS.Platform,
  arch: string,
  binaryName: string,
): string[] {
  const primary = path.join(binaryDir, platform + '-' + arch, binaryName);
  if (platform === 'win32' && arch === 'arm64') {
    return [primary, path.join(binaryDir, 'win32-x64', binaryName)];
  }
  return [primary];
}

export function nativeBindingRoot(
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv,
): string {
  const base =
    platform === 'darwin'
      ? path.join(home, 'Library/Application Support')
      : platform === 'win32'
        ? env.LOCALAPPDATA || path.join(home, 'AppData/Local')
        : path.join(home, '.local/share');
  return path.join(base, 'Cindy', 'browser-native');
}

export function createNativeBinding(options: NativeBindingOptions): NativeBinding {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const home = options.home ?? os.homedir();
  const env = options.env ?? process.env;
  const registrationRoot = options.root ?? nativeBindingRoot(platform, home, env);
  if (options.registrationKey !== undefined && !/^[a-f0-9]{64}$/.test(options.registrationKey))
    throw new Error('NATIVE_PATH_UNSAFE');
  const root = options.registrationKey ? path.join(registrationRoot, options.registrationKey) : registrationRoot;
  const registrationFile = path.join(registrationRoot, options.hostName + '.json');
  const windowsRegistryKeys = ['Google\\Chrome', 'Microsoft\\Edge', 'BraveSoftware\\Brave-Browser']
    .map(vendor => 'HKCU\\Software\\' + vendor + '\\NativeMessagingHosts\\' + options.hostName);
  const token = crypto.randomBytes(32).toString('hex');
  const run = options.run ?? (promisify(execFile) as NativeBindingOptions['run']);
  let config: string | null = null;
  let state: NativeBindingState = 'preparing';

  function assertAdmission(request?: NativeInstallRequest): void {
    try {
      options.admit?.();
      request?.admit?.();
    } catch (error) {
      throw new Error('NATIVE_ADMISSION_REFUSED', { cause: error });
    }
    options.assertCurrent?.();
  }

  interface CommittedFileIdentity {
    file: string;
    dev: bigint;
    ino: bigint;
  }

  async function pathExistsNoFollow(file: string): Promise<boolean> {
    try {
      await fs.lstat(file, { bigint: true });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  async function privateDirectory(dir: string, admit?: () => void, existingParent = false): Promise<void> {
    if (existingParent && !(await fs.lstat(path.dirname(dir), { bigint: true })).isDirectory())
      throw new Error('NATIVE_PATH_UNSAFE');
    admit?.();
    try {
      await fs.mkdir(dir, { recursive: !existingParent, mode: 0o700 });
    } catch (error) {
      if (!existingParent || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    admit?.();
    const stat = await fs.lstat(dir, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('NATIVE_PATH_UNSAFE');
    if (platform !== 'win32') {
      admit?.();
      await fs.chmod(dir, 0o700);
    }
  }

  async function atomic(
    admit: () => void,
    file: string,
    data: string | Buffer,
    mode = 0o600,
    onCommitted?: (identity: CommittedFileIdentity) => void,
  ): Promise<void> {
    admit();
    const tmp = file + '.' + crypto.randomUUID() + '.tmp';
    try {
      await fs.writeFile(tmp, data, { flag: 'wx', mode });
      const staged = await fs.lstat(tmp, { bigint: true });
      admit();
      await fs.rename(tmp, file);
      onCommitted?.({ file, dev: staged.dev, ino: staged.ino });
      admit();
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }

  async function queryWindowsManifests(): Promise<string[]> {
    const keys = Buffer.from(JSON.stringify(windowsRegistryKeys.map(key =>
      key.replace(/^HKCU/, 'HKEY_CURRENT_USER')))).toString('base64');
    const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$keys = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${keys}')) | ConvertFrom-Json
$values = @(foreach ($key in $keys) {
  $value = [Microsoft.Win32.Registry]::GetValue($key, '', $null)
  if ($null -ne $value) {
    if ($value -isnot [string]) { throw 'NATIVE_PATH_UNSAFE' }
    $value
  }
})
[Console]::Write((ConvertTo-Json -InputObject $values -Compress))
`;
    const powershell = path.join(env.SystemRoot || env.WINDIR || 'C:\\Windows',
      'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const result = await run!(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive',
      '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 10000 }) as { stdout: string };
    const values: unknown = JSON.parse(result.stdout.trim());
    if (!Array.isArray(values) || !values.every(file => typeof file === 'string' && file))
      throw new Error('NATIVE_PATH_UNSAFE');
    return values;
  }

  function isProfilePermissionError(error: unknown): boolean {
    return ['EPERM', 'EACCES', 'EROFS'].includes((error as NodeJS.ErrnoException)?.code ?? '');
  }

  async function registeredBinary(expectedBinary?: string, reader?: WindowsManifestReader,
    inaccessible?: Map<string, unknown>, profiles?: string[]): Promise<string | null> {
    const requiredFiles = new Set<string>();
    if (expectedBinary !== undefined && platform === 'win32') {
      let files: readonly string[];
      try {
        files = reader ? windowsRegistryKeys.map(reader).filter(file => file !== null) : await queryWindowsManifests();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EACCES' || (error as Error).message === 'NATIVE_PATH_UNSAFE') throw error;
        const timedOut = (error as { killed?: boolean }).killed === true;
        throw new Error(timedOut ? 'REGISTRY_READ_TIMEOUT' : 'REGISTRY_READ_FAILED');
      }
      for (const file of files) requiredFiles.add(file);
    }
    const files = new Set([registrationFile, ...requiredFiles,
      ...(platform === 'win32' ? [] : (profiles ?? await registrationProfiles()).map(profile =>
        path.join(profile, 'NativeMessagingHosts', options.hostName + '.json')))]);
    let matched: string | null = null;
    for (const file of files) {
      let text: string;
      try { text = (await readBoundedFileNoFollow(file, 65536))?.toString('utf8') ?? ''; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !requiredFiles.has(file)) continue;
        if (inaccessible && file !== registrationFile && isProfilePermissionError(error)) {
          inaccessible.set(file, error);
          continue;
        }
        throw error;
      }
      const target = (JSON.parse(text) as { path?: unknown }).path;
      if (typeof target !== 'string') throw new Error('NATIVE_PATH_UNSAFE');
      if (expectedBinary === undefined || (!inaccessible && target !== expectedBinary)) return target;
      if (matched === null || matched === expectedBinary) matched = target;
    }
    return matched;
  }

  function browserProfiles(): string[] {
    return (
      options.profiles ??
      (platform === 'darwin'
        ? [
            'Google/Chrome',
            'Google/Chrome for Testing',
            'Chromium',
            'Microsoft Edge',
            'BraveSoftware/Brave-Browser',
          ].map((p) => path.join(home, 'Library/Application Support', p))
        : [
            'google-chrome',
            'google-chrome-for-testing',
            'chromium',
            'microsoft-edge',
            'BraveSoftware/Brave-Browser',
          ].map((p) => path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), p)))
    );
  }

  async function registrationProfiles(skipped?: Map<string, unknown>): Promise<string[]> {
    const profiles = browserProfiles();
    if (platform !== 'darwin') return profiles;
    const eligible: string[] = [];
    for (const profile of profiles) {
      const file = path.join(profile, 'NativeMessagingHosts', options.hostName + '.json');
      try {
        if ((await fs.lstat(profile, { bigint: true })).isSymbolicLink()) {
          skipped?.set(file, new Error('NATIVE_PATH_UNSAFE'));
          continue;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        if (!isProfilePermissionError(error)) throw error;
        if (skipped) {
          skipped.set(file, error);
          continue;
        }
      }
      eligible.push(profile);
    }
    return eligible;
  }

  function portListening(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      const done = (value: boolean) => {
        socket.destroy();
        resolve(value);
      };
      socket.setTimeout(500, () => done(false));
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
    });
  }

  function isOwnRegistration(value: string | null): boolean {
    return value !== null
      && path.win32.normalize(value).toLowerCase() === path.win32.normalize(registrationFile).toLowerCase();
  }

  async function unregisterIfUnused(reader?: WindowsManifestReader): Promise<void> {
    const ours = path.join(root, 'cindy-browser-native' + (platform === 'win32' ? '.exe' : ''));
    const registered = await registeredBinary();
    if (registered !== null && registered !== ours) return;
    const dir = path.join(root, 'connections');
    const names = await fs.readdir(dir).catch(() => null);
    if (names === null) return;
    let anyLive = false;
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const port = Number(name.slice(0, -'.json'.length));
      if (Number.isInteger(port) && port > 0 && !(await portListening(port))) {
        await fs.rm(path.join(dir, name), { force: true }).catch(() => undefined);
      } else {
        anyLive = true;
      }
    }
    if (anyLive) return;
    if (platform === 'win32') {
      const reg = path.join(env.SystemRoot || env.WINDIR || 'C:\\Windows', 'System32', 'reg.exe');
      let currentValues: Map<string, string | null> | null = null;
      let readFailure: string | null = null;
      try {
        const values = await readWindowsRegistryValues(reader);
        if (values.size !== windowsRegistryKeys.length) {
          readFailure = 'REGISTRY_READ_INCOMPLETE';
        } else if (windowsRegistryKeys.some(key => values.get(key) === '')) {
          readFailure = 'REGISTRY_READ_EMPTY';
        } else if (windowsRegistryKeys.every(key => {
          const value = values.get(key);
          return value === null || (typeof value === 'string' && value.length > 0);
        })) {
          currentValues = values;
        } else {
          readFailure = 'REGISTRY_READ_INVALID';
        }
      } catch (error) {
        readFailure = registryReadFailureCode(error);
      }
      let keptEntries = currentValues === null;
      let keepRegistrationFile = currentValues === null;
      let failure: { stage: string; code: string } | null = readFailure === null
        ? null : { stage: 'registry-read', code: readFailure };
      if (currentValues !== null) {
        for (const key of windowsRegistryKeys) {
          const currentValue = currentValues.get(key) ?? null;
          if (!isOwnRegistration(currentValue)) {
            if (currentValue !== null) keptEntries = true;
            continue;
          }
          try {
            await run!(
              reg,
              [
                'DELETE',
                key,
                '/f',
              ],
              { windowsHide: true, timeout: 10000 },
            );
          } catch {
            keptEntries = true;
            keepRegistrationFile = true;
            if (!failure) failure = { stage: 'registry-delete', code: 'REGISTRY_DELETE_FAILED' };
          }
        }
      }
      if (keptEntries) {
        log.warn(
          'Kept Windows native messaging registry entries that are not owned by Cindy or could not be read or removed',
          ...(failure ? [failure] : []),
        );
      }
      if (!keepRegistrationFile) await fs.rm(registrationFile, { force: true });
      return;
    }
    let registrationStillInUse = false;
    for (const profile of await registrationProfiles()) {
      const file = path.join(profile, 'NativeMessagingHosts', options.hostName + '.json');
      const registered = await fs.readFile(file, 'utf8').catch(() => null);
      let target: unknown = null;
      try {
        target = registered === null ? null : (JSON.parse(registered) as { path?: unknown }).path;
      } catch {
        target = null;
      }
      if (target !== ours) continue;
      try {
        await fs.rm(file, { force: true });
      } catch (error) {
        if (platform !== 'darwin' || !isProfilePermissionError(error)) throw error;
        registrationStillInUse = true;
      }
    }
    if (!registrationStillInUse) await fs.rm(registrationFile, { force: true });
  }

  async function liveExtensionIds(ownPort: number, own: readonly string[]): Promise<string[]> {
    const ids = new Set(own);
    const dir = path.join(root, 'connections');
    for (const name of (await fs.readdir(dir).catch(() => [])) as string[]) {
      if (!name.endsWith('.json')) continue;
      const port = Number(name.slice(0, -'.json'.length));
      if (!Number.isInteger(port) || port <= 0 || port === ownPort || !(await portListening(port)))
        continue;
      try {
        const saved = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8')) as {
          extensionIds?: unknown;
        };
        if (Array.isArray(saved.extensionIds))
          for (const id of saved.extensionIds)
            if (typeof id === 'string' && /^[a-p]{32}$/.test(id)) ids.add(id);
      } catch {
      }
    }
    return [...ids];
  }

  async function hasOtherLiveConnections(): Promise<boolean> {
    const dir = path.join(root, 'connections');
    const names = await fs.readdir(dir).catch(() => null);
    if (names === null) return false;
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const port = Number(name.slice(0, -'.json'.length));
      if (!Number.isInteger(port) || port <= 0) return true;
      if (await portListening(port)) return true;
    }
    return false;
  }

  async function removeOwnBinary(entry: CommittedFileIdentity): Promise<void> {
    const current = await fs.lstat(entry.file, { bigint: true }).catch(() => null);
    if (!current || !current.isFile() || current.isSymbolicLink()) return;
    if (current.dev !== entry.dev || current.ino !== entry.ino) return;
    await fs.rm(entry.file, { force: true }).catch(() => undefined);
  }

  async function previousBytesOf(file: string): Promise<Buffer | null> {
    let raw: Buffer | null;
    try {
      raw = await readBoundedFileNoFollow(file, 65536);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const stat = await fs.lstat(file, { bigint: true });
    if (!raw || !stat.isFile() || stat.isSymbolicLink()) throw new Error('NATIVE_PATH_UNSAFE');
    return raw;
  }

  async function restoreFile(
    file: string, bytes: Buffer, stillOwned: () => Promise<boolean>, mode = 0o600,
  ): Promise<void> {
    const tmp = file + '.' + crypto.randomUUID() + '.tmp';
    try {
      await fs.writeFile(tmp, bytes, { flag: 'wx', mode });
      if (!(await stillOwned().catch(() => false))) return;
      await fs.rename(tmp, file);
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  async function writeIfChanged(
    admit: () => void,
    file: string,
    data: string,
    mode: number,
    onCommitted?: (identity: CommittedFileIdentity, previousBytes: Buffer | null) => void,
  ): Promise<void> {
    const previousBytes = await previousBytesOf(file);
    if (previousBytes?.toString('utf8') === data) return;
    await atomic(admit, file, data, mode, identity => onCommitted?.(identity, previousBytes));
  }

  async function readWindowsRegistryValues(
    reader?: WindowsManifestReader,
  ): Promise<Map<string, string | null>> {
    const values = new Map<string, string | null>();
    if (reader) {
      for (const key of windowsRegistryKeys) values.set(key, reader(key));
      return values;
    }
    const keys = Buffer.from(JSON.stringify(windowsRegistryKeys.map(key =>
      key.replace(/^HKCU/, 'HKEY_CURRENT_USER')))).toString('base64');
    const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$keys = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${keys}')) | ConvertFrom-Json
$values = @(foreach ($key in $keys) {
  $value = [Microsoft.Win32.Registry]::GetValue($key, '', $null)
  if ($null -ne $value -and $value -isnot [string]) { throw 'NATIVE_PATH_UNSAFE' }
  [pscustomobject]@{ value = $value }
})
[Console]::Write((ConvertTo-Json -InputObject $values -Compress))
`;
    const powershell = path.join(env.SystemRoot || env.WINDIR || 'C:\\Windows',
      'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    let result: { stdout: string };
    try {
      result = await run!(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive',
        '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 10000 }) as { stdout: string };
    } catch (error) {
      const timedOut = (error as { killed?: boolean })?.killed === true
        || (error as NodeJS.ErrnoException)?.code === 'ETIMEDOUT';
      throw new Error(timedOut ? 'REGISTRY_READ_TIMEOUT' : 'REGISTRY_READ_FAILED');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout.trim());
    } catch {
      throw new Error('REGISTRY_READ_PARSE_FAILED');
    }
    if (!Array.isArray(parsed)) throw new Error('REGISTRY_READ_INVALID');
    if (parsed.length !== windowsRegistryKeys.length) throw new Error('REGISTRY_READ_INCOMPLETE');
    const aligned = parsed.map(entry => {
      if (entry === null || typeof entry === 'string') return entry;
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)
          || !('value' in entry)
          || (entry.value !== null && typeof entry.value !== 'string'))
        throw new Error('REGISTRY_READ_INVALID');
      return entry.value as string | null;
    });
    windowsRegistryKeys.forEach((key, index) => values.set(key, aligned[index] as string | null));
    return values;
  }

  async function installLocked(
    admit: () => void, port: number, extensionIds: readonly string[], takeover: boolean, reader?: WindowsManifestReader,
  ) {
    const binaryName = 'cindy-browser-native' + (platform === 'win32' ? '.exe' : '');
    const binary = path.join(root, binaryName);
    let committedConfig: (CommittedFileIdentity & { previousBytes: Buffer | null }) | null = null;
    let createdBinary: CommittedFileIdentity | null = null;
    let binaryExistedBefore = false;
    let committedRegistration: (CommittedFileIdentity & { previousBytes: Buffer | null }) | null = null;
    const modifiedRegistryKeys: { key: string; previousValue: string | null }[] = [];

    async function fileHasOurToken(file: string): Promise<boolean> {
      const raw = await readBoundedFileNoFollow(file, 65536).catch(() => null);
      if (!raw) return false;
      try {
        return (JSON.parse(raw.toString('utf8')) as { token?: unknown }).token === token;
      } catch {
        return false;
      }
    }

    async function connectionStillOurs(entry: CommittedFileIdentity): Promise<boolean> {
      const stat = await fs.lstat(entry.file, { bigint: true }).catch(() => null);
      if (!stat || !stat.isFile() || stat.isSymbolicLink()) return false;
      if (stat.dev !== entry.dev || stat.ino !== entry.ino) return false;
      return fileHasOurToken(entry.file);
    }

    async function manifestOwnership(file: string): Promise<{ dev: bigint; ino: bigint; path: unknown } | null> {
      const stat = await fs.lstat(file, { bigint: true }).catch(() => null);
      if (!stat || !stat.isFile() || stat.isSymbolicLink()) return null;
      const raw = await readBoundedFileNoFollow(file, 65536).catch(() => null);
      if (!raw) return null;
      try {
        return { dev: stat.dev, ino: stat.ino, path: (JSON.parse(raw.toString('utf8')) as { path?: unknown }).path };
      } catch {
        return null;
      }
    }

    async function manifestReferencesBinary(file: string): Promise<boolean> {
      let raw: Buffer | null;
      try {
        raw = await readBoundedFileNoFollow(file, 65536);
      } catch (error) {
        return (error as NodeJS.ErrnoException)?.code !== 'ENOENT';
      }
      if (raw === null) return true;
      try {
        return (JSON.parse(raw.toString('utf8')) as { path?: unknown }).path === binary;
      } catch {
        return true;
      }
    }

    async function anyManifestReferencesBinary(): Promise<boolean> {
      const files = platform === 'win32' ? [registrationFile] : [registrationFile,
        ...(await registrationProfiles()).map(profile =>
          path.join(profile, 'NativeMessagingHosts', options.hostName + '.json'))];
      for (const file of files) {
        if (await manifestReferencesBinary(file)) return true;
      }
      return false;
    }

    async function rollbackRegistry(): Promise<boolean> {
      if (platform !== 'win32' || modifiedRegistryKeys.length === 0) return false;
      const reg = path.join(env.SystemRoot || env.WINDIR || 'C:\\Windows', 'System32', 'reg.exe');
      for (const entry of [...modifiedRegistryKeys].reverse()) {
        let current: Map<string, string | null>;
        try {
          current = await readWindowsRegistryValues(reader);
        } catch {
          return true;
        }
        if (current.get(entry.key) !== registrationFile) continue;
        if (entry.previousValue !== null) {
          await run!(reg, ['ADD', entry.key, '/ve', '/t', 'REG_SZ', '/d', entry.previousValue, '/f'],
            { windowsHide: true, timeout: 10000 }).catch(() => undefined);
        } else {
          await run!(reg, ['DELETE', entry.key, '/ve', '/f'],
            { windowsHide: true, timeout: 10000 }).catch(() => undefined);
        }
      }
      const after = await readWindowsRegistryValues(reader).catch(() => null);
      if (!after) return true;
      if (windowsRegistryKeys.some(key => !after.has(key))) return true;
      return windowsRegistryKeys.some(key => after.get(key) === registrationFile);
    }

    async function anyExternalManifestReferencesBinary(): Promise<boolean> {
      if (platform === 'win32') return false;
      for (const profile of await registrationProfiles()) {
        const file = path.join(profile, 'NativeMessagingHosts', options.hostName + '.json');
        if (await manifestReferencesBinary(file)) return true;
      }
      return false;
    }

    async function rollbackAttempt(): Promise<void> {
      const stillOurRegistration = async (entry: CommittedFileIdentity): Promise<boolean> => {
        const current = await manifestOwnership(entry.file);
        return !!current && current.dev === entry.dev && current.ino === entry.ino
          && current.path === binary;
      };
      const registryStillOurs = await rollbackRegistry();
      const externalStillReferencesBinary = platform === 'win32'
        ? registryStillOurs
        : await anyExternalManifestReferencesBinary();
      const registration = committedRegistration;
      if (registration && !registryStillOurs && !externalStillReferencesBinary
          && await stillOurRegistration(registration)) {
        if (registration.previousBytes) {
          await restoreFile(registration.file, registration.previousBytes,
            () => stillOurRegistration(registration)).catch(() => undefined);
        } else {
          await fs.rm(registration.file, { force: true }).catch(() => undefined);
        }
      }
      const restoreConfig = committedConfig;
      if (restoreConfig && await connectionStillOurs(restoreConfig)) {
        if (restoreConfig.previousBytes) {
          await restoreFile(restoreConfig.file, restoreConfig.previousBytes,
            () => connectionStillOurs(restoreConfig)).catch(() => undefined);
        } else {
          await fs.rm(restoreConfig.file, { force: true }).catch(() => undefined);
        }
        if (config === restoreConfig.file && !(await fileHasOurToken(restoreConfig.file))) config = null;
      }
      if (createdBinary && !binaryExistedBefore && !registryStillOurs &&
          !(await hasOtherLiveConnections()) && !(await anyManifestReferencesBinary())) {
        await removeOwnBinary(createdBinary);
      }
    }

    try {
      admit();
      await privateDirectory(root, admit);
      admit();
      const inaccessible = platform === 'darwin' ? new Map<string, unknown>() : undefined;
      const profiles = platform === 'win32' ? [] : await registrationProfiles(inaccessible);
      const registered = await registeredBinary(binary, reader, inaccessible, profiles);
      if (registered !== null && registered !== binary) {
        if (!takeover || !await options.confirmTakeover?.())
          return { ok: false as const, error: 'NATIVE_BINDING_UNAVAILABLE' as const, reason: 'NATIVE_HOST_IN_USE' };
        admit();
      }
      let content: Buffer | null = null;
      for (const source of nativeBinarySourceCandidates(options.binaryDir, platform, arch, binaryName)) {
        try {
          content = await fs.readFile(source);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
      }
      if (content === null) {
        return { ok: false as const, error: 'NATIVE_BINDING_UNAVAILABLE' as const, reason: 'NATIVE_BINARY_MISSING' };
      }
      admit();
      await privateDirectory(path.join(root, 'connections'), admit);
      admit();
      const configPath = path.join(root, 'connections', port + '.json');
      await writeIfChanged(admit, configPath, JSON.stringify({ token, extensionIds: [...extensionIds] }), 0o600,
        (identity, previousBytes) => { committedConfig = { ...identity, previousBytes }; });
      config = configPath;
      const old = await fs.readFile(binary).catch(() => null);
      binaryExistedBefore = old !== null || (await pathExistsNoFollow(binary));
      admit();
      if (!old?.equals(content)) {
        await atomic(admit, binary, content, 0o700, (identity) => {
          if (!binaryExistedBefore) createdBinary = identity;
        });
      }
      const manifest = {
        name: options.hostName,
        description: 'Cindy browser automatic key binding',
        path: binary,
        type: 'stdio',
        allowed_origins: (await liveExtensionIds(port, extensionIds)).map(
          (id) => 'chrome-extension://' + id + '/',
        ),
      };
      const manifestJson = JSON.stringify(manifest);
      await writeIfChanged(admit, registrationFile, manifestJson, 0o600, (identity, previousBytes) => {
        committedRegistration = { ...identity, previousBytes };
      });
      if (platform === 'win32') {
        const reg = path.join(env.SystemRoot || env.WINDIR || 'C:\\Windows', 'System32', 'reg.exe');
        let previousValues: Map<string, string | null>;
        try {
          previousValues = await readWindowsRegistryValues(reader);
        } catch (error) {
          throw (error as Error)?.message === 'NATIVE_PATH_UNSAFE'
            ? error : new Error('REGISTRY_READ_FAILED');
        }
        if (windowsRegistryKeys.some(key => !previousValues.has(key)))
          throw new Error('REGISTRY_READ_FAILED');
        for (const key of windowsRegistryKeys) {
          const previousValue = previousValues.get(key) ?? null;
          if (previousValue === registrationFile) continue;
          admit();
          modifiedRegistryKeys.push({ key, previousValue });
          await run!(
            reg,
            [
              'ADD',
              key,
              '/ve',
              '/t',
              'REG_SZ',
              '/d',
              registrationFile,
              '/f',
            ],
            { windowsHide: true, timeout: 10000 },
          );
          admit();
        }
      } else {
        let installed = false;
        let profileError = inaccessible?.values().next().value;
        for (const profile of profiles) {
          const dir = path.join(profile, 'NativeMessagingHosts');
          const manifestFile = path.join(dir, options.hostName + '.json');
          admit();
          if (inaccessible?.has(manifestFile)) continue;
          try {
            await privateDirectory(dir, admit, platform === 'darwin');
            await writeIfChanged(admit, manifestFile, manifestJson, 0o600);
            installed = true;
          } catch (error) {
            if (platform !== 'darwin') throw error;
            if (isProfilePermissionError(error)) profileError = error;
            else if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
        admit();
        if (platform === 'darwin' && !installed) {
          state = 'unavailable';
          throw profileError ?? Object.assign(new Error('No browser profile available'), { code: 'ENOENT' });
        }
      }
      admit();
      state = 'ready';
      return { ok: true as const };
    } catch (e) {
      await rollbackAttempt().catch(() => undefined);
      const code = (e as NodeJS.ErrnoException)?.code;
      const reason =
        (e as Error)?.message === 'NATIVE_ADMISSION_REFUSED' ? 'ADMISSION_REFUSED'
          : code && ['EACCES', 'EPERM', 'ENOENT', 'EROFS', 'EBUSY'].includes(code)
          ? code
          : ['NATIVE_PATH_UNSAFE', 'REGISTRY_READ_FAILED', 'REGISTRY_READ_TIMEOUT'].includes((e as Error)?.message)
            ? (e as Error).message
            : 'INSTALL_FAILED';
      return { ok: false as const, error: 'NATIVE_BINDING_UNAVAILABLE' as const, reason };
    }
  }

  async function registrationStillOurs(port: number): Promise<boolean> {
    const binary = path.join(root, 'cindy-browser-native' + (platform === 'win32' ? '.exe' : ''));
    try {
      const registration = await readBoundedFileNoFollow(registrationFile, 65536);
      if (!registration) return false;
      if ((JSON.parse(registration.toString('utf8')) as { path?: unknown }).path !== binary) return false;
      const connection = await readBoundedFileNoFollow(path.join(root, 'connections', port + '.json'), 65536);
      if (!connection) return false;
      return (JSON.parse(connection.toString('utf8')) as { token?: unknown }).token === token;
    } catch {
      return false;
    }
  }

  async function install(port: number, extensionIds: readonly string[], request?: NativeInstallRequest) {
    const admit = () => assertAdmission(request);
    const wasReady = state === 'ready';
    const settleState = async () => {
      state = wasReady && state === 'ready' && await registrationStillOurs(port) ? 'ready' : 'unavailable';
    };
    try {
      admit();
      await privateDirectory(registrationRoot, admit);
      admit();
      const reader = platform === 'win32' ? await options.loadWindowsManifestReader?.() : undefined;
      admit();
      const result = await withSecurityBoundaryLock(path.join(registrationRoot, options.hostName + '.lock'),
      { label: 'browser-native-registration', beforeAttempt: admit }, async lock => {
        if (!lock.held) return { ok: false as const, error: 'NATIVE_BINDING_UNAVAILABLE' as const, reason: 'REGISTRATION_BUSY' };
        return installLocked(admit, port, extensionIds, request?.takeover === true, reader);
      });
      if (!result.ok) await settleState();
      return result;
    } catch (error) {
      await settleState();
      const message = (error as Error).message;
      return { ok: false as const, error: 'NATIVE_BINDING_UNAVAILABLE' as const,
        reason: message === 'NATIVE_PATH_UNSAFE' ? 'NATIVE_PATH_UNSAFE'
          : message === 'NATIVE_ADMISSION_REFUSED' ? 'ADMISSION_REFUSED' : 'INSTALL_FAILED' };
    }
  }

  async function close(): Promise<void> {
    if (!config) return;
    const data = await fs.readFile(config, 'utf8').catch(() => '');
    let saved: unknown;
    try {
      saved = (JSON.parse(data) as { token?: unknown }).token;
    } catch {
      saved = undefined;
    }
    if (saved === token) await fs.rm(config, { force: true });
    config = null;
    let reader: WindowsManifestReader | undefined;
    try {
      reader = platform === 'win32' ? await options.loadWindowsManifestReader?.() : undefined;
    } catch {
      reader = undefined;
    }
    await withSecurityBoundaryLock(path.join(registrationRoot, options.hostName + '.lock'),
      { label: 'browser-native-registration' }, async lock => {
        if (lock.held) await unregisterIfUnused(reader);
      }).catch(() => undefined);
  }

  return { token, install, close, status: () => {
    if (state === 'ready') {
      try {
        const registered = JSON.parse(readBoundedFileNoFollowSync(registrationFile, 65536)?.toString('utf8') ?? '') as { path?: unknown };
        if (registered.path !== path.join(root, 'cindy-browser-native' + (platform === 'win32' ? '.exe' : '')))
          return 'unavailable';
      } catch { return 'unavailable'; }
    }
    return state;
  } };
}
