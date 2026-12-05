import { app, nativeTheme } from 'electron';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { t } from '../i18n.desktop';
import { AWAY_GUARD_RETRY_MS } from './awayGuard';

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
  // Hyprland reloads configuration after plugin load/unload. Install only
  // before a lease exists, never while a temporary viewer layout is active.
  const identity = `ready:${meta.source}`;
  const existing = await run(['cindy-privacy', '{"op":"probe"}']).catch(() => '');
  if (!currentOwner()) throw new Error('DESKTOP_LEASE_EXPIRED');
  if (existing !== identity && !allowLoad) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
  if (existing.startsWith('ready:') && existing !== identity) {
    // The old plugin atomically refuses retirement while owned and refuses new
    // owners after retirement. Never unload another connection's active mask.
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
interface Runtime {
  prepare(): Promise<void>;
  call(request: Record<string, unknown>): Promise<string>;
  labels(): string[];
}
const runtime: Runtime = {
  prepare: () => prepareLinuxPrivacy(() => true),
  call: (request) => run(['cindy-privacy', JSON.stringify(request)]),
  labels: () => [
    ...['status', 'hint', 'title', 'detail', 'cancel', 'disconnect'].map((key) =>
      t(`privacyExit.${key}`),
    ),
    // Away covers show what is going on too (docs/product-rules/privacy-screen.md).
    t('awayGuard.status'),
    t('awayGuard.hintLinux'),
  ],
};

/**
 * Milliseconds since the last physical input the compositor saw, for this computer's
 * away time (Electron's idle time is not reliable on native Wayland). Null when the
 * plugin is not loaded. Only a duration crosses hyprctl, never input contents.
 */
export async function readLinuxPhysicalIdleMs(): Promise<number | null> {
  try {
    const value = Number(await run(['cindy-privacy', '{"op":"idle"}']));
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

/** The compositor owns masking/input exclusion and a six-second owner watchdog.
 * This adapter reuses the controller's lease and input-pause lifecycle. It never
 * creates a second viewer, changes system config or handles passwords. */
export class LinuxPrivacyScreen {
  private generation = 0;
  private persistent = false;
  private token: string | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private resume?: () => Promise<void>;
  private pausing?: Promise<() => Promise<void>>;
  private cleanup: Promise<unknown> = Promise.resolve();
  private coverEpoch = 0;
  get transitionEpoch(): number {
    return this.coverEpoch;
  }
  get inputShielded(): boolean {
    return this.persistent && this.token !== null;
  }
  get active(): boolean {
    return this.token !== null;
  }
  constructor(
    /** Someone here chose to disconnect in the compositor's confirmation. */
    private readonly stopped: () => void | Promise<void>,
    private readonly suspendInput: () => Promise<() => Promise<void>>,
    private readonly native: Runtime = runtime,
    private readonly keepAwake: (awake: boolean) => void = () => {},
    /**
     * The session masks stopped answering and nobody here chose to leave: the session ends
     * under exit protection instead of a local-exit lock.
     */
    private readonly failed: () => void | Promise<void> = stopped,
  ) {}
  /** Adopt the same compositor masks without uncovering between owners. */
  async coverOnExit(current: () => boolean): Promise<void> {
    if (this.persistent) return;
    await this.set(true, current);
    const token = this.token;
    if (!token || !current()) throw new Error('DESKTOP_LEASE_EXPIRED');
    const state = await this.native.call({ op: 'away', token });
    if (token !== this.token || !['active', 'locking', 'locked'].includes(state))
      throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    this.generation++; // retire in-flight polls bound to the remote lease
    this.persistent = true;
    this.keepAwake(true);
    // The old poll was tied to the remote lease. The same token now survives it.
    clearTimeout(this.timer);
    this.schedule(this.generation, () => true);
  }
  stopSession(): void {
    if (!this.persistent) this.stop();
  }
  async lockOnExit(): Promise<void> {
    if (this.persistent && this.token)
      await this.native.call({ op: 'lock', token: this.token });
  }
  async set(enabled: boolean, current: () => boolean): Promise<void> {
    // Remote toggles cannot remove a cover that now protects local absence.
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
    this.coverEpoch += 1;
    try {
      let state = await this.native.call({
        op: 'start',
        token,
        labels: this.native.labels(),
        dark: nativeTheme.shouldUseDarkColors,
      });
      // Do not acknowledge privacy until each powered display has rendered its
      // first mask. A disconnected/stalled output fails the toggle closed.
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
        // A stop may have reached the compositor before this late start. Retire
        // the old owner again after its reply, without touching a replacement.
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
        this.schedule(generation, () => true);
        return;
      }
      // Persistent privacy cover keeps the display awake until the system locks.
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
  /** `chosen`: someone here asked to disconnect; otherwise the masks failed. */
  private async finish(generation: number, chosen: boolean): Promise<void> {
    try {
      if (this.persistent) await this.lockOnExit();
      else if (chosen) await this.stopped();
      else await this.failed();
    } catch {
      /* The native away watchdog locks before releasing a persistent mask. */
    } finally {
      if (generation === this.generation) this.stop();
    }
  }
  stop(): void {
    this.persistent = false;
    this.keepAwake(false);
    this.generation++;
    clearTimeout(this.timer);
    this.resume = undefined;
    this.pausing = undefined;
    const token = this.token;
    this.token = null;
    if (token) {
      this.coverEpoch += 1;
      this.cleanup = this.native.call({ op: 'stop', token }).catch(() => {});
    }
  }
}

export interface LinuxAwayCoverDeps {
  enabled(): boolean;
  /** True while a persistent compositor cover is already active. */
  coverActive(): boolean;
  /** True while a remote desktop viewer lease owns the compositor masks. */
  remoteSessionActive(): boolean;
  /** Positive proof that the Hyprland session is unlocked; fails closed to false. */
  isUnlocked(): Promise<boolean>;
  prepare(): Promise<void>;
  readIdleMs(): Promise<number | null>;
  awayAfterMs(): number;
  cover(): Promise<void>;
  keepAwake(awake: boolean): void;
  now(): number;
  onError(error: unknown): void;
}

/**
 * Hyprland automatic privacy-screen state machine: mirrors AwayGuardController's
 * fail-safe rules so the display assertion is only held while the session is unlocked,
 * the compositor plugin is ready, and physical idle time is readable. Any failure
 * releases the display and backs off for AWAY_GUARD_RETRY_MS so the OS can lock.
 */
export class LinuxAwayCoverController {
  private loaded = false;
  private busy = false;
  private retryAt = 0;

  constructor(private readonly deps: LinuxAwayCoverDeps) {}

  async tick(): Promise<void> {
    // A live session or active cover owns the compositor masks and display assertion.
    if (this.busy || this.deps.coverActive() || this.deps.remoteSessionActive()) return;
    if (!this.deps.enabled()) {
      this.retryAt = 0;
      this.deps.keepAwake(false);
      return;
    }
    if (this.deps.now() < this.retryAt) {
      this.deps.keepAwake(false);
      return;
    }
    this.busy = true;
    try {
      // Do not hold the display awake while the compositor session is locked (or unreadable).
      if (!(await this.deps.isUnlocked())) {
        if (!this.deps.coverActive() && !this.deps.remoteSessionActive()) {
          this.deps.keepAwake(false);
        }
        return;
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
      this.deps.keepAwake(true);
      if (idle < this.deps.awayAfterMs()) return;
      await this.deps.cover();
    } catch (error) {
      this.loaded = false;
      this.retryAt = this.deps.now() + AWAY_GUARD_RETRY_MS;
      if (!this.deps.coverActive() && !this.deps.remoteSessionActive()) {
        this.deps.keepAwake(false);
      }
      this.deps.onError(error);
    } finally {
      this.busy = false;
    }
  }
}
