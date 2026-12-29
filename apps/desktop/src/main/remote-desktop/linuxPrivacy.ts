import { app, nativeTheme } from 'electron';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AwayGuardFailure } from '../../shared/awayGuard';
import { t } from '../i18n.desktop';
import { createLogger } from '../logger';
import { AWAY_GUARD_RETRY_MS, awayGuardFailure } from './awayGuard';

const log = createLogger('remote-desktop:linux-privacy');

export const LINUX_LOCK_FALLBACK_DELAY_MS = 10_000;
const OMARCHY_LOCK_EXECUTABLE = '/usr/bin/omarchy-shell';
const LOGINCTL_EXECUTABLE = '/usr/bin/loginctl';
const DIRECT_LOCKER_EXECUTABLES = [
  '/usr/bin/hyprlock',
  '/usr/bin/swaylock',
  '/usr/bin/waylock',
  '/usr/bin/gtklock',
] as const;
const LOCK_LISTENER_COMMS = new Set(['hypridle', 'swayidle', 'systemd-lock-ha']);

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function findLinuxDirectLockers(
  checkExecutable: (filePath: string) => Promise<boolean> = isExecutable,
): Promise<string[]> {
  const available: string[] = [];
  for (const candidate of DIRECT_LOCKER_EXECUTABLES) {
    if (await checkExecutable(candidate)) available.push(candidate);
  }
  return available;
}

export async function hasLinuxLockListener(
  procDir = '/proc',
  uid: number | null = typeof process.getuid === 'function' ? process.getuid() : null,
): Promise<boolean> {
  let entries: string[];
  try {
    entries = await fs.readdir(procDir);
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pidDir = path.join(procDir, entry);
    let comm: string;
    try {
      comm = (await fs.readFile(path.join(pidDir, 'comm'), 'utf8')).trim();
    } catch {
      continue;
    }
    if (!LOCK_LISTENER_COMMS.has(comm)) continue;
    try {
      if (uid !== null) {
        const info = await fs.stat(pidDir);
        if (info.uid !== uid) continue;
      }
      const cmdline = await fs.readFile(path.join(pidDir, 'cmdline'), 'utf8');
      if (!cmdline) continue;
      if (
        comm === 'systemd-lock-ha' &&
        path.basename(cmdline.split('\0')[0] ?? '') !== 'systemd-lock-handler'
      ) {
        continue;
      }
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

export async function hasLinuxScreenLocker(
  deps: {
    isExecutable?: (filePath: string) => Promise<boolean>;
    hasLockListener?: () => Promise<boolean>;
  } = {},
): Promise<boolean> {
  const checkExecutable = deps.isExecutable ?? isExecutable;
  if (await checkExecutable(OMARCHY_LOCK_EXECUTABLE)) return true;
  if ((await findLinuxDirectLockers(checkExecutable)).length > 0) return true;
  if (await checkExecutable(LOGINCTL_EXECUTABLE)) {
    const checkListener = deps.hasLockListener ?? hasLinuxLockListener;
    if (await checkListener()) return true;
  }
  return false;
}

function errnoDiagnosticCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,31}$/.test(code) ? code : 'SPAWN_FAILED';
}

function exitDiagnosticCode(code: number | null, signal: NodeJS.Signals | null): string {
  if (typeof code === 'number' && Number.isInteger(code)) return `EXIT_${code}`;
  if (typeof signal === 'string' && /^[A-Z0-9_]{1,31}$/.test(signal)) return `SIGNAL_${signal}`;
  return 'EXITED_EARLY';
}

const LOCKER_SPAWN_SETTLE_MS = 250;

export interface LinuxDirectLockerAttemptOptions {
  skipLockers?: ReadonlySet<string>;
  priorFailure?: { locker: string; code: string } | null;
  onLaunched?: (launched: {
    locker: string;
    executable: string;
    exited?: Promise<string>;
  }) => void;
}

function spawnDetachedLocker(
  executable: string,
  settleMs = LOCKER_SPAWN_SETTLE_MS,
): Promise<{ ok: true; exited: Promise<string> } | { ok: false; code: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let markExited!: (code: string) => void;
    const exited = new Promise<string>((done) => {
      markExited = done;
    });
    const finish = (
      result: { ok: true; exited: Promise<string> } | { ok: false; code: string },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, [], {
        detached: true,
        stdio: 'ignore',
      });
    } catch (error) {
      finish({ ok: false, code: errnoDiagnosticCode(error) });
      return;
    }
    child.once('error', (error) => {
      const code = errnoDiagnosticCode(error);
      markExited(code);
      finish({ ok: false, code });
    });
    child.once('exit', (code, signal) => {
      const diag = exitDiagnosticCode(code, signal);
      markExited(diag);
      finish({ ok: false, code: diag });
    });
    child.once('spawn', () => {
      child.unref();
      if (settleMs <= 0) {
        finish({ ok: true, exited });
        return;
      }
      timer = setTimeout(() => {
        finish({ ok: true, exited });
      }, settleMs);
      timer.unref();
    });
  });
}

