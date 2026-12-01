import { app } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access as fsAccess } from 'node:fs/promises';
import path from 'node:path';

import {
  isLinuxX11GlobalVoiceSupported,
  isVoiceInputBareFunctionKeyShortcut,
  type VoiceInputShortcut,
} from '../../shared/voiceInputData.js';
import { createLogger } from '../logger.js';
import {
  ShortcutHoldPhaseController,
  type ShortcutHoldPhase,
} from './ShortcutHoldPhaseController.js';

const log = createLogger('voice-input:linux-x11-function-key-shortcut');

const SCRIPT_NAME = 'linux-x11-function-key-listener.py';
const FIXED_LINUX_PYTHON_PATHS = ['/usr/bin/python3', '/bin/python3'] as const;
const ALLOWED_HELPER_ENV_EXACT = new Set([
  'DISPLAY',
  'XAUTHORITY',
  'HOME',
  'LANG',
  'XDG_RUNTIME_DIR',
  'XDG_SESSION_TYPE',
  'WAYLAND_DISPLAY',
]);
const START_TIMEOUT_MS = 3_000;
const HEARTBEAT_INTERVAL_MS = 1_500;
const RESTART_MAX_ATTEMPTS = 3;
const RESTART_BASE_DELAY_MS = 1_000;
const RESTART_MAX_DELAY_MS = 5_000;
const RESTART_STABLE_MS = 10_000;

export type LinuxX11FunctionKeyListenerStartResult =
  | { ok: true }
  | { ok: false; error: string; superseded?: true };

type ListenerPayload = {
  type?: unknown;
  pressed?: unknown;
  message?: unknown;
};

export interface LinuxX11FunctionKeyShortcutListenerOptions {
  onTrigger: (phase: ShortcutHoldPhase) => void;
  onRestartLimitReached?: () => void;
  env?: () => NodeJS.ProcessEnv;
}

export function resolveLinuxFunctionKeyListenerScriptPath(options?: {
  isPackaged?: boolean;
  resourcesPath?: string;
  appPath?: string;
}): string {
  const packaged = options?.isPackaged ?? app.isPackaged;
  if (packaged) {
    return path.join(
      options?.resourcesPath ?? process.resourcesPath,
      'tools',
      'voice-input',
      SCRIPT_NAME,
    );
  }
  return path.join(options?.appPath ?? app.getAppPath(), 'native', 'voice-input', SCRIPT_NAME);
}

/** Resolve system Python strictly from fixed absolute paths, never via PATH lookup. */
export async function resolveFixedLinuxPythonBin(
  checkAccess: (target: string, mode: number) => Promise<void> = fsAccess,
): Promise<string> {
  for (const candidate of FIXED_LINUX_PYTHON_PATHS) {
    try {
      await checkAccess(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // Try next fixed system path.
    }
  }
  throw new Error(
    `System python3 is unavailable (not executable at ${FIXED_LINUX_PYTHON_PATHS.join(' or ')}).`,
  );
}

export function buildLinuxFunctionKeyHelperEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    LC_ALL: 'C.UTF-8',
  };
  for (const key of ALLOWED_HELPER_ENV_EXACT) {
    const value = sourceEnv[key];
    if (typeof value === 'string' && value.length > 0) {
      env[key] = value;
    }
  }
  return env;
}

function supersededStart(): LinuxX11FunctionKeyListenerStartResult {
  return { ok: false, error: 'Function key listener start was superseded.', superseded: true };
}

/**
 * Owns the Linux X11 XInput2 helper used for bare F1-F24 voice shortcuts.
 * The helper monitors ONLY the single user-selected key (never logging or
 * storing other keys), uses a fixed system Python path + heartbeat watchdog,
 * and feeds press/release/cancel into ShortcutHoldPhaseController so Linux X11
 * shares the exact tap/hold semantics of Windows and macOS.
 */
export class LinuxX11FunctionKeyShortcutListener {
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready = false;
  private shortcutCode: string | null = null;
  private startGeneration = 0;
  private restartAttempts = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private stableTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private readonly phaseController: ShortcutHoldPhaseController;
  private readonly getEnv: () => NodeJS.ProcessEnv;

  constructor(private readonly options: LinuxX11FunctionKeyShortcutListenerOptions) {
    this.phaseController = new ShortcutHoldPhaseController({ onTrigger: options.onTrigger });
    this.getEnv = options.env ?? (() => process.env);
  }

  isReady(): boolean {
    return this.ready && Boolean(this.child && !this.child.killed);
  }

