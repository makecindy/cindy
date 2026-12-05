/**
 * 浏览器扩展的 Native Messaging 绑定(宿主侧):把插件包内的平台二进制复制到
 * Cindy 的私有目录,向各 Chromium 浏览器注册 host manifest,并在
 * `connections/<port>.json` 写入桥接的私有授权令牌。令牌只给本机的 native host
 * 读,不进扩展、不进插件 KV、不进 /health 结果。
 *
 * 文件布局与插件时期完全相同(`<App Support>/Cindy/browser-native/`),已安装
 * 用户升级后无需重新配对;插件与宿主交错更新期间,两份注册写的是同一份清单。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import net from 'node:net';
import { readBoundedFileNoFollow, readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';

type WindowsManifestReader = (key: string) => string | null;

export interface NativeBindingOptions {
  /** 注册名(身份卡 browserExtension.nativeHost.name)。 */
  hostName: string;
  /** 包内平台二进制目录:`<binaryDir>/<platform>-<arch>/cindy-browser-native[.exe]`。 */
  binaryDir: string;
  platform?: NodeJS.Platform;
  arch?: string;
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** 覆盖私有目录(测试用)。 */
  root?: string;
  /** Stable owner + installed-instance partition; omitted for the historical binding layout. */
  registrationKey?: string;
  /** Only an explicit action in the trusted main window may replace another registration. */
  confirmTakeover?(): Promise<boolean>;
  assertCurrent?(): void;
  /**
   * Caller-owned admission (owner, profile hold, revocation). Re-checked before
   * each publication step, including after asynchronous setup.
   */
  admit?(): void;
  /** Undefined selects the portable reader when the desktop addon is unavailable. */
  loadWindowsManifestReader?(): Promise<WindowsManifestReader | undefined>;
  /** 覆盖浏览器 profile 目录清单(测试用)。 */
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

  /** Owner/signature check plus the caller's admission, in one refusal code. */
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

  async function privateDirectory(dir: string, admit?: () => void): Promise<void> {
    admit?.();
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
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
      // The write crossed an await; a hold or account change may have landed meanwhile.
      admit();
      await fs.rename(tmp, file);
      // Record the visible commit immediately so any refusal — including the post-rename
      // check below — can safely settle or withdraw this attempt's own artifact.
      onCommitted?.({ file, dev: staged.dev, ino: staged.ino });
      // The rename is the visible commit: never report success for a stale admission.
      admit();
    } finally {
      // Only this call's own temporary file is removed.
      await fs.rm(tmp, { force: true });
    }
  }

  async function queryWindowsManifests(): Promise<string[]> {
    // reg.exe uses the same failure code for missing keys and failed reads. Read the
    // actual write targets through Registry.GetValue so access errors cannot look absent.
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

  async function registeredBinary(expectedBinary?: string, reader?: WindowsManifestReader): Promise<string | null> {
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
      ...(platform === 'win32' ? [] : browserProfiles().map(profile =>
        path.join(profile, 'NativeMessagingHosts', options.hostName + '.json')))]);
    let matched: string | null = null;
    for (const file of files) {
      let text: string;
      try { text = (await readBoundedFileNoFollow(file, 65536))?.toString('utf8') ?? ''; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !requiredFiles.has(file)) continue;
        throw error;
      }
      const target = (JSON.parse(text) as { path?: unknown }).path;
      if (typeof target !== 'string') throw new Error('NATIVE_PATH_UNSAFE');
      // Installation must prefer any conflicting browser target over a matching cache.
      // Closing keeps the historical first-registration ownership check.
      if (expectedBinary === undefined || target !== expectedBinary) return target;
      matched = target;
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

  /** Whether something answers on the loopback port a connection file names. */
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

  /**
   * Withdraw the browser registrations once no Cindy still serves a connection. The registration
   * is shared by every Cindy on this account (release and dev builds, both editions), and each
   * running one keeps its own `connections/<port>.json`; removing it while another is live would
   * cut that one off until it restarts.
   */
  async function unregisterIfUnused(): Promise<void> {
    const ours = path.join(root, 'cindy-browser-native' + (platform === 'win32' ? '.exe' : ''));
    const registered = await registeredBinary();
    if (registered !== null && registered !== ours) return;
    const dir = path.join(root, 'connections');
    const names = await fs.readdir(dir).catch(() => null);
    if (names === null) return;
    // A crashed Cindy leaves its file behind. A file whose port nothing listens on is stale: clear
    // it so it cannot keep the registration alive forever. An unreadable name counts as live.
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
      for (const key of windowsRegistryKeys) {
        await run!(
          reg,
          [
            'DELETE',
            key,
            '/f',
          ],
          { windowsHide: true, timeout: 10000 },
        ).catch(() => undefined);
      }
      await fs.rm(registrationFile, { force: true });
      return;
    }
    for (const profile of browserProfiles()) {
      const file = path.join(profile, 'NativeMessagingHosts', options.hostName + '.json');
      const registered = await fs.readFile(file, 'utf8').catch(() => null);
      // Leave a registration that now points somewhere else (another installer took the name).
      let target: unknown = null;
      try {
        target = registered === null ? null : (JSON.parse(registered) as { path?: unknown }).path;
      } catch {
        target = null;
      }
      if (target === ours) await fs.rm(file, { force: true });
    }
    await fs.rm(registrationFile, { force: true });
  }

  /**
   * Extension ids of every running Cindy that shares this registration (release and dev builds, other
   * plugin versions) plus our own: the shared manifest must keep all of their sources, or the last
   * installer would cut the others' extensions off from the native host.
   */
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
        // An unreadable file contributes nothing.
      }
    }
    return [...ids];
  }

  /** Read-only check for any other live Cindy serving a connection from this root. */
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

  /** Bytes of a registration target before this attempt publishes; null when it does not exist. */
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

  /**
   * Replace a file with known bytes through a temporary rename; only our own temp is removed.
   * The write crosses an await, so `stillOwned` re-confirms the target is still this attempt's
   * commit right before the visible rename instead of trusting the pre-write check.
   */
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

  /**
   * Publish only when the content changes. An identical file is already in effect and must not
   * become "this attempt's artifact": rollback would otherwise delete a healthy registration
   * written by an earlier attempt of the same binding (same token, same port).
   */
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

  /**
   * Default value of every native-messaging registry key, aligned with windowsRegistryKeys.
   * A missing entry means "could not be determined" and callers must leave that key alone.
   */
  async function readWindowsRegistryValues(
    reader?: WindowsManifestReader,
  ): Promise<Map<string, string | null>> {
    const values = new Map<string, string | null>();
    if (reader) {
      for (const key of windowsRegistryKeys) values.set(key, reader(key));
      return values;
    }
    // One aligned entry per key, so an absent default value is distinguishable from a failed read.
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
    const result = await run!(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive',
      '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 10000 }) as { stdout: string };
    const parsed: unknown = JSON.parse(result.stdout.trim());
    if (!Array.isArray(parsed)) throw new Error('NATIVE_PATH_UNSAFE');
    // Older readers (and doubles) answer with the bare value list queryWindowsManifests uses.
    if (parsed.length !== windowsRegistryKeys.length) return values;
    const aligned = parsed.map(entry => {
      if (entry === null || typeof entry === 'string') return entry;
      // Anything else must be a plain object with a string-or-null default value; a
      // malformed structure must not read as "no previous value" and let an ADD through.
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)
          || !('value' in entry)
          || (entry.value !== null && typeof entry.value !== 'string'))
        throw new Error('REGISTRY_READ_FAILED');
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
    // Only the shared registration file is settle-able: external browser manifests live
    // outside the Cindy lock and are never rewritten or removed on rollback.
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

    /** True only while the connection file is still the exact one this attempt committed. */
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

    /**
     * Whether a manifest file names our binary. Only a provably absent file (ENOENT) proves it
     * does not: any other read failure, a non-regular or oversized file, or unparseable content
     * stays 'possibly ours' so callers keep the shared registration and binary in place.
     */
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
        ...browserProfiles().map(profile =>
          path.join(profile, 'NativeMessagingHosts', options.hostName + '.json'))];
      for (const file of files) {
        if (await manifestReferencesBinary(file)) return true;
      }
      return false;
    }

    /**
     * Restore only keys whose default value is still this attempt's registration file. A value
     * rewritten by a later writer — or a read we cannot trust — is left exactly as found.
     */
    async function rollbackRegistry(): Promise<boolean> {
      if (platform !== 'win32' || modifiedRegistryKeys.length === 0) return false;
      const reg = path.join(env.SystemRoot || env.WINDIR || 'C:\\Windows', 'System32', 'reg.exe');
      for (const entry of [...modifiedRegistryKeys].reverse()) {
        // Every compensation crosses an await, so ownership is re-read for this key
        // immediately before it is touched: a later writer may rewrite the next key while
        // the previous one is being restored.
        let current: Map<string, string | null>;
        try {
          current = await readWindowsRegistryValues(reader);
        } catch {
          // Ownership cannot be confirmed: keep the registry untouched.
          return true;
        }
        if (current.get(entry.key) !== registrationFile) continue;
        if (entry.previousValue !== null) {
          await run!(reg, ['ADD', entry.key, '/ve', '/t', 'REG_SZ', '/d', entry.previousValue, '/f'],
            { windowsHide: true, timeout: 10000 }).catch(() => undefined);
        } else {
          // Withdraw only the default value; named values of the key stay.
          await run!(reg, ['DELETE', entry.key, '/ve', '/f'],
            { windowsHide: true, timeout: 10000 }).catch(() => undefined);
        }
      }
      const after = await readWindowsRegistryValues(reader).catch(() => null);
      if (!after) return true;
      // An unreadable key could still name us; keep the binary in place.
      if (windowsRegistryKeys.some(key => !after.has(key))) return true;
      return windowsRegistryKeys.some(key => after.get(key) === registrationFile);
    }

    /** External browser manifests still naming our binary; the Windows equivalent is the registry. */
    async function anyExternalManifestReferencesBinary(): Promise<boolean> {
      if (platform === 'win32') return false;
      for (const profile of browserProfiles()) {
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
      // (a) The Windows registry is the only proof those keys no longer name us.
      const registryStillOurs = await rollbackRegistry();
      // (b) External browser manifests are outside the Cindy lock: once written they are left
      // exactly as found, whether this attempt created them or overwrote an older one. Touching
      // them by path races an outside writer that may have just replaced them.
      // (c) Anything outside the lock still naming our binary blocks settling the shared
      // registration: the registry must never end up dangling.
      const externalStillReferencesBinary = platform === 'win32'
        ? registryStillOurs
        : await anyExternalManifestReferencesBinary();
      // (d) The shared registration is ours to settle only once every external holder agrees.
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
      // (e) Settle our connection first so its listening port cannot pin an unpublished binary.
      const restoreConfig = committedConfig;
      if (restoreConfig && await connectionStillOurs(restoreConfig)) {
        if (restoreConfig.previousBytes) {
          // Never delete a connection file that was already in effect: restore its bytes.
          await restoreFile(restoreConfig.file, restoreConfig.previousBytes,
            () => connectionStillOurs(restoreConfig)).catch(() => undefined);
        } else {
          await fs.rm(restoreConfig.file, { force: true }).catch(() => undefined);
        }
        // Keep tracking the file while it still carries our token (close must clean it up).
        if (config === restoreConfig.file && !(await fileHasOurToken(restoreConfig.file))) config = null;
      }
      // (f) The binary survives while another live connection or registration still needs it.
      if (createdBinary && !binaryExistedBefore && !registryStillOurs &&
          !(await hasOtherLiveConnections()) && !(await anyManifestReferencesBinary())) {
        await removeOwnBinary(createdBinary);
      }
    }

    try {
      admit();
      await privateDirectory(root, admit);
      // Directory creation is an await; re-check before the first content write.
      admit();
      const registered = await registeredBinary(binary, reader);
      if (registered !== null && registered !== binary) {
        if (!takeover || !await options.confirmTakeover?.())
          return { ok: false as const, error: 'NATIVE_BINDING_UNAVAILABLE' as const, reason: 'NATIVE_HOST_IN_USE' };
        admit();
      }
      const source = path.join(options.binaryDir, platform + '-' + arch, binaryName);
      let content: Buffer;
      try {
        content = await fs.readFile(source);
      } catch (error) {
        // Only the packaged executable being absent is terminal. ENOENT elsewhere may
        // be a registration race and must retain its transient recovery behavior.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          return { ok: false as const, error: 'NATIVE_BINDING_UNAVAILABLE' as const, reason: 'NATIVE_BINARY_MISSING' };
        throw error;
      }
      admit();
      await privateDirectory(path.join(root, 'connections'), admit);
      admit();
      // Claim the connection before touching the shared registration, so a binding closing at the
      // same time (plugin update, re-approval, account switch) still sees this one in use.
      const configPath = path.join(root, 'connections', port + '.json');
      await writeIfChanged(admit, configPath, JSON.stringify({ token, extensionIds: [...extensionIds] }), 0o600,
        (identity, previousBytes) => { committedConfig = { ...identity, previousBytes }; });
      // Track it either way: an identical file already in effect stays ours to clean up on close.
      config = configPath;
      // 内容相同时不替换正在运行的 Windows 映像。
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
      // The same manifest is the system registration and the ownership fact. There is no
      // separate permission database; all instances serialize replacement under one lock.
      await writeIfChanged(admit, registrationFile, manifestJson, 0o600, (identity, previousBytes) => {
        committedRegistration = { ...identity, previousBytes };
      });
      if (platform === 'win32') {
        const reg = path.join(env.SystemRoot || env.WINDIR || 'C:\\Windows', 'System32', 'reg.exe');
        // Read every previous default before the first write: a value we cannot determine
        // must not be overwritten, or rollback could never restore it.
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
          // A retry of the same binding already left this key pointing at us.
          if (previousValue === registrationFile) continue;
          admit();
          // Record before the write: reg.exe may commit and then time out, and rollback
          // must still re-read and settle this key.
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
        for (const profile of browserProfiles()) {
          const dir = path.join(profile, 'NativeMessagingHosts');
          const manifestFile = path.join(dir, options.hostName + '.json');
          admit();
          await privateDirectory(dir, admit);
          await writeIfChanged(admit, manifestFile, manifestJson, 0o600);
        }
      }
      // Final settlement: the registration only counts if admission still holds.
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

  /**
   * Whether a previously successful registration is still fully in effect for this binding
   * (shared manifest points at our binary, and this port's connection file still holds our
   * token). A retry that was refused mid-way must not report the binding as broken while the
   * earlier registration is untouched.
   */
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
      state = wasReady && await registrationStillOurs(port) ? 'ready' : 'unavailable';
    };
    try {
      // Admission first: a held profile must not even create the private directory.
      admit();
      await privateDirectory(registrationRoot, admit);
      admit();
      // Development builds may need to compile the addon. Only the registry read needs the lock.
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
    // 只删自己写的授权;同端口被另一实例接管时保留它的令牌。
    let saved: unknown;
    try {
      saved = (JSON.parse(data) as { token?: unknown }).token;
    } catch {
      saved = undefined;
    }
    if (saved === token) await fs.rm(config, { force: true });
    config = null;
    await withSecurityBoundaryLock(path.join(registrationRoot, options.hostName + '.lock'),
      { label: 'browser-native-registration' }, async lock => {
        if (lock.held) await unregisterIfUnused();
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