export async function launchLinuxDirectLocker(
  deps: {
    isExecutable?: (filePath: string) => Promise<boolean>;
    launch?: (
      executable: string,
    ) => Promise<boolean | { ok: true; exited?: Promise<string> } | { ok: false; code: string }>;
    onDiagnostic?: (detail: { locker: string; code: string }) => void;
  } & LinuxDirectLockerAttemptOptions = {},
): Promise<boolean> {
  const lockers = (await findLinuxDirectLockers(deps.isExecutable ?? isExecutable)).filter(
    (locker) => !deps.skipLockers?.has(locker),
  );
  const launch = deps.launch ?? spawnDetachedLocker;
  const recordDiagnostic =
    deps.onDiagnostic ?? ((detail) => log.warn('fallback direct locker launch failed', detail));
  let lastFailure: { locker: string; code: string } | null = deps.priorFailure ?? null;
  for (const locker of lockers) {
    try {
      const outcome = await launch(locker);
      if (outcome === true || (typeof outcome === 'object' && outcome.ok)) {
        deps.onLaunched?.({
          locker: path.basename(locker),
          executable: locker,
          exited: typeof outcome === 'object' ? outcome.exited : undefined,
        });
        return true;
      }
      lastFailure = {
        locker: path.basename(locker),
        code: typeof outcome === 'object' ? outcome.code : 'LAUNCH_FAILED',
      };
    } catch (error) {
      lastFailure = {
        locker: path.basename(locker),
        code: errnoDiagnosticCode(error),
      };
    }
  }
  recordDiagnostic(lastFailure ?? { locker: 'none', code: 'NO_DIRECT_LOCKER' });
  return false;
}