  async setShortcut(shortcut: VoiceInputShortcut): Promise<LinuxX11FunctionKeyListenerStartResult> {
    if (!isVoiceInputBareFunctionKeyShortcut(shortcut)) {
      this.stop();
      return { ok: true };
    }
    if (!isLinuxX11GlobalVoiceSupported(process.platform, this.getEnv())) {
      this.stop();
      return { ok: false, error: 'Linux X11 session is required for function key listener.' };
    }
    if (this.shortcutCode === shortcut.code && this.isReady()) return { ok: true };

    this.shortcutCode = shortcut.code;
    this.restartAttempts = 0;
    this.clearRestartTimer();
    this.clearStableTimer();
    this.stopChildKeepingShortcut();
    return this.startChildProcess(shortcut.code);
  }

  releaseActiveTrigger(): void {
    const code = this.shortcutCode;
    const shouldRestart = this.isReady();
    this.phaseController.releaseIfPressed();
    this.phaseController.reset();
    if (!code || !shouldRestart) return;

    // X11 may drop the physical key-up while suspending or locking. Restart the
    // helper so its press state machine re-seeds cleanly from XQueryKeymap.
    this.restartAttempts = 0;
    this.clearRestartTimer();
    this.clearStableTimer();
    this.stopChildKeepingShortcut();
    void this.startChildProcess(code)
      .then((result) => {
        if (!result.ok && !result.superseded) {
          log.warn('Linux X11 function key listener did not restart after system release', {
            code,
            error: result.error,
          });
          this.scheduleRestart(code, null, null);
        }
      })
      .catch((error: unknown) => {
        log.warn('Linux X11 function key listener restart after system release crashed', {
          code,
          error: error instanceof Error ? error.message : String(error),
        });
        this.scheduleRestart(code, null, null);
      });
  }

  stop(): void {
    this.shortcutCode = null;
    this.restartAttempts = 0;
    this.clearRestartTimer();
    this.clearStableTimer();
    this.stopChildKeepingShortcut();
  }

