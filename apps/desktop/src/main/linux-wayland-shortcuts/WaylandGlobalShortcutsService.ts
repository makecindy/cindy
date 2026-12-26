import { app } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  brandExecutableName,
  type CindyRegion,
} from '@cindy/maker-shared/brand-identity';

import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import {
  DEFAULT_WAYLAND_VOICE_PREFERRED_TRIGGER,
  type WaylandGlobalShortcutsConfigureResult,
  type WaylandGlobalShortcutsStatus,
  type WaylandPortalShortcutId,
  type WaylandPortalUnavailableReason,
} from '../../shared/waylandGlobalShortcuts.js';
import { recognizeLinuxDebDesktopName } from '../linuxDesktopName.js';
import {
  linuxUserDesktopName,
  recognizeLinuxUserInstallation,
  type LinuxUserInstallation,
} from '../linuxInstallation.js';
import { createLogger } from '../logger.js';

const log = createLogger('linux-wayland-shortcuts');
const PYTHON_EXECUTABLE = '/usr/bin/python3';
const DEFAULT_STARTUP_DESCRIPTION = 'Voice Input';
const WAYLAND_SHORTCUTS_STATE_FILE_NAME = 'wayland-global-shortcuts.v1.json';
const MAX_STDOUT_LINE_BYTES = 65_536;
const BIND_TIMEOUT_MS = 135_000;
const READY_TIMEOUT_MS = 15_000;
const STOP_GRACE_MS = 500;
const FORCE_KILL_AFTER_SIGTERM_MS = 2_000;
const RECONNECT_DELAY_MS = 1_500;
const MAX_RECONNECT_DELAY_MS = 60_000;
const FIXED_DELAY_RECONNECT_ATTEMPTS = 3;
const PORTAL_APP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const WAYLAND_HELPER_ENV_ALLOWLIST = [
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_RUNTIME_DIR',
  'XDG_CURRENT_DESKTOP',
  'XDG_SESSION_DESKTOP',
  'XDG_SESSION_TYPE',
  'WAYLAND_DISPLAY',
  'WAYLAND_SOCKET',
  'HYPRLAND_INSTANCE_SIGNATURE',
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

export interface ResolveLinuxPortalAppIdOptions {
  isPackaged?: boolean;
  exePath?: string;
  home?: string;
  uid?: number;
  region?: CindyRegion;
  resolveRealpath?: (target: string) => string;
  recognizeUserInstallation?: (exePath: string, home: string, uid: number) => LinuxUserInstallation | null;
}

export interface WaylandGlobalShortcutsServiceDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  resolveHelperScriptPath?: () => string;
  resolveAppId?: () => string;
  resolveStateFilePath?: () => string | null;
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

export function isHyprlandWaylandSession(
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isWaylandGlobalShortcutsEnvironment(platform, env)) return false;
  const currentDesktop = typeof env.XDG_CURRENT_DESKTOP === 'string'
    ? env.XDG_CURRENT_DESKTOP.trim()
    : '';
  if (currentDesktop.length > 0) {
    return currentDesktop
      .split(':')
      .some((token) => token.trim().toLowerCase() === 'hyprland');
  }
  const sessionDesktop = typeof env.XDG_SESSION_DESKTOP === 'string'
    ? env.XDG_SESSION_DESKTOP.trim()
    : '';
  if (sessionDesktop.length > 0) {
    return sessionDesktop
      .split(':')
      .some((token) => token.trim().toLowerCase() === 'hyprland');
  }
  return (
    typeof env.HYPRLAND_INSTANCE_SIGNATURE === 'string' &&
    env.HYPRLAND_INSTANCE_SIGNATURE.trim().length > 0
  );
}

function isValidPortalAppId(value: string): boolean {
  return (
    PORTAL_APP_ID_RE.test(value) &&
    !value.includes('..') &&
    !value.endsWith('.desktop')
  );
}