const exec = promisify(execFile);
async function run(args: string[]): Promise<string> {
  const { stdout } = await exec('/usr/bin/hyprctl', args, { timeout: 3000, maxBuffer: 16384 });
  return stdout.trim();
}
async function version() {
  const value = JSON.parse(await run(['-j', 'version']));
  if (value.version !== '0.56.2' || !/^[a-f0-9]{40}$/.test(value.commit) || value.dirty)
    throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  return value;
}
export async function supportsLinuxPrivacy(): Promise<boolean> {
  if (process.platform !== 'linux' || !process.env.HYPRLAND_INSTANCE_SIGNATURE) return false;
  try {
    const current = await version();
    if (app.isPackaged) {
      const meta = JSON.parse(
        await fs.readFile(
          path.join(
            process.resourcesPath,
            'tools',
            'remote-desktop',
            'cindy-hyprland-privacy.json',
          ),
          'utf8',
        ),
      );
      return meta.hash === current.commit;
    }
    const header = await fs.readFile('/usr/include/hyprland/src/version.h', 'utf8');
    return header.includes(`"${current.commit}"`);
  } catch {
    return false;
  }
}
export async function prepareLinuxPrivacy(
  currentOwner: () => boolean,
  allowLoad = false,
): Promise<void> {
  const current = await version();
  const source = path.join(app.getAppPath(), 'native', 'remote-desktop', 'hyprland-privacy');
  let directory = path.join(process.resourcesPath, 'tools', 'remote-desktop');
  if (!app.isPackaged) {
    const hash = createHash('sha256').update(current.abiHash).update(process.arch);
    for (const file of ['main.cpp', 'gate.hpp', 'build.mjs'])
      hash.update(await fs.readFile(path.join(source, file)));
    for (const file of ['illustration.webp', 'wordmark.png', 'wordmark-light.png'])
      hash.update(
        await fs.readFile(path.join(source, '../../../src/renderer/assets/splash', file)),
      );
    directory = path.join(app.getPath('userData'), 'remote-desktop', 'native', hash.digest('hex'));
    try {
      await fs.access(path.join(directory, 'cindy-hyprland-privacy.json'));
    } catch {
      await exec('node', [path.join(source, 'build.mjs'), directory], {
        timeout: 120000,
        maxBuffer: 64000,
      });
    }
  }
  const meta = JSON.parse(
    await fs.readFile(path.join(directory, 'cindy-hyprland-privacy.json'), 'utf8'),
  );
  if (meta.hash !== current.commit) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  const identity = `ready:${meta.source}`;
  const existing = await run(['cindy-privacy', '{"op":"probe"}']).catch(() => '');
  if (!currentOwner()) throw new Error('DESKTOP_LEASE_EXPIRED');
  if (existing !== identity && !allowLoad) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  if (existing.startsWith('ready:') && existing !== identity) {
    const retired = await run(['cindy-privacy', '{"op":"retire"}']);
    if (!path.isAbsolute(retired) || !retired.endsWith('/cindy-hyprland-privacy.so'))
      throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    await run(['plugin', 'unload', retired]);
  }
  if (existing !== identity) {
    if (!currentOwner()) throw new Error('DESKTOP_LEASE_EXPIRED');
    await run(['plugin', 'load', path.join(directory, 'cindy-hyprland-privacy.so')]);
  }
  const deadline = Date.now() + 3000;
  let state = await run(['cindy-privacy', '{"op":"probe"}']);
  while (state === `loading:${meta.source}` && Date.now() < deadline && currentOwner()) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    state = await run(['cindy-privacy', '{"op":"probe"}']);
  }
  if (state !== identity || !currentOwner()) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
}
export interface LinuxPrivacyRuntime {
  prepare(): Promise<void>;
  call(request: Record<string, unknown>): Promise<string>;
  labels(): string[];
  hasLocker?(): Promise<boolean>;
  launchDirectLocker?(options?: LinuxDirectLockerAttemptOptions): Promise<boolean>;
  now?(): number;
}
const runtime: LinuxPrivacyRuntime = {
  prepare: () => prepareLinuxPrivacy(() => true),
  call: (request) => run(['cindy-privacy', JSON.stringify(request)]),
  labels: () => [
    ...['status', 'hint', 'title', 'detail', 'cancel', 'disconnect'].map((key) =>
      t(`privacyExit.${key}`),
    ),
    t('awayGuard.status'),
    t('awayGuard.hintLinux'),
  ],
  hasLocker: () => hasLinuxScreenLocker(),
  launchDirectLocker: (options) => launchLinuxDirectLocker(options),
  now: Date.now,
};

