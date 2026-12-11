import type { Rectangle } from 'electron';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promisify } from 'node:util';

import { createLogger } from '../logger.js';
import { isWaylandGlobalShortcutsEnvironment } from '../linux-wayland-shortcuts/WaylandGlobalShortcutsService.js';
import { resolveLinuxInputBinary } from '../remote-desktop/linuxInput.js';
import {
  executeGuardedClipboardPaste,
  type GuardedClipboardPort,
  type GuardedPasteResult,
} from './guardedClipboardPaste.js';
import { normalizeFocusedWindowFrame } from './overlayPlacement.js';

const execFileAsync = promisify(execFile);
const log = createLogger('voice-input-hyprland-insertion');

export const HYPRCTL_EXECUTABLE = '/usr/bin/hyprctl';
export const HYPRCTL_FALLBACK_EXECUTABLE = '/usr/local/bin/hyprctl';
const HYPRCTL_TIMEOUT_MS = 1500;
const HYPRCTL_MAX_BUFFER_BYTES = 65_536;
const INPUT_HELPER_READY_TIMEOUT_MS = 2500;
const INPUT_HELPER_ACK_TIMEOUT_MS = 2500;
const INPUT_HELPER_CLOSE_GRACE_MS = 1500;

const ALLOWED_HYPRLAND_ENV_KEYS = new Set([
  'WAYLAND_DISPLAY',
  'WAYLAND_SOCKET',
  'XDG_RUNTIME_DIR',
  'XDG_SESSION_TYPE',
  'HYPRLAND_INSTANCE_SIGNATURE',
  'HOME',
]);

const TERMINAL_WINDOW_CLASSES = new Set([
  'alacritty',
  'com.mitchellh.ghostty',
  'contour',
  'dev.warp.warp',
  'foot',
  'footclient',
  'ghostty',
  'gnome-terminal',
  'gnome-terminal-server',
  'guake',
  'hyper',
  'kitty',
  'koi8rxterm',
  'konsole',
  'lxterm',
  'lxterminal',
  'mate-terminal',
  'org.wezfurlong.wezterm',
  'qterminal',
  'rio',
  'rxvt',
  'rxvt-unicode',
  'sakura',
  'st',
  'st-256color',
  'tabby',
  'terminator',
  'terminology',
  'tilda',
  'tilix',
  'urxvt',
  'urxvtc',
  'urxvtd',
  'uxterm',
  'warp',
  'wezterm',
  'wezterm-gui',
  'xfce4-terminal',
  'xterm',
  'yakuake',
]);

export type LinuxHyprlandPasteShortcut = 'ctrl+v' | 'ctrl+shift+v';

export type LinuxHyprlandPasteTarget = {
  processName: string;
  bundleId: string;
  pid?: number;
  hyprAddress?: string;
  wmClass?: string[];
};

export type HyprlandActiveWindow = {
  address: string;
  pid?: number;
  windowClass: string;
  initialClass?: string;
  xwayland?: boolean;
  mapped?: boolean;
  hidden?: boolean;
  frame: Rectangle | null;
};

export type LinuxHyprlandCapturedOverlayTarget = {
  target: LinuxHyprlandPasteTarget;
  frame: Rectangle | null;
};

export type LinuxHyprlandPasteVerificationResult = {
  ok: boolean;
  outcome: 'command_issued' | 'target_changed' | 'failed';
  reason?: string;
  commandIssued: boolean;
  shortcut?: LinuxHyprlandPasteShortcut;
  currentAddress?: string;
  currentPid?: number;
  currentProcessName?: string;
};

export type LinuxInputKeyEvent = {
  kind: 'key';
  code: 'ControlLeft' | 'ShiftLeft' | 'KeyV';
  down: boolean;
};

export function isHyprlandVoiceAutoPasteEnvironment(
  platform: string = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (!isWaylandGlobalShortcutsEnvironment(platform, env)) return false;
  if (
    typeof env.HYPRLAND_INSTANCE_SIGNATURE !== 'string' ||
    env.HYPRLAND_INSTANCE_SIGNATURE.trim().length === 0
  ) {
    return false;
  }
  const currentDesktop = typeof env.XDG_CURRENT_DESKTOP === 'string'
    ? env.XDG_CURRENT_DESKTOP.trim()
    : '';
  if (currentDesktop.length > 0) {
    return currentDesktop
      .split(':')
      .some((token) => token.trim().toLowerCase() === 'hyprland');
  }
  return true;
}

function normalizeHyprlandAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized || /^0x0+$/.test(normalized)) return null;
  return normalized;
}

export function buildHyprlandHelperEnv(
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== 'string' || value.length === 0) continue;
    if (ALLOWED_HYPRLAND_ENV_KEYS.has(key)) {
      env[key] = value;
    }
  }
  return env;
}

