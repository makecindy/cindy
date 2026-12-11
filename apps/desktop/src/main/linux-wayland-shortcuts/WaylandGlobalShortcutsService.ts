import { app } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';

import { createLogger } from '../logger.js';
import type {
  WaylandGlobalShortcutsConfigureResult,
  WaylandGlobalShortcutsStatus,
  WaylandPortalShortcutId,
} from '../../shared/waylandGlobalShortcuts.js';

const log = createLogger('linux-wayland-shortcuts');
const PYTHON_EXECUTABLE = '/usr/bin/python3';
const MAX_STDOUT_LINE_BYTES = 65_536;
const BIND_TIMEOUT_MS = 125_000;
const READY_TIMEOUT_MS = 10_000;
const STOP_GRACE_MS = 500;
const FORCE_KILL_AFTER_SIGTERM_MS = 2_000;
const MAX_RECONNECT_ATTEMPTS = 3;

const WAYLAND_HELPER_ENV_ALLOWLIST = [
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_RUNTIME_DIR',
  'XDG_CURRENT_DESKTOP',
  'XDG_SESSION_DESKTOP',
  'XDG_SESSION_TYPE',
  'WAYLAND_DISPLAY',
  'WAYLAND_SOCKET',
  'DISPLAY',
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'USER',
  'LOGNAME',
] as const;

export interface WaylandPortalShortcutSpec {
  id: WaylandPortalShortcutId;
  description: string;
  preferredTrigger?: string | null;
}

export interface WaylandShortcutEventHandlers {
  onActivated?: (timestamp: number) => void;
  onDeactivated?: (timestamp: number) => void;
  onInterrupted?: (reason: string) => void;
}

type StatusListener = (status: WaylandGlobalShortcutsStatus) => void;

interface PendingRequest {
  resolve: (value: Record<string, unknown> | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface WaylandGlobalShortcutsServiceDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  resolveHelperScriptPath?: () => string;
  spawnProcess?: (
    command: string,
    args: string[],
  ) => ChildProcessWithoutNullStreams;
}

export function isWaylandGlobalShortcutsEnvironment(
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform !== 'linux') return false;
  const sessionType = typeof env.XDG_SESSION_TYPE === 'string'
    ? env.XDG_SESSION_TYPE.trim().toLowerCase()
    : '';
  if (sessionType === 'wayland') return true;
  const waylandDisplay = typeof env.WAYLAND_DISPLAY === 'string' ? env.WAYLAND_DISPLAY.trim() : '';
  if (waylandDisplay) return true;
  const waylandSocket = typeof env.WAYLAND_SOCKET === 'string' ? env.WAYLAND_SOCKET.trim() : '';
  if (waylandSocket) return true;
  const xwaylandDisplay = typeof env.XWAYLAND_DISPLAY === 'string' ? env.XWAYLAND_DISPLAY.trim() : '';
  return Boolean(xwaylandDisplay);
}

export function buildWaylandHelperEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {};
  for (const key of WAYLAND_HELPER_ENV_ALLOWLIST) {
    const value = env[key];
    if (typeof value === 'string' && value.length > 0) {
      filtered[key] = value;
    }
  }
  return filtered;
}

function defaultHelperScriptPath(): string {
  if (app.isPackaged) {
    return path.join(
      process.resourcesPath,
      'tools',
      'linux-wayland-shortcuts',
      'global-shortcuts-portal.py',
    );
  }
  return path.join(
    app.getAppPath(),
    'native',
    'linux-wayland-shortcuts',
    'global-shortcuts-portal.py',
  );
}

function isPortalShortcutId(value: unknown): value is WaylandPortalShortcutId {
  return value === 'voice-input';
}

function parseTriggersFromShortcuts(
  rawShortcuts: unknown,
): Partial<Record<WaylandPortalShortcutId, string>> {
  const next: Partial<Record<WaylandPortalShortcutId, string>> = {};
  if (!Array.isArray(rawShortcuts)) return next;
  for (const item of rawShortcuts) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (!isPortalShortcutId(rec.id)) continue;
    if (typeof rec.triggerDescription === 'string' && rec.triggerDescription.trim().length > 0) {
      next[rec.id] = rec.triggerDescription.trim();
    }
  }
  return next;
}

