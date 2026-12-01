import { app } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';

import { createLogger } from '../logger.js';
import { isWaylandDesktop } from '../remote-desktop/waylandCapture.js';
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

export interface WaylandPortalShortcutSpec {
  id: WaylandPortalShortcutId;
  description: string;
  preferredTrigger?: string | null;
}

export interface WaylandShortcutEventHandlers {
  onActivated?: (timestamp: number) => void;
  onDeactivated?: (timestamp: number) => void;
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
  return platform === 'linux' && isWaylandDesktop(platform, env);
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

/**
 * Linux Wayland org.freedesktop.portal.GlobalShortcuts coordinator.
 *
 * Serves global voice input hold-to-talk via Activated/Deactivated signals
 * (region screenshot stays disabled on Wayland until a non-prompting Wayland
 * capture backend exists). When the desktop does not expose GlobalShortcuts
 * (e.g. Ubuntu 24.04 GNOME 46), the helper reports available=false once and
 * exits cleanly without retry storms.
 */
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
          env: this.env,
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

  /**
   * Starts the portal helper once on Wayland (no-op on X11/macOS/Windows).
   * Returns whether GlobalShortcuts is available once initial probing settles.
   */
  start(): Promise<boolean> {
    if (!this.status.isWayland) return Promise.resolve(false);
    if (this.readyPromise) return this.readyPromise;
    if (this.started) return Promise.resolve(this.status.portalAvailable);

    this.started = true;
    this.readyPromise = new Promise<boolean>((resolve) => {
      this.resolveReady = resolve;
    });
    this.readyTimer = setTimeout(() => {
      this.finishReady(false);
    }, READY_TIMEOUT_MS);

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

    const handleFailure = (reason: string, error?: unknown) => {
      if (this.child !== child) return;
      log.debug('Wayland GlobalShortcuts helper ended', { reason, error });
      this.cleanupChild(child);
      this.updateStatus({ isWayland: true, portalAvailable: false, triggers: {} });
      this.finishReady(false);
    };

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
    this.started = false;
    this.readyPromise = null;
    this.finishReady(false);
    if (child) {
      try {
        if (!child.stdin.destroyed && child.exitCode === null) {
          child.stdin.write(`${JSON.stringify({ id: this.nextRequestId++, op: 'close' })}\n`);
          child.stdin.end();
        }
      } catch {
        // Ignore pipe errors during shutdown.
      }
      this.cleanupChild(child, true);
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

  private cleanupChild(child: ChildProcessWithoutNullStreams, kill = false): void {
    if (this.child === child) {
      this.child = null;
      this.lineBuffer = '';
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    this.pending.clear();
    if (kill && child.exitCode === null) {
      try {
        child.kill();
      } catch {
        // Already exited.
      }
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
