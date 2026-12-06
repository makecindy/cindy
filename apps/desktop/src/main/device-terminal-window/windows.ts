/**
 * Device terminal windows (shared/deviceTerminal.ts): 「终端」 on one of the person's devices opens a window that runs
 * this computer's OpenSSH client with the device's terminal alias, `ssh <alias>`.
 *
 * - Lifecycle: the auxiliary window baseline (resource-usage-window/controller.ts), shaped like the remote desktop
 *   viewer: one window per device plus at most one unbound, hidden spare. Opening the same device again focuses its
 *   window; closing a window ends its SSH session and hides the window for reuse, or releases it when a spare waits. The spare is only kept while some
 *   device has a ready alias, so people who never use SSH do not pay for a hidden renderer: it is checked again whenever
 *   the SSH hosts change, prepared once a device becomes reachable and released once none is.
 * - Authority: the main window asks with a device id only. Main reads the alias from the SSH access controller (the
 *   same ready state the device panel uses to show `ssh <alias>`), validates it and spawns OpenSSH with it as the only
 *   argument, without a shell. The terminal window can only start, type into and resize its own session, and every
 *   call carries the generation it was bound with, so a late call cannot reach the next device's session.
 * - The PTY registry is separate from the task terminals and Agent jobs (terminal/hostTerminalService.ts): these
 *   sessions are never listed to or readable by an Agent, and a destroyed window kills them instead of moving them to
 *   the main window.
 */
