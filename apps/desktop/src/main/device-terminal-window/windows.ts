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
import { openHostTerminal, type TerminalHost } from './deviceTerminalBridgeCore.js';
import { markDeviceTerminalWindow } from './registry.js';
import { resolveTerminalTarget, startDeviceTerminal, writeDeviceTerminal, resizeDeviceTerminal } from './deviceTerminalCommandsCore.js';
import { resolveSshProgram, type SshProgram } from './sshCommand.js';

const log = createLogger('device-terminal');

type BoundTarget = DeviceTerminalTarget & { alias: string };

type Entry = {
  window: BrowserWindow | null;
  controller: ResourceUsageWindowController;
  target: BoundTarget | null;
  generation: number;
  ptyId: string | null;
  remote?: Awaited<ReturnType<typeof openHostTerminal>>;
};

export interface DeviceTerminalWindowsOptions {
  host?: TerminalHost;
  spawn?: PtySpawnFn;
  program?: (alias: string) => SshProgram | null;
  platform?: NodeJS.Platform;
  enableSpareReplenish?: boolean;
}

const available = (): boolean => getAppCapabilities().canUseDeviceLink && !isAppSessionBoundaryPending();

export class DeviceTerminalWindows {
  private readonly host?: TerminalHost;
  private readonly opening = new Map<string, Promise<void>>();
  private readonly entries = new Set<Entry>();
  private readonly ptys: PtyManager<WebContents>;
  private readonly program: (alias: string) => SshProgram | null;
  private readonly platform: NodeJS.Platform;
  private readonly enableSpareReplenish: boolean;
  private locale: SupportedLocale | null = null;
  private generation = 0;
  private epoch = 0;
  private spareCheck = 0;

  constructor(
    private readonly isOpenSender: (sender: WebContents) => boolean,
    options: DeviceTerminalWindowsOptions = {},
  ) {
    this.host = options.host;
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

  async open(sender: WebContents, raw: unknown, event?: IpcMainInvokeEvent): Promise<void> {
    if (!this.isOpenSender(sender) || !available()) throwIpcError('PERMISSION_DENIED', 'Device terminal unavailable');
    const frame = sender.mainFrame;
    const epoch = this.epoch;
    const check = () => {
      if (epoch !== this.epoch || !available() || sender.isDestroyed() || sender.mainFrame !== frame || !this.isOpenSender(sender))
        throwIpcError('PERMISSION_DENIED', 'Device terminal unavailable');
    };
    if (this.host) {
      if (!event || event.sender !== sender) throwIpcError('PERMISSION_DENIED', 'Original window required');
      if (!raw || typeof raw !== 'object' || !('deviceId' in raw) || typeof raw.deviceId !== 'string' ||
          !('name' in raw) || typeof raw.name !== 'string' || !raw.deviceId.trim() ||
          raw.deviceId.length > 256 || raw.name.length > 256) throwIpcError('INVALID_PARAMS', 'Invalid device terminal target');
      const { deviceId, name } = raw;
      const pending = this.opening.get(deviceId);
      if (pending) {
        await pending;
        check();
      }
      const existing = [...this.entries].find(e => e.target?.deviceId === deviceId);
      if (existing?.remote && !existing.remote.signal.aborted) {
        existing.controller.open(sender);
        return;
      }
      const opening = openHostTerminal(this.host, event, { deviceId, name }).then(remote => {
        check();
        if (existing) {
          this.entries.delete(existing);
          this.endSession(existing);
          existing.controller.dispose();
        }
        const entry = this.create();
        this.bind(entry, { ...remote.target, alias: '' });
        entry.remote = remote;
        entry.controller.open(sender);
      });
      this.opening.set(deviceId, opening);
      try { await opening; } finally {
        if (this.opening.get(deviceId) === opening) this.opening.delete(deviceId);
      }
      return;
    }
    const target = await resolveTerminalTarget(raw, getSelfDeviceId(), readyDeviceSshAlias, check);
    check();
    let entry = [...this.entries].find((e) => e.target?.deviceId === target.deviceId);
    if (entry) {
      entry.target = target;
      this.publish(entry);
    } else {
      entry = [...this.entries].find((e) => !e.target) ?? this.create();
      this.bind(entry, target);
    }
    entry.controller.open(sender);
    if (this.enableSpareReplenish) void this.syncSpare();
  }

  setLocale(locale: SupportedLocale): void {
    this.locale = locale;
    for (const entry of this.entries) entry.controller.setLocale(locale);
  }

  reset(): void {
    this.epoch += 1;
    this.opening.clear();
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
      return this.open(event.sender, target, event);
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
    ipcMain.on(DEVICE_TERMINAL.WRITE, (event, generation, data) => {
      const entry = this.entryOrNull(event);
      if (this.host) return entry?.remote?.inputs?.write(event.sender, generation, data);
      writeDeviceTerminal(entry, generation, data, (id, input) => this.ptys.write(id, input));
    });
    ipcMain.on(DEVICE_TERMINAL.RESIZE, (event, generation, cols, rows) => {
      const entry = this.entryOrNull(event);
      if (this.host) return entry?.remote?.inputs?.resize(event.sender, generation, cols, rows);
      resizeDeviceTerminal(entry, generation, cols, rows, (id, width, height) => this.ptys.resize(id, width, height));
    });
  }

  private async start(entry: Entry, sender: WebContents, generation: unknown, cols: unknown, rows: unknown): Promise<void> {
    const frame = sender.mainFrame;
    const check = () => {
      if (!entry.target || generation !== entry.generation || !available() || sender.isDestroyed() ||
          sender.mainFrame !== frame || !this.entries.has(entry) || entry.window?.webContents !== sender)
        throwIpcError('PRECONDITION_FAILED', 'DEVICE_TERMINAL_STALE');
    };
    if (this.host) {
      check();
      const remote = entry.remote;
      if (!remote) throwIpcError('PRECONDITION_FAILED', 'Terminal retired');
      return remote.start(sender, entry.generation, cols, rows, check, output => {
        if ('chunk' in output) this.send(sender, DEVICE_TERMINAL.DATA, { generation, chunk: output.chunk });
        else this.send(sender, DEVICE_TERMINAL.EXIT, { generation, exit: output.exit });
      });
    }
    await startDeviceTerminal(cols, rows, check, () => readyDeviceSshAlias(entry.target!.deviceId), alias => {
      entry.target = { ...entry.target!, alias };
      return this.program(alias);
    }, () => this.endSession(entry), (program, width, height) => {
      const id = `device-terminal-${randomUUID()}`;
      try {
        this.ptys.create({ id, cwd: os.homedir(), cols: width, rows: height, owner: sender, program });
      } catch (error) {
        log.warn('ssh spawn failed', { error: error instanceof Error ? error.message : String(error) });
        throwIpcError('PRECONDITION_FAILED', 'SPAWN_FAILED');
      }
      entry.ptyId = id;
    });
  }

  private create(): Entry {
    const entry: Entry = { window: null, controller: null!, target: null, generation: ++this.generation, ptyId: null };
    entry.controller = new ResourceUsageWindowController({
      isOpenSender: this.isOpenSender,
      prewarmWork: false,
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
        win.webContents.on('before-input-event', (event, input) => {
          if (this.platform === 'darwin' && input.type === 'keyDown' && input.code === 'KeyW' && input.meta) {
            event.preventDefault();
            this.close(entry, win);
          }
        });
        const retire = () => this.endSession(entry);
        win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
          if (isMainFrame && !isInPlace && (!this.host || entry.remote?.bound)) retire();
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
    entry.remote?.close();
    entry.remote = undefined;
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