export function parseHyprlandActiveWindow(rawStdout: string): HyprlandActiveWindow | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawStdout);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  const address = normalizeHyprlandAddress(rec.address);
  if (!address) return null;
  if (rec.mapped === false || rec.hidden === true) return null;

  const pid =
    typeof rec.pid === 'number' && Number.isSafeInteger(rec.pid) && rec.pid > 0
      ? rec.pid
      : undefined;
  const windowClass = typeof rec.class === 'string' ? rec.class.trim() : '';
  const initialClass =
    typeof rec.initialClass === 'string' && rec.initialClass.trim().length > 0
      ? rec.initialClass.trim()
      : undefined;
  const xwayland = typeof rec.xwayland === 'boolean' ? rec.xwayland : undefined;
  const mapped = typeof rec.mapped === 'boolean' ? rec.mapped : undefined;
  const hidden = typeof rec.hidden === 'boolean' ? rec.hidden : undefined;

  let frame: Rectangle | null = null;
  if (
    Array.isArray(rec.at) &&
    rec.at.length === 2 &&
    Array.isArray(rec.size) &&
    rec.size.length === 2
  ) {
    frame = normalizeFocusedWindowFrame({
      x: rec.at[0],
      y: rec.at[1],
      width: rec.size[0],
      height: rec.size[1],
    });
  }

  return {
    address,
    ...(pid !== undefined ? { pid } : {}),
    windowClass,
    ...(initialClass ? { initialClass } : {}),
    ...(xwayland !== undefined ? { xwayland } : {}),
    ...(mapped !== undefined ? { mapped } : {}),
    ...(hidden !== undefined ? { hidden } : {}),
    frame,
  };
}

export function resolveHyprlandPasteShortcut(
  classes: readonly (string | undefined)[] | undefined,
): LinuxHyprlandPasteShortcut {
  if (!classes) return 'ctrl+v';
  for (const token of classes) {
    if (typeof token === 'string' && TERMINAL_WINDOW_CLASSES.has(token.trim().toLowerCase())) {
      return 'ctrl+shift+v';
    }
  }
  return 'ctrl+v';
}

export function buildHyprlandPasteKeyBatch(
  shortcut: LinuxHyprlandPasteShortcut,
): LinuxInputKeyEvent[] {
  if (shortcut === 'ctrl+shift+v') {
    return [
      { kind: 'key', code: 'ControlLeft', down: true },
      { kind: 'key', code: 'ShiftLeft', down: true },
      { kind: 'key', code: 'KeyV', down: true },
      { kind: 'key', code: 'KeyV', down: false },
      { kind: 'key', code: 'ShiftLeft', down: false },
      { kind: 'key', code: 'ControlLeft', down: false },
    ];
  }
  return [
    { kind: 'key', code: 'ControlLeft', down: true },
    { kind: 'key', code: 'KeyV', down: true },
    { kind: 'key', code: 'KeyV', down: false },
    { kind: 'key', code: 'ControlLeft', down: false },
  ];
}

function defaultExecHyprctl(executable: string, args: string[]): Promise<string> {
  return execFileAsync(executable, args, {
    timeout: HYPRCTL_TIMEOUT_MS,
    maxBuffer: HYPRCTL_MAX_BUFFER_BYTES,
    env: buildHyprlandHelperEnv(process.env),
  }).then((res) => res.stdout);
}

function defaultSpawnInputHelper(
  binaryPath: string,
  args: string[],
  options: { stdio: ['pipe', 'pipe', 'pipe']; env: Record<string, string> },
): ChildProcessWithoutNullStreams {
  return spawn(binaryPath, args, options);
}

function activeWindowMatchesTarget(
  current: HyprlandActiveWindow | null,
  target: LinuxHyprlandPasteTarget | null,
  selfPid: number,
): boolean {
  if (!current) return false;
  if (current.mapped === false || current.hidden === true) return false;
  if (current.pid !== undefined && current.pid === selfPid) return false;
  const expectedAddress = normalizeHyprlandAddress(target?.hyprAddress);
  if (expectedAddress && current.address !== expectedAddress) {
    return false;
  }
  if (
    target?.pid !== undefined &&
    current.pid !== undefined &&
    current.pid !== target.pid
  ) {
    return false;
  }
  return true;
}

export interface LinuxHyprlandTextInsertionClientDeps {
  execHyprctl?: (executable: string, args: string[]) => Promise<string>;
  resolveInputBinary?: () => Promise<string>;
  spawnProcess?: (
    binaryPath: string,
    args: string[],
    options: { stdio: ['pipe', 'pipe', 'pipe']; env: Record<string, string> },
  ) => ChildProcessWithoutNullStreams;
  selfPid?: number;
}