function statusesEqual(
  a: WaylandGlobalShortcutsStatus,
  b: WaylandGlobalShortcutsStatus,
): boolean {
  if (a.isWayland !== b.isWayland || a.portalAvailable !== b.portalAvailable) return false;
  const aKeys = Object.keys(a.triggers) as WaylandPortalShortcutId[];
  const bKeys = Object.keys(b.triggers) as WaylandPortalShortcutId[];
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => a.triggers[key] === b.triggers[key]);
}

function scheduleChildReap(
  child: ChildProcessWithoutNullStreams,
  graceMs: number,
): void {
  if (child.exitCode !== null) return;
  let termTimer: ReturnType<typeof setTimeout> | null = null;
  let killTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimers = (): void => {
    if (termTimer) {
      clearTimeout(termTimer);
      termTimer = null;
    }
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
  };

  child.once('exit', clearTimers);

  const escalateToKill = (): void => {
    killTimer = setTimeout(() => {
      killTimer = null;
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
        }
      }
    }, FORCE_KILL_AFTER_SIGTERM_MS);
    killTimer.unref?.();
  };

  const sendTerm = (): void => {
    if (child.exitCode !== null) {
      clearTimers();
      return;
    }
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimers();
      return;
    }
    escalateToKill();
  };

  if (graceMs <= 0) {
    sendTerm();
    return;
  }

  termTimer = setTimeout(() => {
    termTimer = null;
    sendTerm();
  }, graceMs);
  termTimer.unref?.();
}

export class WaylandGlobalShortcutsService {
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly resolveHelperScriptPath: () => string;
  private readonly spawnProcess: (
    command: string,
    args: string[],
  ) => ChildProcessWithoutNullStreams;

  private child: ChildProcessWithoutNullStreams | null = null;
  private started = false;
  private stopped = false;
  private wasPortalAvailable = false;
  private reconnectAttempts = 0;
  private readyPromise: Promise<boolean> | null = null;
  private resolveReady: ((available: boolean) => void) | null = null;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private lineBuffer = '';
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly statusListeners = new Set<StatusListener>();
  private readonly shortcutHandlers = new Map<
    WaylandPortalShortcutId,
    Set<WaylandShortcutEventHandlers>
  >();
  private readonly activeShortcuts = new Set<WaylandPortalShortcutId>();
  private status: WaylandGlobalShortcutsStatus;

