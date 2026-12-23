import { ipcMain, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import {
  DEVICE_TERMINAL,
  DEVICE_TERMINAL_OUTPUT_BUFFER_BYTES,
  DEVICE_TERMINAL_RECOVERY_GRACE_MS,
  type DeviceTerminalSnapshot,
  type DeviceTerminalTarget,
} from '../../shared/deviceTerminal.js';
import type { SupportedLocale } from '../../shared/locale.js';
import { getAppCapabilities } from '../appCapabilities.js';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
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
import { PtyManager, type PtyOwner } from '../terminal/ptyManager.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { openHostTerminal, openHostTerminalFor, type TerminalHost } from './deviceTerminalBridgeCore.js';
import { markDeviceTerminalWindow } from './registry.js';
import {
  isTerminalDimension,
  resizeDeviceTerminal,
  resolveTerminalTarget,
  startDeviceTerminal,
  writeDeviceTerminal,
} from './deviceTerminalCommandsCore.js';
import { DeviceTerminalOutputBuffer } from './deviceTerminalOutputBuffer.js';
import { resolveSshProgram, tmuxSessionName, type SshProgram } from './sshCommand.js';

const log = createLogger('device-terminal');

type BoundTarget = DeviceTerminalTarget & { alias: string };
type TerminalFrame = WebContents['mainFrame'];

type LocalSession = {
  kind: 'local';
  ptyId: string;
  owner: PtyOwner;
  deviceId: string;
  alias: string;
  epoch: number;
  generation: number;
  buffer: DeviceTerminalOutputBuffer;
  detached: boolean;
  exited: boolean;
  frame: TerminalFrame | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
  cols: number;
  rows: number;
  ending: boolean;
};

type HostSession = {
  kind: 'host';
  remote: Awaited<ReturnType<typeof openHostTerminal>>;
  deviceId: string;
  alias: string;
  epoch: number;
  generation: number;
  detached: boolean;
  frame: TerminalFrame | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
  ending: boolean;
};

type Session = LocalSession | HostSession;

type Entry = {
  window: BrowserWindow | null;
  controller: ResourceUsageWindowController;
  target: BoundTarget | null;
  generation: number;
  session: Session | null;
  opener: WebContents | null;
};

export interface DeviceTerminalWindowsOptions {
  host?: TerminalHost;
  spawn?: PtySpawnFn;
  program?: (alias: string, tmuxSession?: string | null) => SshProgram | null;
  platform?: NodeJS.Platform;
  enableSpareReplenish?: boolean;
  recoveryGraceMs?: number;
  outputBufferBytes?: number;
}

const available = (): boolean => getAppCapabilities().canUseDeviceLink && !isAppSessionBoundaryPending();

function tmuxScope(): string {
  const owner = getActiveAppSession().dataOwnerId ?? 'signed-out';
  return createHash('sha256').update(owner).digest('hex').slice(0, 16);
}

const createPtyOwner = (): PtyOwner => ({ isDestroyed: () => false, once: () => undefined });

export class DeviceTerminalWindows {
  private readonly host?: TerminalHost;
  private readonly opening = new Map<string, Promise<void>>();
  private readonly entries = new Set<Entry>();
  private readonly ptys: PtyManager<PtyOwner>;
  private readonly program: (alias: string, tmuxSession?: string | null) => SshProgram | null;
  private readonly platform: NodeJS.Platform;
  private readonly enableSpareReplenish: boolean;
  private readonly recoveryGraceMs: number;
  private readonly outputBufferBytes: number;
  private locale: SupportedLocale | null = null;
  private generation = 0;
  private epoch = 0;
  private spareCheck = 0;

  constructor(
    private readonly isOpenSender: (sender: WebContents) => boolean,
    options: DeviceTerminalWindowsOptions = {},
  ) {
    this.host = options.host;
    this.program = options.program ?? ((alias, tmuxSession) => resolveSshProgram(alias, { tmuxSession }));
    this.platform = options.platform ?? process.platform;
    this.enableSpareReplenish = options.enableSpareReplenish ?? true;
    this.recoveryGraceMs = options.recoveryGraceMs ?? DEVICE_TERMINAL_RECOVERY_GRACE_MS;
    this.outputBufferBytes = options.outputBufferBytes ?? DEVICE_TERMINAL_OUTPUT_BUFFER_BYTES;
    this.ptys = new PtyManager<PtyOwner>({
      spawn: options.spawn,
      sink: {
        emitData: (_owner, { id, chunk }) => {
          const entry = this.byPty(id);
          const session = entry?.session;
          if (!entry || !session || session.kind !== 'local' || session.ending) return;
          session.buffer.append(chunk);
          if (session.detached) return;
          const win = entry.window;
          if (!win || win.isDestroyed()) return;
          this.send(win.webContents, DEVICE_TERMINAL.DATA, { generation: session.generation, chunk });
        },
        emitExit: (_owner, { id, exit }) => {
          const entry = this.byPty(id);
          const session = entry?.session;
          if (!entry || !session || session.kind !== 'local' || session.ending) return;
          if (session.detached) {
            this.endSession(entry);
            return;
          }
          session.exited = true;
          const win = entry.window;
          if (!win || win.isDestroyed()) return;
          this.send(win.webContents, DEVICE_TERMINAL.EXIT, { generation: session.generation, exit });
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
      const existingRemote = existing?.session?.kind === 'host' ? existing.session.remote : null;
      if (existing && existingRemote && !existing.session?.ending && !existingRemote.signal.aborted) {
        existing.controller.open(sender);
        return;
      }
      const opening = openHostTerminal(this.host, event, { deviceId, name }, { recoveryGraceMs: this.recoveryGraceMs }).then(remote => {
        check();
        if (existing) {
          this.entries.delete(existing);
          this.endSession(existing);
          existing.controller.dispose();
        }
        const entry = this.create();
        this.bind(entry, { ...remote.target, alias: '' });
        entry.opener = sender;
        entry.session = {
          kind: 'host', remote, deviceId: remote.target.deviceId, alias: '', epoch: this.epoch,
          generation: entry.generation, detached: false, frame: null, graceTimer: null, ending: false,
        };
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
      if (entry.session && (entry.session.deviceId !== target.deviceId || entry.session.alias !== target.alias)) {
        this.endSession(entry);
      }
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
    onSshDeviceHostsChanged(() => {
      void this.syncSpare();
      void this.refreshAliases();
    });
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
    ipcMain.handle(DEVICE_TERMINAL.START, (event, generation, cols, rows, tmuxRetain) =>
      this.start(this.entry(event), event.sender, generation, cols, rows, tmuxRetain === true),
    );
    ipcMain.on(DEVICE_TERMINAL.WRITE, (event, generation, data) => {
      const entry = this.entryOrNull(event);
      const session = entry?.session;
      if (!entry || !session || session.ending || !session.frame || session.frame !== event.senderFrame) return;
      if (session.kind === 'host') return session.remote.inputs?.write(event.sender, generation, data);
      writeDeviceTerminal(session, generation, data, (id, input) => this.ptys.write(id, input));
    });
    ipcMain.on(DEVICE_TERMINAL.RESIZE, (event, generation, cols, rows) => {
      const entry = this.entryOrNull(event);
      const session = entry?.session;
      if (!entry || !session || session.ending || !session.frame || session.frame !== event.senderFrame) return;
      if (session.kind === 'host') return session.remote.inputs?.resize(event.sender, generation, cols, rows);
      resizeDeviceTerminal(session, generation, cols, rows, (id, width, height) => this.ptys.resize(id, width, height));
    });
  }

  private async start(
    entry: Entry, sender: WebContents, generation: unknown, cols: unknown, rows: unknown, tmuxRetain = false,
  ): Promise<void> {
    const frame = sender.mainFrame;
    const check = () => {
      if (!entry.target || generation !== entry.generation || !available() || sender.isDestroyed() ||
          sender.mainFrame !== frame || !this.entries.has(entry) || entry.window?.webContents !== sender)
        throwIpcError('PRECONDITION_FAILED', 'DEVICE_TERMINAL_STALE');
    };
    if (this.host) {
      await this.startHost(entry, sender, generation, cols, rows, tmuxRetain, check);
      return;
    }
    if (await this.reusableLocal(entry, sender, generation, cols, rows, check)) return;
    await startDeviceTerminal(cols, rows, check, () => readyDeviceSshAlias(entry.target!.deviceId), alias => {
      entry.target = { ...entry.target!, alias };
      return this.program(alias, tmuxRetain ? tmuxSessionName(entry.target.deviceId, getActiveAppSession().dataOwnerId) : null);
    }, () => this.endSession(entry), (program, width, height) => {
      const id = `device-terminal-${randomUUID()}`;
      const owner = createPtyOwner();
      try {
        this.ptys.create({ id, cwd: os.homedir(), cols: width, rows: height, owner, program });
      } catch (error) {
        log.warn('ssh spawn failed', { error: error instanceof Error ? error.message : String(error) });
        throwIpcError('PRECONDITION_FAILED', 'SPAWN_FAILED');
      }
      entry.session = {
        kind: 'local', ptyId: id, owner, deviceId: entry.target!.deviceId, alias: entry.target!.alias,
        epoch: this.epoch, generation: entry.generation,
        buffer: new DeviceTerminalOutputBuffer(this.outputBufferBytes),
        detached: false, exited: false, frame: sender.mainFrame, graceTimer: null, cols: width, rows: height, ending: false,
      };
    });
  }

  private async reusableLocal(
    entry: Entry, sender: WebContents, generation: unknown, cols: unknown, rows: unknown, check: () => void,
  ): Promise<boolean> {
    const session = entry.session;
    if (!session || session.kind !== 'local' || session.ending || !session.detached || session.exited) return false;
    if (!entry.target || session.epoch !== this.epoch || session.generation !== entry.generation ||
        generation !== entry.generation || session.deviceId !== entry.target.deviceId ||
        session.alias !== entry.target.alias) return false;
    if (!isTerminalDimension(cols) || !isTerminalDimension(rows)) throwIpcError('INVALID_PARAMS', 'Invalid terminal size');
    check();
    const alias = await readyDeviceSshAlias(session.deviceId);
    check();
    if (entry.session !== session || !session.detached || session.ending) return false;
    if (alias !== session.alias) {
      this.endSession(entry);
      throwIpcError('PRECONDITION_FAILED', 'SSH_NOT_READY');
    }
    if (session.graceTimer) clearTimeout(session.graceTimer);
    session.graceTimer = null;
    session.detached = false;
    session.frame = sender.mainFrame;
    if (session.cols !== cols || session.rows !== rows) {
      this.ptys.resize(session.ptyId, cols, rows);
      session.cols = cols;
      session.rows = rows;
    }
    const replay = session.buffer.snapshot();
    if (replay) this.send(sender, DEVICE_TERMINAL.DATA, { generation: entry.generation, chunk: replay });
    return true;
  }

  private async refreshAliases(): Promise<void> {
    const epoch = this.epoch;
    for (const entry of [...this.entries]) {
      const session = entry.session;
      const target = entry.target;
      if (!session || session.kind !== 'local' || session.ending || !target) continue;
      const deviceId = session.deviceId;
      const alias = await readyDeviceSshAlias(deviceId);
      if (epoch !== this.epoch) return;
      if (entry.session !== session || session.ending || entry.target !== target || target.deviceId !== deviceId) continue;
      if (alias === session.alias) continue;
      this.endSession(entry);
      entry.target = { ...target, alias: alias ?? target.alias };
      const win = entry.window;
      if (win) {
        this.send(win.webContents, DEVICE_TERMINAL.EXIT, {
          generation: entry.generation,
          exit: { code: null, signal: 'alias-changed' },
        });
      }
      this.publish(entry);
    }
  }

  private async startHost(
    entry: Entry, sender: WebContents, generation: unknown, cols: unknown, rows: unknown,
    tmuxRetain: boolean, check: () => void,
  ): Promise<void> {
    check();
    const target = entry.target!;
    let session: HostSession | undefined;
    const existing = entry.session;
    if (existing) {
      if (existing.kind !== 'host' || existing.remote.signal.aborted) {
        throwIpcError('PRECONDITION_FAILED', 'Terminal retired');
      }
      if (existing.ending || existing.epoch !== this.epoch || existing.generation !== entry.generation ||
          existing.deviceId !== target.deviceId || existing.alias !== target.alias) {
        this.endSession(entry);
      } else {
        if (existing.graceTimer) clearTimeout(existing.graceTimer);
        existing.graceTimer = null;
        existing.detached = false;
        existing.frame = sender.mainFrame;
        session = existing;
      }
    }
    if (!session) {
      if (!entry.opener || entry.opener.isDestroyed()) throwIpcError('PRECONDITION_FAILED', 'Terminal retired');
      const remote = await openHostTerminalFor(
        this.host!, entry.opener, { deviceId: target.deviceId, name: target.name },
        { recoveryGraceMs: this.recoveryGraceMs },
      );
      check();
      const next: HostSession = {
        kind: 'host', remote, deviceId: target.deviceId, alias: target.alias, epoch: this.epoch,
        generation: entry.generation, detached: false, frame: sender.mainFrame, graceTimer: null, ending: false,
      };
      entry.session = next;
      session = next;
    }
    const remote = session.remote;
    await remote.start(sender, entry.generation, cols, rows, check, output => {
      const current = entry.session;
      if (!current || current !== session || current.detached || current.ending) return;
      if ('chunk' in output) this.send(sender, DEVICE_TERMINAL.DATA, { generation: entry.generation, chunk: output.chunk });
      else this.send(sender, DEVICE_TERMINAL.EXIT, { generation: entry.generation, exit: output.exit });
    }, tmuxRetain);
  }

  private create(): Entry {
    const entry: Entry = {
      window: null, controller: null!, target: null, generation: ++this.generation, session: null, opener: null,
    };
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
        win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
          if (isMainFrame && !isInPlace) this.detach(entry);
        });
        win.webContents.on('render-process-gone', () => this.endSession(entry));
        win.on('closed', () => {
          this.endSession(entry);
          if (entry.window === win) entry.window = null;
        });
        return win;
      },
    });
    this.entries.add(entry);
    if (this.locale) entry.controller.setLocale(this.locale);
    return entry;
  }

  private detach(entry: Entry): void {
    const session = entry.session;
    if (!session || session.detached || session.ending) return;
    session.detached = true;
    session.frame = null;
    if (session.graceTimer) clearTimeout(session.graceTimer);
    const timer = setTimeout(() => {
      if (entry.session === session) this.endSession(entry);
    }, this.recoveryGraceMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') (timer as { unref: () => void }).unref();
    session.graceTimer = timer;
  }

  private bind(entry: Entry, target: BoundTarget): void {
    this.endSession(entry);
    entry.target = target;
    entry.opener = null;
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
    entry.opener = null;
    entry.generation = ++this.generation;
    this.publish(entry);
  }

  private endSession(entry: Entry): void {
    const session = entry.session;
    entry.session = null;
    if (!session) return;
    if (session.graceTimer) clearTimeout(session.graceTimer);
    session.graceTimer = null;
    session.ending = true;
    if (session.kind === 'local') {
      session.buffer.clear();
      this.ptys.dispose(session.ptyId);
    } else {
      session.remote.close();
    }
  }

  private publish(entry: Entry): void {
    const win = entry.window;
    if (!win || win.isDestroyed()) return;
    win.setTitle(this.title(entry));
    this.send(win.webContents, DEVICE_TERMINAL.ACTIVE, this.snapshot(entry));
  }

  private snapshot(entry: Entry): DeviceTerminalSnapshot {
    return { generation: entry.generation, target: entry.target ? { ...entry.target } : null, tmuxScope: tmuxScope() };
  }

  private title(entry: Entry): string {
    return [entry.target?.name, t('deviceTerminal.title')].filter(Boolean).join(' · ');
  }

  private byPty(id: string): Entry | null {
    return [...this.entries].find((e) => e.session?.kind === 'local' && e.session.ptyId === id) ?? null;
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