export function resolveLinuxPortalAppId(
  options: ResolveLinuxPortalAppIdOptions = {},
): string {
  const isPackaged = options.isPackaged ?? app.isPackaged;
  if (isPackaged) {
    let exePath = options.exePath;
    if (!exePath) {
      try {
        exePath = app.getPath('exe');
      } catch {
        exePath = '';
      }
    }
    if (exePath) {
      const home = options.home ?? os.homedir();
      const uid = options.uid ?? (process.getuid?.() ?? -1);
      const recognizeUserInstallation = options.recognizeUserInstallation ?? recognizeLinuxUserInstallation;
      const userInstall = recognizeUserInstallation(exePath, home, uid);
      if (userInstall) {
        const userAppId = linuxUserDesktopName(userInstall.prefix).replace(/\.desktop$/, '');
        if (isValidPortalAppId(userAppId)) return userAppId;
      }
      const debDesktopName = recognizeLinuxDebDesktopName(exePath, options.resolveRealpath);
      if (debDesktopName) {
        const debAppId = debDesktopName.replace(/\.desktop$/, '');
        if (isValidPortalAppId(debAppId)) return debAppId;
      }
    }
  }
  const region = options.region ?? CURRENT_CINDY_REGION;
  return brandExecutableName(region).toLowerCase();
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

function defaultStateFilePath(): string | null {
  try {
    const userData = app.getPath('userData');
    return userData ? path.join(userData, WAYLAND_SHORTCUTS_STATE_FILE_NAME) : null;
  } catch {
    return null;
  }
}

function isPortalShortcutId(value: unknown): value is WaylandPortalShortcutId {
  return value === 'voice-input';
}

function parseShortcutState(
  rawShortcuts: unknown,
): {
  triggers: Partial<Record<WaylandPortalShortcutId, string>>;
  boundShortcuts: Partial<Record<WaylandPortalShortcutId, boolean>>;
} {
  const triggers: Partial<Record<WaylandPortalShortcutId, string>> = {};
  const boundShortcuts: Partial<Record<WaylandPortalShortcutId, boolean>> = {};
  if (!Array.isArray(rawShortcuts)) return { triggers, boundShortcuts };
  for (const item of rawShortcuts) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (!isPortalShortcutId(rec.id)) continue;
    boundShortcuts[rec.id] = true;
    if (typeof rec.triggerDescription === 'string' && rec.triggerDescription.trim().length > 0) {
      triggers[rec.id] = rec.triggerDescription.trim();
    }
  }
  return { triggers, boundShortcuts };
}

export function toUnavailableReason(raw: unknown): WaylandPortalUnavailableReason {
  if (raw === 'app-id-required') return 'app-id-required';
  if (raw === 'gi-unavailable') return 'helper-dependency-missing';
  return 'portal-unavailable';
}

function recordEqual<T>(
  a: Partial<Record<WaylandPortalShortcutId, T>> | undefined,
  b: Partial<Record<WaylandPortalShortcutId, T>> | undefined,
): boolean {
  const aRec = a ?? {};
  const bRec = b ?? {};
  const aKeys = Object.keys(aRec) as WaylandPortalShortcutId[];
  const bKeys = Object.keys(bRec) as WaylandPortalShortcutId[];
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => aRec[key] === bRec[key]);
}

