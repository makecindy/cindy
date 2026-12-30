import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { isBinaryVersionNotOlder, probeBinaryVersion } from '../agent-binaries/binary-version-probe.js';
import { killWindowsPty, releaseWindowsPtyOnDispose, releaseWindowsPtyOnExit, type PtySpawnFn } from '../terminal/ptyFactory.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../shared/piGoogleAiUltra.js';

const MINIMUM_VERSION = '1.9.0';
const loginTimeoutMs = 5 * 60_000;
export const PI_GOOGLE_AI_ULTRA_CREDENTIAL_PATH = ['credentials', 'pi-google-ai-ultra'] as const;

export interface PiGoogleAiUltraLoginPorts {
  ownerDirectory(): string | undefined;
  sessionGeneration(): number;
  onOwnerInvalidated(listener: () => void): () => void;
  piBinaryPath(): string | null | undefined;
  spawnTerminal: PtySpawnFn;
  outboundProxy(): Promise<string | undefined>;
  openBrowser(url: string): Promise<unknown>;
  canPersistRefresh?(): boolean;
  log: { warn(event: string, fields: Record<string, unknown>): void };
}

function diagnosticCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'unexpected_error';
}

function selectedLogin(root: string): string | undefined {
  try {
    const value = fs.readFileSync(path.join(root, 'current'), 'utf8');
    return /^login-[a-zA-Z0-9]{6}$/.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function selectLogin(root: string, login: string | undefined): void {
  const target = path.join(root, 'current');
  if (login === undefined) {
    fs.rmSync(target, { force: true });
    return;
  }
  const staged = path.join(root, login, 'current.tmp');
  fs.writeFileSync(staged, login, { mode: 0o600 });
  fs.renameSync(staged, target);
}

function hasCredential(file: string): boolean {
  try {
    if (!fs.lstatSync(file).isFile()) return false;
    const entry = JSON.parse(fs.readFileSync(file, 'utf8'))[PI_GOOGLE_AI_ULTRA_PROVIDER];
    return entry?.type === 'oauth' && typeof entry.refresh === 'string' && entry.refresh.length > 0;
  } catch {
    return false;
  }
}

interface UltraCredential extends Record<string, unknown> {
  type: 'oauth';
  access: string;
  refresh: string;
  expires: number;
  dpopKey: { kty: 'EC'; crv: 'P-256'; x: string; y: string; d: string };
}

function readUltraCredential(file: string): UltraCredential | undefined {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 1024 * 1024) return undefined;
      const entry = JSON.parse(fs.readFileSync(fd, 'utf8'))[PI_GOOGLE_AI_ULTRA_PROVIDER];
      const key = entry?.dpopKey;
      if (entry?.type !== 'oauth' || !Number.isFinite(entry.expires) ||
          typeof entry.access !== 'string' || !entry.access ||
          typeof entry.refresh !== 'string' || !entry.refresh ||
          key?.kty !== 'EC' || key.crv !== 'P-256' ||
          ![key.x, key.y, key.d].every(value => typeof value === 'string' && value.length > 0)) return undefined;
      return entry;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function readLocalPiGoogleAiUltraLogin(): UltraCredential | undefined {
  const home = os.homedir();
  const override = process.env.PI_CODING_AGENT_DIR?.trim();
  const dir = override ? path.resolve(override.replace(/^~(?=$|[\\/])/, () => home)) : path.join(home, '.pi', 'agent');
  return readUltraCredential(path.join(dir, 'auth.json'));
}

function piGoogleAiUltraBrowserUrl(line: string): string | undefined {
  try {
    const url = new URL(line.trim());
    if (url.origin === 'https://accounts.google.com' && !url.username && !url.password &&
        url.pathname === '/o/oauth2/v2/auth' && url.searchParams.has('state')) return url.toString();
  } catch { }
  return undefined;
}

export function createPiGoogleAiUltraLogin(ports: PiGoogleAiUltraLoginPorts) {
  let activeLogin: AbortController | undefined;

  function hasLocalPiGoogleAiUltraLogin(): boolean {
    return !!ports.ownerDirectory() && !!readLocalPiGoogleAiUltraLogin();
  }

  function piGoogleAiUltraAuthFile(): string | undefined {
    const root = ports.ownerDirectory();
    const login = root && selectedLogin(root);
    if (!root || !login) return undefined;
    const file = path.join(root, login, 'auth.json');
    return hasCredential(file) ? file : undefined;
  }

  function resolvePiGoogleAiUltraAuth() {
    const file = piGoogleAiUltraAuthFile();
    if (!file) return undefined;
    const generation = ports.sessionGeneration();
    const isCurrent = () => ports.sessionGeneration() === generation && piGoogleAiUltraAuthFile() === file;
    return {
      file,
      assertCurrent: () => {
        if (!isCurrent()) {
          throw new Error('Pi Google AI Ultra credentials changed while starting the session');
        }
      },
      persistSessionAuth: os.platform() === 'win32' ? (sessionFile: string) => {
        if (!isCurrent() || ports.canPersistRefresh?.() === false) return;
        const current = readUltraCredential(file);
        const refreshed = readUltraCredential(sessionFile);
        if (!current || !refreshed || refreshed.expires <= current.expires ||
            refreshed.refresh !== current.refresh || refreshed.dpopKey.d !== current.dpopKey.d ||
            refreshed.dpopKey.x !== current.dpopKey.x || refreshed.dpopKey.y !== current.dpopKey.y) return;
        atomicWriteFileSync(file, JSON.stringify({ [PI_GOOGLE_AI_ULTRA_PROVIDER]: refreshed }));
      } : undefined,
    };
  }

  function cancelPiGoogleAiUltraLogin(): void {
    activeLogin?.abort();
  }

  function logoutPiGoogleAiUltra(): void {
    cancelPiGoogleAiUltraLogin();
    const root = ports.ownerDirectory();
    const login = root && selectedLogin(root);
    if (!root || !login) return;
    selectLogin(root, undefined);
    fs.rmSync(path.join(root, login), { recursive: true, force: true });
  }

  function runLogin(
    binary: string, dir: string, signal: AbortSignal, onBrowserUrl?: (url: string) => void, proxy?: string,
  ): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise(resolve => {
      const isWindows = os.platform() === 'win32';
      const terminal = ports.spawnTerminal(binary, ['auth', 'login', PI_GOOGLE_AI_ULTRA_PROVIDER, '--no-browser'], {
        cwd: dir, cols: 8192, rows: 24,
        ...(isWindows ? { useConptyDll: true } : {}),
        env: { ...process.env, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: '1', NO_COLOR: '1',
          ...(proxy ? { HTTPS_PROXY: proxy, https_proxy: proxy } : {}) },
      });
      if (isWindows) releaseWindowsPtyOnExit(terminal);
      let pending = '';
      let opened = false;
      let settled = false;
      const finish = (ok: boolean, terminate = false) => {
        if (settled) return;
        settled = true;
        output.dispose();
        exited.dispose();
        signal.removeEventListener('abort', cancel);
        if (terminate) {
          try {
            if (isWindows) killWindowsPty(terminal);
            else terminal.kill('SIGKILL');
          } catch (err) {
            const code = diagnosticCode(err);
            if (code !== 'ESRCH') {
              ports.log.warn('pi_google_ai_ultra_login', { stage: 'terminate_pty', code });
            }
          }
        }
        if (isWindows) {
          try {
            releaseWindowsPtyOnDispose(terminal);
          } catch (err) {
            ports.log.warn('pi_google_ai_ultra_login', { stage: 'dispose_windows_pty', code: diagnosticCode(err) });
          }
        }
        resolve(ok);
      };
      const cancel = () => finish(false, true);
      const output = terminal.onData(chunk => {
        if (opened || signal.aborted) return;
        const lines = (pending + chunk).split(/\r?\n/);
        pending = lines.pop()?.slice(-16_384) ?? '';
        for (const line of lines) {
          const url = piGoogleAiUltraBrowserUrl(line);
          if (!url) continue;
          opened = true;
          onBrowserUrl?.(url);
          void ports.openBrowser(url).catch(() => undefined);
          break;
        }
      });
      const exited = terminal.onExit(({ exitCode }) => finish(!signal.aborted && exitCode === 0 && opened));
      signal.addEventListener('abort', cancel, { once: true });
    });
  }

  async function loginPiGoogleAiUltra(
    isCurrent: () => boolean, onBrowserUrl?: (url: string) => void, method: 'browser' | 'local' = 'browser',
    beforeCommit?: () => Promise<void>,
  ) {
    const root = ports.ownerDirectory();
    const binary = ports.piBinaryPath();
    if (!root || !binary) return { ok: false, reason: 'pi_unavailable' };
    if (activeLogin) return { ok: false, reason: 'login_in_progress' };
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(loginTimeoutMs)]);
    activeLogin = controller;
    let directory: string | undefined;
    let committed = false;
    let stopObservingSession: (() => void) | undefined;
    try {
      stopObservingSession = ports.onOwnerInvalidated(cancelPiGoogleAiUltraLogin);
      const version = await probeBinaryVersion(binary, signal);
      if (!version || !isBinaryVersionNotOlder(version, MINIMUM_VERSION)) return { ok: false, reason: 'pi_upgrade_required' };
      const proxy = method === 'browser' ? await ports.outboundProxy() : undefined;
      if (signal.aborted || !isCurrent()) return { ok: false, reason: 'login_cancelled' };
      const localLogin = method === 'local' ? readLocalPiGoogleAiUltraLogin() : undefined;
      if (method === 'local' && !localLogin) return { ok: false, reason: 'pi_local_login_unavailable' };
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      directory = fs.mkdtempSync(path.join(root, 'login-'));
      const credential = path.join(directory, 'auth.json');
      if (localLogin) {
        fs.writeFileSync(credential, JSON.stringify({ [PI_GOOGLE_AI_ULTRA_PROVIDER]: localLogin }), {
          mode: 0o600, flag: 'wx',
        });
      } else if (!await runLogin(binary, directory, signal, onBrowserUrl, proxy) || signal.aborted || !isCurrent()) {
        return { ok: false, reason: controller.signal.aborted || !isCurrent() ? 'login_cancelled' : 'pi_login_failed' };
      }
      if (!hasCredential(credential)) return { ok: false, reason: 'pi_login_failed' };
      if (beforeCommit) {
        await beforeCommit();
        if (signal.aborted || !isCurrent()) return { ok: false, reason: 'login_cancelled' };
      }
      const previous = selectedLogin(root);
      const login = path.basename(directory);
      selectLogin(root, login);
      committed = true;
      return {
        ok: true,
        rollbackCredentials: () => {
          if (selectedLogin(root) === login) selectLogin(root, previous);
          fs.rmSync(path.join(root, login), { recursive: true, force: true });
          return true;
        },
        afterCommit: async () => {
          if (previous) await fs.promises.rm(path.join(root, previous), { recursive: true, force: true });
        },
      };
    } catch {
      return { ok: false, reason: 'pi_login_failed' };
    } finally {
      stopObservingSession?.();
      activeLogin = undefined;
      if (directory && !committed) {
        await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined);
      }
    }
  }

  return {
    hasLocalPiGoogleAiUltraLogin, piGoogleAiUltraAuthFile, resolvePiGoogleAiUltraAuth,
    cancelPiGoogleAiUltraLogin, logoutPiGoogleAiUltra, loginPiGoogleAiUltra,
  };
}