export async function readLinuxPhysicalIdleMs(): Promise<number | null> {
  try {
    const value = Number(await run(['cindy-privacy', '{"op":"idle"}']));
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

export class LinuxPrivacyScreen {
  private generation = 0;
  private persistent = false;
  private lockRequested = false;
  private lockingSince: number | null = null;
  private fallbackLockerRunning = false;
  private fallbackLockerExhausted = false;
  private triedFallbackLockers = new Set<string>();
  private lastFallbackFailure: { locker: string; code: string } | null = null;
  private token: string | null = null;
  private covering: Promise<void> | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private resume?: () => Promise<void>;
  private pausing?: Promise<() => Promise<void>>;
  private cleanup: Promise<unknown> = Promise.resolve();
  get inputShielded(): boolean {
    return this.persistent && this.token !== null;
  }
  get active(): boolean {
    return this.token !== null;
  }
  constructor(
    private readonly stopped: () => void | Promise<void>,
    private readonly suspendInput: () => Promise<() => Promise<void>>,
    private readonly native: LinuxPrivacyRuntime = runtime,
    private readonly keepAwake: (awake: boolean) => void = () => {},
    private readonly failed: () => void | Promise<void> = stopped,
  ) {}
  private now(): number {
    return this.native.now?.() ?? Date.now();
  }
  private async requestLock(token: string): Promise<void> {
    if (this.token !== token || !this.persistent || this.lockRequested) return;
    this.lockRequested = true;
    try {
      const state = await this.native.call({ op: 'lock', token });
      if (this.token === token && state === 'locking' && this.lockingSince === null) {
        this.lockingSince = this.now();
      }
    } catch (error) {
      if (this.token === token) this.lockRequested = false;
      throw error;
    }
  }
  async coverOnExit(current: () => boolean): Promise<void> {
    if (this.persistent) return;
    if (this.covering) return this.covering;
    const hadToken = this.token !== null;
    const pending = (async () => {
      if (this.native.hasLocker && !(await this.native.hasLocker())) {
        throw new Error('DESKTOP_LOCK_UNAVAILABLE');
      }
      if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
      await this.set(true, current);
      const token = this.token;
      if (!token || !current()) {
        if (!hadToken && token && token === this.token && !this.persistent) this.stop();
        throw new Error('DESKTOP_LEASE_EXPIRED');
      }
      const adoptGeneration = ++this.generation;
      clearTimeout(this.timer);
      try {
        const state = await this.native.call({ op: 'away', token });
        if (
          token !== this.token ||
          adoptGeneration !== this.generation ||
          !['active', 'locking', 'locked'].includes(state)
        )
          throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
        this.persistent = true;
        this.resetFallbackState();
        this.lockingSince = state === 'locking' ? this.now() : null;
        this.keepAwake(true);
        this.schedule(adoptGeneration, () => true);
      } catch (error) {
        if (token === this.token && adoptGeneration === this.generation && !this.persistent) {
          if (hadToken && current()) this.schedule(adoptGeneration, current);
          else this.stop();
        }
        throw error;
      }
    })();
    this.covering = pending;
    try {
      await pending;
    } finally {
      if (this.covering === pending) this.covering = null;
    }
  }
  stopSession(): void {
    if (!this.persistent) this.stop();
  }
  async lockOnExit(): Promise<void> {
    if (this.covering) await this.covering.catch(() => {});
    if (this.persistent && this.token) await this.requestLock(this.token);
  }
  async set(enabled: boolean, current: () => boolean): Promise<void> {
    if (this.persistent) return;
    if (!enabled) {
      const resuming = this.pausing ?? Promise.resolve(this.resume);
      this.stop();
      await this.cleanup;
      const resume = await resuming;
      if (current()) await resume?.();
      return;
    }
    if (this.token && current()) return;
    const generation = ++this.generation;
    const valid = () => generation === this.generation && current();
    await this.cleanup;
    await this.native.prepare();
    if (!valid()) throw new Error('DESKTOP_LEASE_EXPIRED');
    const token = randomBytes(16).toString('hex');
    this.token = token;
    try {
      let state = await this.native.call({
        op: 'start',
        token,
        labels: this.native.labels(),
        dark: nativeTheme.shouldUseDarkColors,
      });
      const deadline = Date.now() + 2000;
      while (state === 'starting' && valid() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        state = await this.native.call({ op: 'ping', token });
      }
      if (!valid()) throw new Error('DESKTOP_LEASE_EXPIRED');
      if (state !== 'active') throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      this.schedule(generation, current);
    } catch (error) {
      if (this.token === token) this.stop();
      else {
        this.cleanup = this.native.call({ op: 'stop', token }).catch(() => {});
        await this.cleanup;
      }
      throw error;
    }
  }
  private schedule(generation: number, current: () => boolean): void {
    this.timer = setTimeout(() => {
      void this.poll(generation, current);
    }, this.persistent ? 1000 : 250);
    this.timer.unref();
  }
  private async poll(generation: number, current: () => boolean): Promise<void> {
    const token = this.token;
    const valid = () =>
      !!token && this.token === token && generation === this.generation && (this.persistent || current());
    if (!valid()) {
      if (generation === this.generation) this.stop();
      return;
    }
    try {
      const state = await this.native.call({ op: 'ping', token });
      if (!valid()) return;
      if (this.persistent && state === 'locked') {
        this.stop();
        return;
      }
      if (this.persistent && state === 'locking') {
        const now = this.now();
        if (this.lockingSince === null) this.lockingSince = now;
        if (
          !this.fallbackLockerRunning &&
          !this.fallbackLockerExhausted &&
          now - this.lockingSince >= LINUX_LOCK_FALLBACK_DELAY_MS
        ) {
          this.fallbackLockerRunning = true;
          let launched = false;
          let exitTracked = false;
          if (this.native.launchDirectLocker) {
            launched = await this.native
              .launchDirectLocker({
                skipLockers: this.triedFallbackLockers,
                priorFailure: this.lastFallbackFailure,
                onLaunched: ({ locker, executable, exited }) => {
                  this.triedFallbackLockers.add(executable);
                  if (!exited) return;
                  exitTracked = true;
                  void exited.then((code) => {
                    if (
                      this.token !== token ||
                      generation !== this.generation ||
                      !this.persistent
                    ) {
                      return;
                    }
                    this.lastFallbackFailure = { locker, code };
                    this.fallbackLockerRunning = false;
                  });
                },
              })
              .catch((error) => {
                log.warn('fallback direct locker launch failed', {
                  code: errnoDiagnosticCode(error),
                });
                return false;
              });
          }
          if (!valid()) return;
          if (!launched) {
            this.fallbackLockerRunning = false;
            this.fallbackLockerExhausted = true;
          } else if (!exitTracked) {
            this.fallbackLockerExhausted = true;
          }
        }
        this.schedule(generation, () => true);
        return;
      }
      this.resetFallbackState();
      if (this.persistent) this.keepAwake(true);
      if (state === 'pending') {
        const pausing = this.suspendInput();
        this.pausing = pausing;
        const resume = await pausing;
        if (this.pausing === pausing) this.pausing = undefined;
        if (!valid()) return;
        this.resume = resume;
        if ((await this.native.call({ op: 'confirm', token })) !== 'confirming')
          throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      } else if (state === 'resume') {
        await this.resume?.();
        if (!valid()) return;
        this.resume = undefined;
        if ((await this.native.call({ op: 'resume', token })) !== 'active')
          throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      } else if (state === 'disconnect') {
        await this.finish(generation, true);
        return;
      } else if (state !== 'active' && state !== 'confirming')
        throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      if (valid()) this.schedule(generation, this.persistent ? () => true : current);
    } catch {
      if (valid()) await this.finish(generation, false);
    }
  }
  private async finish(generation: number, chosen: boolean): Promise<void> {
    try {
      if (this.persistent) await this.lockOnExit();
      else if (chosen) await this.stopped();
      else await this.failed();
    } catch {
    } finally {
      if (generation === this.generation) this.stop();
    }
  }
  private resetFallbackState(): void {
    this.lockingSince = null;
    this.fallbackLockerRunning = false;
    this.fallbackLockerExhausted = false;
    this.triedFallbackLockers.clear();
    this.lastFallbackFailure = null;
  }
  stop(): void {
    this.persistent = false;
    this.lockRequested = false;
    this.resetFallbackState();
    this.keepAwake(false);
    this.generation++;
    clearTimeout(this.timer);
    this.resume = undefined;
    this.pausing = undefined;
    const token = this.token;
    this.token = null;
    if (token) this.cleanup = this.native.call({ op: 'stop', token }).catch(() => {});
  }
}

export interface LinuxAwayCoverDeps {
  enabled(): boolean;
  coverActive(): boolean;
  remoteSessionActive(): boolean;
  isUnlocked(): Promise<boolean>;
  hasLocker?(): Promise<boolean>;
  prepare(): Promise<void>;
  readIdleMs(): Promise<number | null>;
  awayAfterMs(): number;
  cover(): Promise<void>;
  keepAwake(awake: boolean): void;
  now(): number;
  onError(error: unknown): void;
  notifyFailure?(reason: AwayGuardFailure): void;
  clearFailure?(): void;
}

export class LinuxAwayCoverController {
  private loaded = false;
  private busy = false;
  private retryAt = 0;
  private lastFailure?: AwayGuardFailure;

  constructor(private readonly deps: LinuxAwayCoverDeps) {}

  get backgroundFailure(): AwayGuardFailure | undefined {
    return this.lastFailure;
  }

  resetBackoff(): void {
    this.retryAt = 0;
    this.lastFailure = undefined;
  }

  async tick(): Promise<void> {
    if (this.busy || this.deps.coverActive() || this.deps.remoteSessionActive()) return;
    if (!this.deps.enabled()) {
      this.retryAt = 0;
      this.lastFailure = undefined;
      this.deps.clearFailure?.();
      this.deps.keepAwake(false);
      return;
    }
    if (this.deps.now() < this.retryAt) {
      this.deps.keepAwake(false);
      return;
    }
    this.busy = true;
    try {
      if (!(await this.deps.isUnlocked())) {
        if (!this.deps.coverActive() && !this.deps.remoteSessionActive()) {
          this.deps.keepAwake(false);
        }
        return;
      }
      if (this.deps.hasLocker && !(await this.deps.hasLocker())) {
        throw new Error('DESKTOP_LOCK_UNAVAILABLE');
      }
      if (!this.loaded) {
        await this.deps.prepare();
        this.loaded = true;
      }
      const idle = await this.deps.readIdleMs();
      if (this.deps.coverActive() || this.deps.remoteSessionActive()) return;
      if (!this.deps.enabled() || idle === null) {
        this.deps.keepAwake(false);
        return;
      }
      if (idle < this.deps.awayAfterMs()) {
        if (this.lastFailure !== undefined) {
          this.lastFailure = undefined;
          this.deps.clearFailure?.();
        }
        this.deps.keepAwake(true);
        return;
      }
      await this.deps.cover();
      if (this.lastFailure !== undefined) {
        this.lastFailure = undefined;
        this.deps.clearFailure?.();
      }
      this.deps.keepAwake(true);
    } catch (error) {
      this.loaded = false;
      this.retryAt = this.deps.now() + AWAY_GUARD_RETRY_MS;
      if (!this.deps.coverActive() && !this.deps.remoteSessionActive()) {
        this.deps.keepAwake(false);
      }
      this.deps.onError(error);
      const reason = awayGuardFailure(error);
      if (this.deps.enabled() && reason !== this.lastFailure) {
        this.lastFailure = reason;
        this.deps.notifyFailure?.(reason);
      }
    } finally {
      this.busy = false;
    }
  }
}