  constructor(deps: WaylandGlobalShortcutsServiceDeps = {}) {
    this.platform = deps.platform ?? process.platform;
    this.env = deps.env ?? process.env;
    this.resolveHelperScriptPath = deps.resolveHelperScriptPath ?? defaultHelperScriptPath;
    this.spawnProcess =
      deps.spawnProcess ??
      ((command, args) =>
        spawn(command, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: buildWaylandHelperEnv(this.env),
        }));
    this.status = {
      isWayland: isWaylandGlobalShortcutsEnvironment(this.platform, this.env),
      portalAvailable: false,
      triggers: {},
    };
  }

  getStatus(): WaylandGlobalShortcutsStatus {
    return {
      isWayland: this.status.isWayland,
      portalAvailable: this.status.portalAvailable,
      triggers: { ...this.status.triggers },
    };
  }

  subscribeStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  registerShortcutHandler(
    id: WaylandPortalShortcutId,
    handlers: WaylandShortcutEventHandlers,
  ): () => void {
    let set = this.shortcutHandlers.get(id);
    if (!set) {
      set = new Set();
      this.shortcutHandlers.set(id, set);
    }
    set.add(handlers);
    return () => {
      set?.delete(handlers);
    };
  }

  start(): Promise<boolean> {
    if (!this.status.isWayland) return Promise.resolve(false);
    if (this.readyPromise) return this.readyPromise;
    if (this.started) return Promise.resolve(this.status.portalAvailable);

    this.stopped = false;
    this.started = true;
    this.readyPromise = new Promise<boolean>((resolve) => {
      this.resolveReady = resolve;
    });

    let child: ChildProcessWithoutNullStreams;
    try {
      const scriptPath = this.resolveHelperScriptPath();
      child = this.spawnProcess(PYTHON_EXECUTABLE, ['-I', '-B', scriptPath]);
    } catch (error) {
      log.warn('failed to spawn Wayland GlobalShortcuts helper', { error });
      this.updateStatus({ isWayland: true, portalAvailable: false, triggers: {} });
      this.finishReady(false);
      return this.readyPromise;
    }

    this.child = child;
    this.lineBuffer = '';

    const handleFailure = (reason: string, error?: unknown, forceTerminate = false) => {
      if (this.child !== child) return;
      log.debug('Wayland GlobalShortcuts helper ended', { reason, error });
      this.interruptActiveShortcuts(reason);
      this.cleanupChild(child, forceTerminate ? 0 : null);
      this.updateStatus({ isWayland: true, portalAvailable: false, triggers: {} });
      this.finishReady(false);
      if (
        this.wasPortalAvailable &&
        !this.stopped &&
        this.reconnectAttempts < MAX_RECONNECT_ATTEMPTS
      ) {
        this.reconnectAttempts += 1;
        this.started = false;
        this.readyPromise = null;
      }
    };

    this.readyTimer = setTimeout(() => {
      this.readyTimer = null;
      handleFailure('ready-timeout', undefined, true);
    }, READY_TIMEOUT_MS);

    child.on('error', (error) => handleFailure('error', error));
    child.stdin.on('error', (error) => handleFailure('stdin-error', error));
    child.stdout.on('error', (error) => handleFailure('stdout-error', error));
    child.stderr.on('error', (error) => handleFailure('stderr-error', error));
    child.stderr.resume();
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.child !== child) return;
      this.handleStdoutChunk(chunk);
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      handleFailure(`exit:${code ?? 'null'}:${signal ?? 'null'}`);
    });

    return this.readyPromise;
  }

  async configureShortcuts(
    specs: readonly WaylandPortalShortcutSpec[],
  ): Promise<WaylandGlobalShortcutsConfigureResult> {
    if (!this.status.isWayland || specs.length === 0) {
      return { ok: false, status: this.getStatus() };
    }
    const available = await this.start();
    if (!available || !this.child) {
      return { ok: false, status: this.getStatus() };
    }
    const reply = await this.sendRequest(
      {
        op: 'bind',
        shortcuts: specs.map((spec) => ({
          id: spec.id,
          description: spec.description,
          ...(spec.preferredTrigger ? { preferredTrigger: spec.preferredTrigger } : {}),
        })),
      },
      BIND_TIMEOUT_MS,
    );
    if (!reply) {
      return { ok: false, status: this.getStatus() };
    }
    if (reply.ok === true) {
      this.updateStatus({
        isWayland: true,
        portalAvailable: true,
        triggers: parseTriggersFromShortcuts(reply.shortcuts),
      });
      return { ok: true, status: this.getStatus() };
    }
    return {
      ok: false,
      ...(reply.cancelled === true ? { cancelled: true } : {}),
      status: this.getStatus(),
    };
  }

  stop(): void {
    const child = this.child;
    this.stopped = true;
    this.started = false;
    this.wasPortalAvailable = false;
    this.reconnectAttempts = 0;
    this.readyPromise = null;
    this.interruptActiveShortcuts('stopped');
    this.finishReady(false);
    if (child) {
      let wroteClose = false;
      try {
        if (!child.stdin.destroyed && child.exitCode === null) {
          child.stdin.write(`${JSON.stringify({ id: this.nextRequestId++, op: 'close' })}\n`);
          child.stdin.end();
          wroteClose = true;
        }
      } catch {
      }
      this.cleanupChild(child, wroteClose ? STOP_GRACE_MS : 0);
    }
  }

  private finishReady(available: boolean): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
    const resolve = this.resolveReady;
    this.resolveReady = null;
    resolve?.(available);
  }

  private interruptActiveShortcuts(reason: string): void {
    if (this.activeShortcuts.size === 0) return;
    const activeIds = Array.from(this.activeShortcuts);
    this.activeShortcuts.clear();
    for (const id of activeIds) {
      const handlers = this.shortcutHandlers.get(id);
      if (!handlers) continue;
      for (const handler of handlers) {
        try {
          handler.onInterrupted?.(reason);
        } catch (error) {
          log.warn('WaylandGlobalShortcuts interrupt handler threw', { id, reason, error });
        }
      }
    }
  }

  private cleanupChild(
    child: ChildProcessWithoutNullStreams,
    reapGraceMs: number | null = null,
  ): void {
    if (this.child === child) {
      this.child = null;
      this.lineBuffer = '';
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    this.pending.clear();
    if (reapGraceMs !== null && child.exitCode === null) {
      scheduleChildReap(child, reapGraceMs);
    }
  }

  private updateStatus(next: WaylandGlobalShortcutsStatus): void {
    if (statusesEqual(this.status, next)) return;
    this.status = next;
    const snapshot = this.getStatus();
    for (const listener of this.statusListeners) {
      try {
        listener(snapshot);
      } catch (error) {
        log.warn('WaylandGlobalShortcuts status listener threw', { error });
      }
    }
  }

  private sendRequest(
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown> | null> {
    const child = this.child;
    if (!child || child.exitCode !== null || child.stdin.destroyed) {
      return Promise.resolve(null);
    }
    const id = this.nextRequestId++;
    return new Promise<Record<string, unknown> | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(null);
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      try {
        child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(null);
      }
    });
  }

  private handleStdoutChunk(chunk: Buffer): void {
    this.lineBuffer += chunk.toString('utf8');
    if (this.lineBuffer.length > MAX_STDOUT_LINE_BYTES * 2) {
      this.lineBuffer = '';
      return;
    }
    let newlineIndex = this.lineBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = this.lineBuffer.slice(0, newlineIndex).trim();
      this.lineBuffer = this.lineBuffer.slice(newlineIndex + 1);
      if (line.length > 0 && line.length <= MAX_STDOUT_LINE_BYTES) {
        this.handleMessageLine(line);
      }
      newlineIndex = this.lineBuffer.indexOf('\n');
    }
  }

  private handleMessageLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      message = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof message.id === 'number' && this.pending.has(message.id)) {
      const entry = this.pending.get(message.id)!;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      entry.resolve(message);
      return;
    }

    const type = message.type;
    if (type === 'ready') {
      const available = message.available === true;
      if (available) {
        this.wasPortalAvailable = true;
        this.reconnectAttempts = 0;
      }
      this.updateStatus({
        isWayland: true,
        portalAvailable: available,
        triggers: available ? parseTriggersFromShortcuts(message.shortcuts) : {},
      });
      this.finishReady(available);
      return;
    }

    if (type === 'status') {
      const available = message.available === true;
      if (!available) {
        const reason = typeof message.reason === 'string' ? message.reason : 'portal-unavailable';
        this.interruptActiveShortcuts(reason);
      }
      this.updateStatus({
        isWayland: true,
        portalAvailable: available,
        triggers: available ? parseTriggersFromShortcuts(message.shortcuts) : {},
      });
      this.finishReady(available);
      return;
    }

    if (type === 'shortcuts-changed') {
      this.updateStatus({
        isWayland: true,
        portalAvailable: true,
        triggers: parseTriggersFromShortcuts(message.shortcuts),
      });
      return;
    }

    if (type === 'activated' || type === 'deactivated') {
      if (!isPortalShortcutId(message.id)) return;
      if (type === 'activated') this.activeShortcuts.add(message.id);
      else this.activeShortcuts.delete(message.id);
      const timestamp = typeof message.timestamp === 'number' ? message.timestamp : 0;
      const handlers = this.shortcutHandlers.get(message.id);
      if (!handlers) return;
      for (const handler of handlers) {
        try {
          if (type === 'activated') handler.onActivated?.(timestamp);
          else handler.onDeactivated?.(timestamp);
        } catch (error) {
          log.warn('WaylandGlobalShortcuts handler threw', { id: message.id, type, error });
        }
      }
    }
  }
}

export const waylandGlobalShortcutsService = new WaylandGlobalShortcutsService();