export class LinuxHyprlandTextInsertionClient {
  private readonly execHyprctl: (executable: string, args: string[]) => Promise<string>;
  private readonly resolveInputBinary: () => Promise<string>;
  private readonly spawnProcess: (
    binaryPath: string,
    args: string[],
    options: { stdio: ['pipe', 'pipe', 'pipe']; env: Record<string, string> },
  ) => ChildProcessWithoutNullStreams;
  private readonly selfPid: number;

  constructor(deps: LinuxHyprlandTextInsertionClientDeps = {}) {
    this.execHyprctl = deps.execHyprctl ?? defaultExecHyprctl;
    this.resolveInputBinary = deps.resolveInputBinary ?? resolveLinuxInputBinary;
    this.spawnProcess = deps.spawnProcess ?? defaultSpawnInputHelper;
    this.selfPid = deps.selfPid ?? process.pid;
  }

  private async queryActiveWindow(): Promise<HyprlandActiveWindow | null> {
    try {
      const stdout = await this.execHyprctl(HYPRCTL_EXECUTABLE, ['activewindow', '-j']);
      return parseHyprlandActiveWindow(stdout);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        const stdout = await this.execHyprctl(HYPRCTL_FALLBACK_EXECUTABLE, ['activewindow', '-j']);
        return parseHyprlandActiveWindow(stdout);
      }
      throw error;
    }
  }

  async captureTarget(options?: {
    withFocusedFrame?: boolean;
  }): Promise<LinuxHyprlandCapturedOverlayTarget | null> {
    let active: HyprlandActiveWindow | null;
    try {
      active = await this.queryActiveWindow();
    } catch (error) {
      log.debug('hyprctl activewindow capture failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    if (!active || (active.pid !== undefined && active.pid === this.selfPid)) {
      return null;
    }
    const wmClass = [active.windowClass, active.initialClass].filter(
      (value, index, arr): value is string => Boolean(value) && arr.indexOf(value) === index,
    );
    const primaryName = active.windowClass || active.initialClass || 'unknown';
    return {
      target: {
        processName: primaryName,
        bundleId: primaryName,
        ...(active.pid !== undefined ? { pid: active.pid } : {}),
        hyprAddress: active.address,
        ...(wmClass.length > 0 ? { wmClass } : {}),
      },
      frame: options?.withFocusedFrame ? active.frame : null,
    };
  }

  async pasteVerified(
    target: LinuxHyprlandPasteTarget | null,
  ): Promise<LinuxHyprlandPasteVerificationResult> {
    let beforeWindow: HyprlandActiveWindow | null;
    try {
      beforeWindow = await this.queryActiveWindow();
    } catch (error) {
      return {
        ok: false,
        outcome: 'failed',
        reason: error instanceof Error ? error.message : 'hyprctl_failed',
        commandIssued: false,
      };
    }

    if (!beforeWindow || !activeWindowMatchesTarget(beforeWindow, target, this.selfPid)) {
      return {
        ok: false,
        outcome: 'target_changed',
        reason: target?.hyprAddress ? 'hyprland_target_changed' : 'no_focused_window',
        commandIssued: false,
        currentAddress: beforeWindow?.address,
        currentPid: beforeWindow?.pid,
        currentProcessName: beforeWindow?.windowClass || beforeWindow?.initialClass,
      };
    }

    const pinnedTarget: LinuxHyprlandPasteTarget = {
      processName: target?.processName || beforeWindow.windowClass || beforeWindow.initialClass || 'unknown',
      bundleId: target?.bundleId || beforeWindow.windowClass || beforeWindow.initialClass || 'unknown',
      hyprAddress: normalizeHyprlandAddress(target?.hyprAddress) ?? beforeWindow.address,
      ...(target?.pid !== undefined
        ? { pid: target.pid }
        : beforeWindow.pid !== undefined
          ? { pid: beforeWindow.pid }
          : {}),
      ...(target?.wmClass ? { wmClass: target.wmClass } : {}),
    };

    let binaryPath: string;
    try {
      binaryPath = await this.resolveInputBinary();
    } catch (error) {
      return {
        ok: false,
        outcome: 'failed',
        reason: error instanceof Error ? error.message : 'linux_input_binary_unavailable',
        commandIssued: false,
      };
    }

    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.spawnProcess(binaryPath, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: buildHyprlandHelperEnv(process.env),
      });
    } catch (error) {
      return {
        ok: false,
        outcome: 'failed',
        reason: error instanceof Error ? error.message : 'linux_input_spawn_failed',
        commandIssued: false,
      };
    }

    child.stderr.resume();
    child.stdin.on('error', () => {
    });

    const lineQueue: string[] = [];
    let lineWaiter: {
      resolve: (line: string) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    } | null = null;
    let closedError: Error | null = null;
    let buffer = '';

    const failWaiter = (error: Error): void => {
      closedError = error;
      if (!lineWaiter) return;
      const waiter = lineWaiter;
      lineWaiter = null;
      clearTimeout(waiter.timer);
      waiter.reject(error);
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      const parts = buffer.split(/\r?\n/);
      buffer = parts.pop() ?? '';
      for (const raw of parts) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        if (lineWaiter) {
          const waiter = lineWaiter;
          lineWaiter = null;
          clearTimeout(waiter.timer);
          waiter.resolve(trimmed);
        } else {
          lineQueue.push(trimmed);
        }
      }
    });
    child.on('error', (error) => {
      failWaiter(error instanceof Error ? error : new Error(String(error)));
    });
    child.on('exit', (code, signal) => {
      failWaiter(
        new Error(`cindy-linux-desktop-input exited (code=${String(code)}, signal=${String(signal)})`),
      );
    });

    const readLine = (timeoutMs: number, label: string): Promise<string> => {
      if (lineQueue.length > 0) return Promise.resolve(lineQueue.shift()!);
      if (closedError) return Promise.reject(closedError);
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (lineWaiter?.timer === timer) lineWaiter = null;
          reject(new Error(`cindy-linux-desktop-input timed out waiting for ${label}`));
        }, timeoutMs);
        lineWaiter = { resolve, reject, timer };
      });
    };

    const closeHelper = (forceKill: boolean): void => {
      try {
        if (!child.stdin.destroyed) child.stdin.end();
      } catch {
      }
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (forceKill) {
        try {
          child.kill('SIGTERM');
        } catch {
        }
        return;
      }
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGTERM');
          } catch {
          }
        }
      }, INPUT_HELPER_CLOSE_GRACE_MS);
      killTimer.unref?.();
      child.once('exit', () => clearTimeout(killTimer));
    };

    try {
      const readyLine = await readLine(INPUT_HELPER_READY_TIMEOUT_MS, 'ready');
      if (readyLine !== 'ready') {
        closeHelper(true);
        return {
          ok: false,
          outcome: 'failed',
          reason: `unexpected_helper_ready:${readyLine.slice(0, 40)}`,
          commandIssued: false,
        };
      }

      const recheckWindow = await this.queryActiveWindow();
      if (!activeWindowMatchesTarget(recheckWindow, pinnedTarget, this.selfPid)) {
        closeHelper(false);
        return {
          ok: false,
          outcome: 'target_changed',
          reason: 'hyprland_target_changed',
          commandIssued: false,
          currentAddress: recheckWindow?.address,
          currentPid: recheckWindow?.pid,
          currentProcessName: recheckWindow?.windowClass || recheckWindow?.initialClass,
        };
      }

      const shortcut = resolveHyprlandPasteShortcut([
        recheckWindow?.windowClass,
        recheckWindow?.initialClass,
        ...(target?.wmClass ?? []),
      ]);
      const batch = buildHyprlandPasteKeyBatch(shortcut);
      child.stdin.write(`${JSON.stringify(batch)}\n`, 'utf8');

      const ackLine = await readLine(INPUT_HELPER_ACK_TIMEOUT_MS, 'ok');
      if (ackLine !== 'ok') {
        closeHelper(true);
        return {
          ok: false,
          outcome: 'failed',
          reason: `unexpected_helper_ack:${ackLine.slice(0, 40)}`,
          commandIssued: false,
        };
      }

      closeHelper(false);
      return {
        ok: true,
        outcome: 'command_issued',
        commandIssued: true,
        shortcut,
        currentAddress: recheckWindow?.address,
        currentPid: recheckWindow?.pid,
        currentProcessName: recheckWindow?.windowClass || recheckWindow?.initialClass,
      };
    } catch (error) {
      closeHelper(true);
      return {
        ok: false,
        outcome: 'failed',
        reason: error instanceof Error ? error.message : 'hyprland_paste_failed',
        commandIssued: false,
      };
    }
  }
}

export async function executeLinuxHyprlandGuardedPaste<TSnapshot>(params: {
  text: string;
  target: LinuxHyprlandPasteTarget | null;
  client: Pick<LinuxHyprlandTextInsertionClient, 'pasteVerified'>;
  clipboard: GuardedClipboardPort;
  captureSnapshot: () => TSnapshot | null;
  restoreSnapshotSync: (snapshot: TSnapshot, expectedTemporaryText: string) => void;
  scheduleSnapshotRestore: (snapshot: TSnapshot | null, expectedTemporaryText: string) => void;
}): Promise<GuardedPasteResult> {
  return executeGuardedClipboardPaste({
    ...params,
    pasteVerified: (target) => params.client.pasteVerified(target),
    defaultFailureDetail: 'hyprland_paste_failed',
  });
}

export const linuxHyprlandTextInsertionClient = new LinuxHyprlandTextInsertionClient();