  private stopChildKeepingShortcut(): void {
    this.startGeneration += 1;
    this.clearHeartbeatTimer();
    const child = this.child;
    this.child = null;
    this.ready = false;
    this.phaseController.releaseIfPressed();
    this.phaseController.reset();
    if (child && !child.killed) {
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.write('stop\n', () => undefined);
          child.stdin.end();
        }
      } catch {
        // Ignore broken pipe during teardown.
      }
      child.kill();
    }
  }

  private async startChildProcess(code: string): Promise<LinuxX11FunctionKeyListenerStartResult> {
    const generation = ++this.startGeneration;
    const scriptPath = resolveLinuxFunctionKeyListenerScriptPath();
    let pythonBin: string;
    try {
      pythonBin = await resolveFixedLinuxPythonBin();
      await fsAccess(scriptPath, fsConstants.R_OK);
    } catch (error) {
      if (generation !== this.startGeneration) return supersededStart();
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Linux X11 function key helper unavailable.',
      };
    }
    if (generation !== this.startGeneration || this.shortcutCode !== code) return supersededStart();

    return new Promise((resolve) => {
      let settled = false;
      let stdoutBuffer = '';
      const child = spawn(pythonBin, ['-I', '-B', '-u', scriptPath, '--key', code], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: buildLinuxFunctionKeyHelperEnv(this.getEnv()),
        windowsHide: true,
      });
      this.child = child;
      this.ready = false;
      child.stdin.on('error', () => undefined);

      let startTimer: NodeJS.Timeout | null = null;
      const settle = (result: LinuxX11FunctionKeyListenerStartResult): void => {
        if (settled) return;
        settled = true;
        if (startTimer) clearTimeout(startTimer);
        const stale =
          generation !== this.startGeneration || this.child !== child || this.shortcutCode !== code;
        const outcome = stale ? supersededStart() : result;
        if (result.ok && !stale) {
          this.ready = true;
          this.armStableTimer();
          this.startHeartbeat(child);
        }
        if ((!result.ok || stale) && this.child === child) {
          this.child = null;
          this.ready = false;
          this.clearHeartbeatTimer();
          this.phaseController.releaseIfPressed();
          this.phaseController.reset();
          if (!child.killed) child.kill();
        } else if (stale && !child.killed) {
          child.kill();
        }
        resolve(outcome);
      };

      startTimer = setTimeout(() => {
        settle({ ok: false, error: 'Linux X11 function key listener did not start.' });
      }, START_TIMEOUT_MS);

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdoutBuffer += chunk;
        let newlineIndex = stdoutBuffer.indexOf('\n');
        while (newlineIndex >= 0) {
          const line = stdoutBuffer.slice(0, newlineIndex).trim();
          stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
          if (line) this.handlePayloadLine(line, child, settle);
          newlineIndex = stdoutBuffer.indexOf('\n');
        }
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        const text = chunk.trim();
        if (text) log.debug('Linux X11 function key listener stderr', { text });
      });

      child.on('error', (error) => {
        if (settled) {
          log.warn('Linux X11 function key listener process error', { error: error.message });
          return;
        }
        settle({ ok: false, error: error.message });
      });

      child.on('exit', (exitCode, signal) => {
        const wasCurrentChild = this.child === child;
        if (!settled) {
          settle({
            ok: false,
            error: `Linux X11 function key listener exited before ready (${signal ?? exitCode ?? 'unknown'}).`,
          });
          return;
        }
        if (wasCurrentChild) {
          this.child = null;
          this.ready = false;
          this.clearStableTimer();
          this.clearHeartbeatTimer();
          this.phaseController.releaseIfPressed();
          this.phaseController.reset();
        }
        log.debug('Linux X11 function key listener exited', { exitCode, signal });
        if (wasCurrentChild && this.shortcutCode === code) {
          this.scheduleRestart(code, exitCode, signal);
        }
      });
    });
  }

  private handlePayloadLine(
    line: string,
    child: ChildProcessWithoutNullStreams,
    settle: (result: LinuxX11FunctionKeyListenerStartResult) => void,
  ): void {
    let payload: ListenerPayload;
    try {
      payload = JSON.parse(line) as ListenerPayload;
    } catch {
      log.debug('Linux X11 function key listener emitted non-json line');
      return;
    }
    if (payload.type === 'ready') {
      settle({ ok: true });
      log.info('Linux X11 function key listener ready', { code: this.shortcutCode });
      return;
    }
    if (payload.type === 'error') {
      settle({
        ok: false,
        error:
          typeof payload.message === 'string'
            ? payload.message
            : 'Linux X11 function key listener failed.',
      });
      return;
    }
    if (payload.type === 'canceled' && this.child === child) {
      this.phaseController.setPressed(false, true);
      return;
    }
    if (
      payload.type === 'pressed' &&
      typeof payload.pressed === 'boolean' &&
      this.child === child
    ) {
      this.phaseController.setPressed(payload.pressed);
    }
  }

  private startHeartbeat(child: ChildProcessWithoutNullStreams): void {
    this.clearHeartbeatTimer();
    const sendPing = (): void => {
      if (this.child !== child || child.killed || child.stdin.destroyed) {
        this.clearHeartbeatTimer();
        return;
      }
      try {
        child.stdin.write('ping\n', () => undefined);
      } catch {
        this.clearHeartbeatTimer();
      }
    };
    sendPing();
    this.heartbeatTimer = setInterval(sendPing, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
  }

  private clearHeartbeatTimer(): void {
    if (!this.heartbeatTimer) return;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private scheduleRestart(
    code: string,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (!this.shortcutCode || this.restartTimer) return;
    if (this.restartAttempts >= RESTART_MAX_ATTEMPTS) {
      log.warn('Linux X11 function key listener restart limit reached', { code, exitCode, signal });
      this.shortcutCode = null;
      this.options.onRestartLimitReached?.();
      return;
    }
    this.restartAttempts += 1;
    const delayMs = Math.min(
      RESTART_BASE_DELAY_MS * 2 ** (this.restartAttempts - 1),
      RESTART_MAX_DELAY_MS,
    );
    log.warn('Linux X11 function key listener exited unexpectedly; scheduling restart', {
      code,
      exitCode,
      signal,
      attempt: this.restartAttempts,
      delayMs,
    });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.shortcutCode !== code || this.child) return;
      void this.startChildProcess(code)
        .then((result) => {
          if (!result.ok && !result.superseded) {
            this.scheduleRestart(code, null, null);
          }
        })
        .catch((error: unknown) => {
          log.warn('Linux X11 function key listener restart crashed', {
            code,
            error: error instanceof Error ? error.message : String(error),
          });
          this.scheduleRestart(code, null, null);
        });
    }, delayMs);
  }

  private clearRestartTimer(): void {
    if (!this.restartTimer) return;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }

  private armStableTimer(): void {
    this.clearStableTimer();
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null;
      this.restartAttempts = 0;
    }, RESTART_STABLE_MS);
  }

  private clearStableTimer(): void {
    if (!this.stableTimer) return;
    clearTimeout(this.stableTimer);
    this.stableTimer = null;
  }
}