import { ipcMain, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import {
  DEVICE_TERMINAL,
  type DeviceTerminalSnapshot,
  type DeviceTerminalTarget,
} from '../../shared/deviceTerminal.js';
import type { SupportedLocale } from '../../shared/locale.js';
import { getAppCapabilities } from '../appCapabilities.js';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { getSelfDeviceId } from '../device-link/index.js';
import { t } from '../i18n.desktop.js';
import { createLogger } from '../logger.js';
import { ResourceUsageWindowController } from '../resource-usage-window/controller.js';
import { createResourceUsageWindow } from '../resource-usage-window/window.js';
import {
  assertTrustedAppRendererEvent,
  isTrustedCindyRendererWindow,
  isTrustedTopLevelCindyRendererEvent,
} from '../security/trustedAppRenderer.js';
import { hasReadyDeviceSshAlias, onSshDeviceHostsChanged, readyDeviceSshAlias } from '../ssh-access/ipc.desktop.js';
import type { PtySpawnFn } from '../terminal/ptyFactory.js';
import { PtyManager } from '../terminal/ptyManager.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { markDeviceTerminalWindow } from './registry.js';
import { isSafeSshAlias, resolveSshProgram, type SshProgram } from './sshCommand.js';

const log = createLogger('device-terminal');

/** xterm grids beyond this are not real windows. */
const MAX_DIMENSION = 1000;
/** One paste; larger input is dropped rather than queued into the PTY. */
const MAX_WRITE_CHARS = 1024 * 1024;

type BoundTarget = DeviceTerminalTarget & { alias: string };

type Entry = {
  window: BrowserWindow | null;
  controller: ResourceUsageWindowController;
  target: BoundTarget | null;
  generation: number;
  ptyId: string | null;
};

export interface DeviceTerminalWindowsOptions {
  /** Tests inject a fake PTY. */
  spawn?: PtySpawnFn;
  /** Tests inject the binary lookup. */
  program?: (alias: string) => SshProgram | null;
  platform?: NodeJS.Platform;
  /** Keep a hidden unbound spare window ready while SSH hosts exist. Default true; desktop disables to avoid idle renderer memory. */
  enableSpareReplenish?: boolean;
}

const available = (): boolean => getAppCapabilities().canUseDeviceLink && !isAppSessionBoundaryPending();

function parseTarget(raw: unknown): DeviceTerminalTarget | null {
  if (!raw || typeof raw !== 'object') return null;
  const { deviceId, name } = raw as Record<string, unknown>;
  if (typeof deviceId !== 'string' || !deviceId.trim() || deviceId.length > 256) return null;
  if (typeof name !== 'string' || name.length > 256) return null;
  return { deviceId, name };
}

const isDimension = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= MAX_DIMENSION;

export class DeviceTerminalWindows {
  private readonly entries = new Set<Entry>();
  private readonly ptys: PtyManager<WebContents>;
  private readonly program: (alias: string) => SshProgram | null;
  private readonly platform: NodeJS.Platform;
  private readonly enableSpareReplenish: boolean;
  private locale: SupportedLocale | null = null;
  /** Shared across windows, so a generation names one binding of one window. */
  private generation = 0;
  /** Bumped by reset(); an asynchronous spare check or open that started before it does nothing afterwards. */
  private epoch = 0;
  /** Spare checks overlap when the SSH hosts change quickly; only the latest one acts. */
  private spareCheck = 0;

  constructor(
    private readonly isOpenSender: (sender: WebContents) => boolean,
    options: DeviceTerminalWindowsOptions = {},
  ) {
    this.program = options.program ?? ((alias) => resolveSshProgram(alias));
    this.platform = options.platform ?? process.platform;
    this.enableSpareReplenish = options.enableSpareReplenish ?? true;
    this.ptys = new PtyManager<WebContents>({
      spawn: options.spawn,
      sink: {
        emitData: (owner, { id, chunk }) => {
          const entry = this.byPty(id);
          if (entry) this.send(owner, DEVICE_TERMINAL.DATA, { generation: entry.generation, chunk });
        },
        emitExit: (owner, { id, exit }) => {
          const entry = this.byPty(id);
          if (entry) this.send(owner, DEVICE_TERMINAL.EXIT, { generation: entry.generation, exit });
        },
      },
    });
  }

  /** Keeps one hidden, unbound window ready while some device can be reached over SSH, and none otherwise. */
  async syncSpare(): Promise<void> {
    if (!available()) return;
    if (!this.enableSpareReplenish) {
      for (const spare of [...this.entries].filter((e) => !e.target)) {
        this.entries.delete(spare);
        spare.controller.dispose();
      }
      return;
    }
    const epoch = this.epoch;
    const check = ++this.spareCheck;
    const reachable = await hasReadyDeviceSshAlias();
    if (epoch !== this.epoch || check !== this.spareCheck || !available()) return;
    // An unbound window is always hidden: open() binds before showing, close() hides before unbinding.
    const spares = [...this.entries].filter((e) => !e.target);
    if (reachable) {
      if (spares.length === 0) this.create().controller.prewarm();
      return;
    }
    for (const spare of spares) {
      this.entries.delete(spare);
      spare.controller.dispose();
    }
  }

  async open(sender: WebContents, raw: unknown): Promise<void> {
    if (!this.isOpenSender(sender) || !available()) throwIpcError('PERMISSION_DENIED', 'Device terminal unavailable');
    const target = parseTarget(raw);
    if (!target || target.deviceId === getSelfDeviceId()) throwIpcError('INVALID_PARAMS', 'Invalid device terminal target');
    const epoch = this.epoch;
    const alias = await readyDeviceSshAlias(target.deviceId);
    if (!alias || !isSafeSshAlias(alias)) throwIpcError('PRECONDITION_FAILED', 'SSH_NOT_READY');
    if (epoch !== this.epoch || !available() || sender.isDestroyed()) {
      throwIpcError('PERMISSION_DENIED', 'Device terminal unavailable');
    }
    let entry = [...this.entries].find((e) => e.target?.deviceId === target.deviceId);
    if (entry) {
      // Already open: keep the session; a rename only changes the title and the alias of the next connection.
      entry.target = { ...target, alias };
      this.publish(entry);
    } else {
      entry = [...this.entries].find((e) => !e.target) ?? this.create();
      this.bind(entry, { ...target, alias });
    }
    entry.controller.open(sender);
    if (this.enableSpareReplenish) void this.syncSpare();
  }

  setLocale(locale: SupportedLocale): void {
    this.locale = locale;
    for (const entry of this.entries) entry.controller.setLocale(locale);
  }

  /** Sign-out, account change, main window teardown and quit: end every session and drop every window. */
  reset(): void {
    this.epoch += 1;
    for (const entry of this.entries) {
      this.endSession(entry);
      entry.target = null;
      entry.controller.dispose();
    }
    this.entries.clear();
  }

  register(): void {
    onSshDeviceHostsChanged(() => void this.syncSpare());
    ipcMain.handle(DEVICE_TERMINAL.OPEN, (event, target) => {
      assertTrustedAppRendererEvent(event);
      return this.open(event.sender, target);
    });
    ipcMain.handle(DEVICE_TERMINAL.STATE, (event) => this.snapshot(this.entry(event)));
    ipcMain.handle(DEVICE_TERMINAL.READY, (event) => {
      this.entry(event).controller.markRendererReady(event.sender);
    });
    ipcMain.handle(DEVICE_TERMINAL.PRESENTED, (event) => {
      this.entry(event).controller.markPresentationReady(event.sender);
    });
    ipcMain.handle(DEVICE_TERMINAL.START, (event, generation, cols, rows) =>
      this.start(this.entry(event), event.sender, generation, cols, rows),
    );
    // Keystrokes and resizes are fire-and-forget: a stale or foreign call is dropped, never thrown at the sender.
    ipcMain.on(DEVICE_TERMINAL.WRITE, (event, generation, data) => {
      const entry = this.entryOrNull(event);
      if (!entry?.ptyId || generation !== entry.generation) return;
      if (typeof data !== 'string' || data.length === 0 || data.length > MAX_WRITE_CHARS) return;
      this.ptys.write(entry.ptyId, data);
    });
    ipcMain.on(DEVICE_TERMINAL.RESIZE, (event, generation, cols, rows) => {
      const entry = this.entryOrNull(event);
      if (!entry?.ptyId || generation !== entry.generation || !isDimension(cols) || !isDimension(rows)) return;
      this.ptys.resize(entry.ptyId, cols, rows);
    });
  }

  private async start(entry: Entry, sender: WebContents, generation: unknown, cols: unknown, rows: unknown): Promise<void> {
    if (!isDimension(cols) || !isDimension(rows)) throwIpcError('INVALID_PARAMS', 'Invalid terminal size');
    const current = () => entry.target !== null && generation === entry.generation && available() && !sender.isDestroyed();
    if (!current()) throwIpcError('PRECONDITION_FAILED', 'DEVICE_TERMINAL_STALE');
    // Read the alias again: a rename moves it, and access can be turned off while the window stays open.
    const alias = await readyDeviceSshAlias(entry.target!.deviceId);
    if (!current()) throwIpcError('PRECONDITION_FAILED', 'DEVICE_TERMINAL_STALE');
    if (!alias || !isSafeSshAlias(alias)) throwIpcError('PRECONDITION_FAILED', 'SSH_NOT_READY');
    entry.target = { ...entry.target!, alias };
    const program = this.program(alias);
    if (!program) throwIpcError('PRECONDITION_FAILED', 'SSH_NOT_FOUND');
    this.endSession(entry);
    const id = `device-terminal-${randomUUID()}`;
    try {
      this.ptys.create({ id, cwd: os.homedir(), cols, rows, owner: sender, program });
    } catch (error) {
      log.warn('ssh spawn failed', { error: error instanceof Error ? error.message : String(error) });
      throwIpcError('PRECONDITION_FAILED', 'SPAWN_FAILED');
    }
    entry.ptyId = id;
  }

  private create(): Entry {
    const entry: Entry = { window: null, controller: null!, target: null, generation: ++this.generation, ptyId: null };
    entry.controller = new ResourceUsageWindowController({
      isOpenSender: this.isOpenSender,
      // An independent top-level window; it does not follow the main window's minimize/hide.
      prewarmWork: false,
      // A live SSH session survives minimize, Space switches and fullscreen; only closing ends it.
      pauseWhenHidden: false,
      activityChannel: DEVICE_TERMINAL.ACTIVE,
      activityPayload: () => this.snapshot(entry),
      localeChannel: DEVICE_TERMINAL.LOCALE,
      onCloseRequested: (win) => this.close(entry, win),
      resolveNativeTitle: () => this.title(entry),
      createWindow: () => {
        const win = createResourceUsageWindow(undefined, {
          title: t('deviceTerminal.title'),
          preload: 'deviceTerminalPreload.js',
          query: 'deviceTerminal',
          hash: '/device-terminal',
          width: 860,
          height: 560,
          minWidth: 480,
          minHeight: 300,
          register: markDeviceTerminalWindow,
        });
        entry.window = win;
        // ⌘W closes the window on macOS. Ctrl+W elsewhere belongs to the shell (delete a word), and Windows and
        // Linux have no application menu that would take it.
        win.webContents.on('before-input-event', (event, input) => {
          if (this.platform === 'darwin' && input.type === 'keyDown' && input.code === 'KeyW' && input.meta) {
            event.preventDefault();
            this.close(entry, win);
          }
        });
        // A reload, crash or closed window drops the session it was showing.
        const retire = () => this.endSession(entry);
        win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
          if (isMainFrame && !isInPlace) retire();
        });
        win.webContents.on('render-process-gone', retire);
        win.on('closed', () => {
          retire();
          if (entry.window === win) entry.window = null;
        });
        return win;
      },
    });
    this.entries.add(entry);
    if (this.locale) entry.controller.setLocale(this.locale);
    return entry;
  }

  private bind(entry: Entry, target: BoundTarget): void {
    this.endSession(entry);
    entry.target = target;
    entry.generation = ++this.generation;
    this.publish(entry);
  }

  /**
   * Closing ends the session. One hidden, unbound window is kept for the next device; when another one already waits,
   * this window is released instead, so closing several devices' terminals leaves a single hidden window.
   */
  private close(entry: Entry, win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    if (!this.enableSpareReplenish || [...this.entries].some((other) => other !== entry && !other.target)) {
      this.endSession(entry);
      this.entries.delete(entry);
      entry.controller.dispose();
      return;
    }
    entry.controller.close(win.webContents);
    this.endSession(entry);
    entry.target = null;
    entry.generation = ++this.generation;
    this.publish(entry);
  }

  private endSession(entry: Entry): void {
    const id = entry.ptyId;
    entry.ptyId = null;
    if (id) this.ptys.dispose(id);
  }

  private publish(entry: Entry): void {
    const win = entry.window;
    if (!win || win.isDestroyed()) return;
    win.setTitle(this.title(entry));
    this.send(win.webContents, DEVICE_TERMINAL.ACTIVE, this.snapshot(entry));
  }

  private snapshot(entry: Entry): DeviceTerminalSnapshot {
    return { generation: entry.generation, target: entry.target ? { ...entry.target } : null };
  }

  private title(entry: Entry): string {
    return [entry.target?.name, t('deviceTerminal.title')].filter(Boolean).join(' · ');
  }

  private byPty(id: string): Entry | null {
    return [...this.entries].find((e) => e.ptyId === id) ?? null;
  }

  private send(contents: WebContents, channel: string, payload: unknown): void {
    if (contents.isDestroyed()) return;
    try {
      contents.send(channel, payload);
    } catch {
      // The window can be destroyed between the check and the send.
    }
  }

  private entryOrNull(event: IpcMainEvent | IpcMainInvokeEvent): Entry | null {
    if (!isTrustedTopLevelCindyRendererEvent(event)) return null;
    const entry = [...this.entries].find(
      (e) => e.window && !e.window.isDestroyed() && e.window.webContents === event.sender,
    );
    return entry && isTrustedCindyRendererWindow(entry.window) ? entry : null;
  }

  private entry(event: IpcMainInvokeEvent): Entry {
    const entry = this.entryOrNull(event);
    if (!entry) throwIpcError('PERMISSION_DENIED', 'Invalid terminal window');
    return entry;
  }
}