function statusesEqual(
  a: WaylandGlobalShortcutsStatus,
  b: WaylandGlobalShortcutsStatus,
): boolean {
  if (
    a.isWayland !== b.isWayland ||
    a.portalAvailable !== b.portalAvailable ||
    a.unavailableReason !== b.unavailableReason ||
    a.isHyprland !== b.isHyprland ||
    a.appId !== b.appId
  ) {
    return false;
  }
  return recordEqual(a.triggers, b.triggers) && recordEqual(a.boundShortcuts, b.boundShortcuts);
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
  private readonly isHyprland: boolean;
  private readonly resolveHelperScriptPath: () => string;
  private readonly resolveAppId: () => string;
  private readonly resolveStateFilePath: () => string | null;
  private readonly spawnProcess: (
    command: string,
    args: string[],
  ) => ChildProcessWithoutNullStreams;

  private appId: string | null = null;
  private persistedVoiceBound: boolean | null = null;
  private startupShortcutSpec: WaylandPortalShortcutSpec | null = null;
  private child: ChildProcessWithoutNullStreams | null = null;
  private started = false;
  private stopped = false;
  private wasPortalAvailable = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastUnavailableReason: WaylandPortalUnavailableReason | null = null;
  private readyPromise: Promise<boolean> | null = null;
  private resolveReady: ((available: boolean) => void) | null = null;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private lineBuffer = '';
  private nextRequestId = 1;
  private activeConfigureRequestId: number | null = null;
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
    const isWayland = isWaylandGlobalShortcutsEnvironment(this.platform, this.env);
    this.isHyprland = isWayland && isHyprlandWaylandSession(this.platform, this.env);
    this.resolveHelperScriptPath = deps.resolveHelperScriptPath ?? defaultHelperScriptPath;
    this.resolveAppId = deps.resolveAppId ?? (() => resolveLinuxPortalAppId());
    this.resolveStateFilePath = deps.resolveStateFilePath ?? defaultStateFilePath;
    this.spawnProcess =
      deps.spawnProcess ??
      ((command, args) =>
        spawn(command, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: buildWaylandHelperEnv(this.env),
        }));
    this.status = isWayland
      ? {
          isWayland: true,
          portalAvailable: false,
          triggers: {},
          boundShortcuts: {},
          isHyprland: this.isHyprland,
        }
      : {
          isWayland: false,
          portalAvailable: false,
          triggers: {},
          boundShortcuts: {},
        };
  }

  private getEffectiveAppId(): string {
    if (this.appId === null) {
      const candidate = this.resolveAppId();
      this.appId = isValidPortalAppId(candidate)
        ? candidate
        : brandExecutableName(CURRENT_CINDY_REGION).toLowerCase();
    }
    return this.appId;
  }

  private buildStatus(
    portalAvailable: boolean,
    shortcuts: {
      triggers: Partial<Record<WaylandPortalShortcutId, string>>;
      boundShortcuts: Partial<Record<WaylandPortalShortcutId, boolean>>;
    },
    unavailableReason?: WaylandPortalUnavailableReason,
  ): WaylandGlobalShortcutsStatus {
    const appId = this.getEffectiveAppId();
    return {
      isWayland: true,
      portalAvailable,
      triggers: shortcuts.triggers,
      boundShortcuts: shortcuts.boundShortcuts,
      ...(portalAvailable || !unavailableReason ? {} : { unavailableReason }),
      isHyprland: this.isHyprland,
      appId,
    };
  }

  getStatus(): WaylandGlobalShortcutsStatus {
    return {
      isWayland: this.status.isWayland,
      portalAvailable: this.status.portalAvailable,
      triggers: { ...this.status.triggers },
      boundShortcuts: { ...(this.status.boundShortcuts ?? {}) },
      ...(this.status.unavailableReason ? { unavailableReason: this.status.unavailableReason } : {}),
      ...(this.status.isHyprland !== undefined ? { isHyprland: this.status.isHyprland } : {}),
      ...(this.status.appId !== undefined ? { appId: this.status.appId } : {}),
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

  private isVoiceShortcutPersistedBound(): boolean {
    if (this.persistedVoiceBound !== null) return this.persistedVoiceBound;
    const filePath = this.resolveStateFilePath();
    if (!filePath) {
      this.persistedVoiceBound = false;
      return false;
    }
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        Array.isArray((parsed as { boundShortcutIds?: unknown }).boundShortcutIds)
      ) {
        this.persistedVoiceBound = (parsed as { boundShortcutIds: unknown[] }).boundShortcutIds.includes(
          'voice-input',
        );
        return this.persistedVoiceBound;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        log.warn('failed to read Wayland global shortcuts state', { error });
      }
    }
    this.persistedVoiceBound = false;
    return false;
  }

  private setVoiceShortcutPersistedBound(bound: boolean): void {
    const current = this.isVoiceShortcutPersistedBound();
    if (current === bound) return;
    this.persistedVoiceBound = bound;
    const filePath = this.resolveStateFilePath();
    if (!filePath) return;
    try {
      if (!bound && !fs.existsSync(filePath)) return;
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.tmp`;
      fs.writeFileSync(
        tmpPath,
        JSON.stringify({ version: 1, boundShortcutIds: bound ? ['voice-input'] : [] }),
        'utf8',
      );
      fs.renameSync(tmpPath, filePath);
    } catch (error) {
      log.warn('failed to persist Wayland global shortcuts state', { bound, error });
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  start(startupSpec?: WaylandPortalShortcutSpec): Promise<boolean> {
    if (!this.status.isWayland) return Promise.resolve(false);
    if (startupSpec) {
      this.startupShortcutSpec = startupSpec;
    }
    this.clearReconnectTimer();
    if (this.readyPromise) return this.readyPromise;
    if (this.started) return Promise.resolve(this.status.portalAvailable);

    this.stopped = false;
    this.started = true;
    this.lastUnavailableReason = null;
    this.readyPromise = new Promise<boolean>((resolve) => {
      this.resolveReady = resolve;
    });

    const appId = this.getEffectiveAppId();
    const spec = this.startupShortcutSpec ?? {
      id: 'voice-input' as const,
      description: DEFAULT_STARTUP_DESCRIPTION,
      preferredTrigger: DEFAULT_WAYLAND_VOICE_PREFERRED_TRIGGER,
    };
    const description = spec.description.trim() || DEFAULT_STARTUP_DESCRIPTION;
    const preferredTrigger = spec.preferredTrigger?.trim() || DEFAULT_WAYLAND_VOICE_PREFERRED_TRIGGER;

    let child: ChildProcessWithoutNullStreams;
    try {
      const scriptPath = this.resolveHelperScriptPath();
      const args = [
        '-I',
        '-B',
        scriptPath,
        '--app-id',
        appId,
        '--startup-description',
        description,
        '--startup-preferred-trigger',
        preferredTrigger,
      ];
      if (this.isHyprland || this.isVoiceShortcutPersistedBound()) {
        args.push('--auto-bind-empty');
      }
      child = this.spawnProcess(PYTHON_EXECUTABLE, args);
    } catch (error) {
      log.warn('failed to spawn Wayland GlobalShortcuts helper', { error });
      this.lastUnavailableReason = 'portal-unavailable';
      this.updateStatus(
        this.buildStatus(false, { triggers: {}, boundShortcuts: {} }, 'portal-unavailable'),
      );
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
      const unavailableReason = this.lastUnavailableReason ?? 'portal-unavailable';
      this.updateStatus(
        this.buildStatus(false, { triggers: {}, boundShortcuts: {} }, unavailableReason),
      );
      this.finishReady(false);
      if (
        this.wasPortalAvailable &&
        !this.stopped &&
        unavailableReason !== 'app-id-required' &&
        unavailableReason !== 'helper-dependency-missing'
      ) {
        this.reconnectAttempts += 1;
        const backoffSteps = Math.max(0, this.reconnectAttempts - FIXED_DELAY_RECONNECT_ATTEMPTS);
        const reconnectDelayMs = Math.min(RECONNECT_DELAY_MS * 2 ** backoffSteps, MAX_RECONNECT_DELAY_MS);
        this.started = false;
        this.readyPromise = null;
        this.clearReconnectTimer();
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          if (!this.stopped) {
            void this.start();
          }
        }, reconnectDelayMs);
        this.reconnectTimer.unref?.();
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
    const available = await this.start(specs[0]);
    if (!available || !this.child) {
      return { ok: false, status: this.getStatus() };
    }
    this.interruptActiveShortcuts('rebind');
    if (this.activeConfigureRequestId !== null) {
      const previous = this.pending.get(this.activeConfigureRequestId);
      if (previous) {
        this.pending.delete(this.activeConfigureRequestId);
        clearTimeout(previous.timer);
        previous.resolve({ ok: false, cancelled: true });
      }
      this.activeConfigureRequestId = null;
    }
    let requestId: number | null = null;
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
      (assignedId) => {
        requestId = assignedId;
        this.activeConfigureRequestId = assignedId;
      },
    );
    const superseded = requestId !== null && this.activeConfigureRequestId !== requestId;
    if (!superseded && requestId !== null) {
      this.activeConfigureRequestId = null;
    }
    if (superseded) {
      return { ok: false, cancelled: true, status: this.getStatus() };
    }
    if (!reply) {
      return { ok: false, status: this.getStatus() };
    }
    if (reply.ok === true) {
      const parsed = parseShortcutState(reply.shortcuts);
      this.setVoiceShortcutPersistedBound(parsed.boundShortcuts['voice-input'] === true);
      this.updateStatus(this.buildStatus(true, parsed));
      return { ok: true, status: this.getStatus() };
    }
    if (this.status.boundShortcuts?.['voice-input'] !== true) {
      this.setVoiceShortcutPersistedBound(false);
    }
    return {
      ok: false,
      ...(reply.cancelled === true ? { cancelled: true } : {}),
      status: this.getStatus(),
    };
  }

  clearActiveShortcuts(reason?: string): void {
    if (reason) {
      this.interruptActiveShortcuts(reason);
      return;
    }
    this.activeShortcuts.clear();
  }

  stop(): void {
    const child = this.child;
    this.stopped = true;
    this.started = false;
    this.wasPortalAvailable = false;
    this.reconnectAttempts = 0;
    this.lastUnavailableReason = null;
    this.clearReconnectTimer();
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
    this.activeConfigureRequestId = null;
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
    onAssignedId?: (id: number) => void,
  ): Promise<Record<string, unknown> | null> {
    const child = this.child;
    if (!child || child.exitCode !== null || child.stdin.destroyed) {
      return Promise.resolve(null);
    }
    const id = this.nextRequestId++;
    onAssignedId?.(id);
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
        this.lastUnavailableReason = null;
      } else {
        this.lastUnavailableReason = toUnavailableReason(message.reason);
      }
      const parsed = available
        ? parseShortcutState(message.shortcuts)
        : { triggers: {}, boundShortcuts: {} };
      if (available) {
        this.setVoiceShortcutPersistedBound(parsed.boundShortcuts['voice-input'] === true);
      }
      this.updateStatus(
        this.buildStatus(
          available,
          parsed,
          available ? undefined : this.lastUnavailableReason ?? 'portal-unavailable',
        ),
      );
      this.finishReady(available);
      return;
    }

    if (type === 'status') {
      const available = message.available === true;
      if (!available) {
        const reason = typeof message.reason === 'string' ? message.reason : 'portal-unavailable';
        this.lastUnavailableReason = toUnavailableReason(reason);
        this.interruptActiveShortcuts(reason);
      } else {
        this.lastUnavailableReason = null;
      }
      const parsed = available
        ? parseShortcutState(message.shortcuts)
        : { triggers: {}, boundShortcuts: {} };
      if (available) {
        this.setVoiceShortcutPersistedBound(parsed.boundShortcuts['voice-input'] === true);
      }
      this.updateStatus(
        this.buildStatus(
          available,
          parsed,
          available ? undefined : this.lastUnavailableReason ?? 'portal-unavailable',
        ),
      );
      this.finishReady(available);
      return;
    }

    if (type === 'shortcuts-changed') {
      this.interruptActiveShortcuts('shortcuts-changed');
      const parsed = parseShortcutState(message.shortcuts);
      this.setVoiceShortcutPersistedBound(parsed.boundShortcuts['voice-input'] === true);
      this.updateStatus(this.buildStatus(true, parsed));
      return;
    }

    if (type === 'activated' || type === 'deactivated') {
      if (!isPortalShortcutId(message.id)) return;
      if (type === 'activated') {
        if (this.activeShortcuts.has(message.id)) return;
        this.activeShortcuts.add(message.id);
      } else if (!this.activeShortcuts.delete(message.id)) {
        return;
      }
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
