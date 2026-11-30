import { app, type Rectangle } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access as fsAccess } from 'node:fs/promises';
import path from 'node:path';

import { createLogger } from '../logger.js';
import {
  executeGuardedClipboardPaste,
  type GuardedClipboardPort,
  type GuardedPasteResult,
} from './guardedClipboardPaste.js';
import { normalizeFocusedWindowFrame } from './overlayPlacement.js';

const log = createLogger('voice-input-linux-insertion');

const DEFAULT_START_TIMEOUT_MS = 4000;
const DEFAULT_CAPTURE_TIMEOUT_MS = 1200;
const DEFAULT_PASTE_TIMEOUT_MS = 2500;
const DEFAULT_RESTORE_TIMEOUT_MS = 1500;
const SCRIPT_NAME = 'linux-x11-text-insertion.py';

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

export type LinuxX11PasteTarget = {
  processName: string;
  bundleId: string;
  pid?: number;
  /** X11 Window ID (XID) serialized as decimal string. */
  xid?: string;
  /** X11 WM_CLASS strings (instance / class) for terminal paste shortcut detection. */
  wmClass?: string[];
};

export type LinuxX11CapturedOverlayTarget = {
  target: LinuxX11PasteTarget;
  /** Physical screen coordinates returned by X11 (converted to DIP by caller). */
  frame: Rectangle | null;
};

export type LinuxX11PasteOutcome =
  | 'command_issued'
  | 'target_changed'
  | 'modifiers_held'
  | 'failed';

export type LinuxX11PasteShortcut = 'ctrl+v' | 'ctrl+shift+v';

export type LinuxX11PasteVerificationResult = {
  ok: boolean;
  outcome: LinuxX11PasteOutcome;
  reason?: string;
  commandIssued: boolean;
  shortcut?: LinuxX11PasteShortcut;
  currentXid?: string;
  currentPid?: number;
  currentProcessName?: string;
};

export type LinuxX11FocusRestoreResult = {
  ok: boolean;
  reason?: string;
  currentXid?: string;
  currentPid?: number;
};

type HelperRequestPayload =
  | { id: number; command: 'capture-target'; withFocusedFrame: boolean }
  | { id: number; command: 'paste-verified'; xid?: string; pid?: number; processName?: string }
  | { id: number; command: 'restore-focus'; xid?: string; pid?: number };

type HelperRawResponse = {
  id?: number;
  event?: string;
  ok?: boolean;
  reason?: string;
  outcome?: string;
  commandIssued?: boolean;
  shortcut?: string;
  target?: {
    processName?: string;
    pid?: number;
    xid?: string;
    wmClass?: unknown;
  };
  frame?: unknown;
  currentXid?: string;
  currentPid?: number;
  currentProcessName?: string;
};

export interface LinuxX11HelperTransport {
  readonly isAlive: boolean;
  start(): Promise<void>;
  send(payload: HelperRequestPayload, timeoutMs: number): Promise<HelperRawResponse>;
  stop(): void;
}

export function resolveLinuxTextInsertionHelperPath(options?: {
  isPackaged?: boolean;
  resourcesPath?: string;
  appPath?: string;
}): string {
  const packaged = options?.isPackaged ?? app.isPackaged;
  if (packaged) {
    return path.join(options?.resourcesPath ?? process.resourcesPath, 'tools', 'voice-input', SCRIPT_NAME);
  }
  return path.join(options?.appPath ?? app.getAppPath(), 'native', 'voice-input', SCRIPT_NAME);
}

/**
 * Resolve the system python3 binary from fixed absolute paths only.
 * Never falls back to PATH lookup so an untrusted PATH entry cannot be executed.
 */
export async function resolveLinuxPythonBin(
  accessImpl: (filePath: string, mode: number) => Promise<void> = fsAccess,
): Promise<string> {
  for (const candidate of FIXED_LINUX_PYTHON_PATHS) {
    try {
      await accessImpl(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // try next fixed path
    }
  }
  throw new Error('system python3 not found');
}

/**
 * Build a minimal environment for the X11 helper subprocess.
 * Only forwards display, locale, and session detection variables — never
 * credentials, PATH, PYTHONPATH, LD_PRELOAD, or D-Bus addresses.
 */
export function buildLinuxX11HelperEnv(
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== 'string' || value.length === 0) continue;
    if (ALLOWED_HELPER_ENV_EXACT.has(key) || key.startsWith('LC_')) {
      env[key] = value;
    }
  }
  return env;
}

export function normalizeLinuxFocusedFrame(
  rawFrame: unknown,
  physicalToDip?: (rect: Rectangle) => Rectangle,
): Rectangle | null {
  const physical = normalizeFocusedWindowFrame(rawFrame);
  if (!physical) return null;
  if (!physicalToDip) return physical;
  try {
    return normalizeFocusedWindowFrame(physicalToDip(physical));
  } catch {
    return physical;
  }
}

function normalizeWmClass(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items = raw
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return items.length > 0 ? items : undefined;
}

export class PythonLinuxX11HelperTransport implements LinuxX11HelperTransport {
  private child: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private stdoutBuffer = '';
  private readonly pending = new Map<
    number,
    {
      resolve: (value: HelperRawResponse) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();

  constructor(
    private readonly scriptPath: () => string = () => resolveLinuxTextInsertionHelperPath(),
    private readonly deps: {
      spawnProcess?: typeof spawn;
      resolvePythonBin?: () => Promise<string>;
    } = {},
  ) {}

  get isAlive(): boolean {
    return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null);
  }

  async start(): Promise<void> {
    if (this.isAlive && !this.startPromise) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal();
    return this.startPromise;
  }

  private async startInternal(): Promise<void> {
    let pythonBin: string;
    try {
      pythonBin = await (this.deps.resolvePythonBin ?? resolveLinuxPythonBin)();
    } catch (error) {
      this.startPromise = null;
      throw error instanceof Error ? error : new Error(String(error));
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let child: ChildProcessWithoutNullStreams;
      try {
        const spawnProcess = this.deps.spawnProcess ?? spawn;
        child = spawnProcess(pythonBin, ['-I', '-u', this.scriptPath()], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: buildLinuxX11HelperEnv(process.env),
        });
      } catch (error) {
        this.startPromise = null;
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      this.child = child;
      this.stdoutBuffer = '';

      const settleStart = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        fn();
      };

      const readyTimer = setTimeout(() => {
        settleStart(() => {
          this.teardownChild('Linux X11 text insertion helper startup timed out.', child);
          reject(new Error('Linux X11 text insertion helper startup timed out.'));
        });
      }, DEFAULT_START_TIMEOUT_MS);

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (this.child !== child) return;
        this.stdoutBuffer += chunk;
        const lines = this.stdoutBuffer.split(/\r?\n/);
        this.stdoutBuffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let parsed: HelperRawResponse;
          try {
            parsed = JSON.parse(trimmed) as HelperRawResponse;
          } catch {
            continue;
          }
          if (parsed.event === 'ready') {
            settleStart(() => {
              this.startPromise = null;
              resolve();
            });
            continue;
          }
          if (parsed.event === 'error' && !settled) {
            const reason = typeof parsed.reason === 'string' && parsed.reason
              ? parsed.reason
              : 'linux_x11_helper_init_failed';
            settleStart(() => {
              this.teardownChild(reason, child);
              reject(new Error(reason));
            });
            continue;
          }
          if (typeof parsed.id === 'number') {
            const entry = this.pending.get(parsed.id);
            if (entry) {
              this.pending.delete(parsed.id);
              clearTimeout(entry.timer);
              entry.resolve(parsed);
            }
          }
        }
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        if (this.child !== child) return;
        const trimmed = chunk.trim();
        if (trimmed) {
          log.debug('linux x11 text insertion helper stderr', { message: trimmed.slice(0, 300) });
        }
      });

      child.on('error', (error) => {
        const err = error instanceof Error ? error : new Error(String(error));
        if (!settled) {
          settleStart(() => {
            this.teardownChild(err.message, child);
            reject(err);
          });
        } else {
          this.teardownChild(err.message, child);
        }
      });

      child.on('exit', (code, signal) => {
        const reason = `Linux X11 text insertion helper exited (code=${String(code)}, signal=${String(signal)}).`;
        if (!settled) {
          settleStart(() => {
            this.teardownChild(reason, child);
            reject(new Error(reason));
          });
        } else {
          this.teardownChild(reason, child);
        }
      });
    });
  }

  async send(payload: HelperRequestPayload, timeoutMs: number): Promise<HelperRawResponse> {
    await this.start();
    const child = this.child;
    if (!child || !this.isAlive) {
      throw new Error('Linux X11 text insertion helper is not running.');
    }
    return new Promise<HelperRawResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(payload.id);
        this.teardownChild(`Linux X11 text insertion helper timed out after ${timeoutMs}ms.`, child);
        reject(new Error(`Linux X11 text insertion helper timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(payload.id, { resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
      } catch (error) {
        this.pending.delete(payload.id);
        clearTimeout(timer);
        const err = error instanceof Error ? error : new Error(String(error));
        this.teardownChild(err.message, child);
        reject(err);
      }
    });
  }

  stop(): void {
    this.teardownChild('Linux X11 text insertion helper stopped.');
  }

  private teardownChild(reason: string, expectedChild?: ChildProcessWithoutNullStreams): void {
    if (expectedChild && this.child !== expectedChild) return;
    const child = this.child;
    this.child = null;
    this.startPromise = null;
    this.stdoutBuffer = '';
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    if (child) {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
          const killTimer = setTimeout(() => {
            try {
              if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }, 1500);
          child.once('exit', () => clearTimeout(killTimer));
          killTimer.unref();
        }
      } catch {
        // ignore
      }
    }
  }
}

const VALID_PASTE_OUTCOMES = new Set<LinuxX11PasteOutcome>([
  'command_issued',
  'target_changed',
  'modifiers_held',
  'failed',
]);

export class LinuxTextInsertionClient {
  private nextRequestId = 1;

  constructor(private readonly transport: LinuxX11HelperTransport = new PythonLinuxX11HelperTransport()) {}

  prewarm(): void {
    void this.transport.start().catch((error) => {
      log.debug('linux x11 text insertion helper prewarm failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  async captureTarget(options?: {
    withFocusedFrame?: boolean;
    timeoutMs?: number;
    physicalToDip?: (rect: Rectangle) => Rectangle;
  }): Promise<LinuxX11CapturedOverlayTarget | null> {
    const response = await this.sendWithRetry(
      {
        id: this.nextRequestId++,
        command: 'capture-target',
        withFocusedFrame: Boolean(options?.withFocusedFrame),
      },
      options?.timeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS,
    );
    if (!response.ok || !response.target) return null;
    const processName = typeof response.target.processName === 'string' ? response.target.processName.trim() : '';
    const pid = typeof response.target.pid === 'number' && Number.isFinite(response.target.pid) && response.target.pid > 0
      ? Math.trunc(response.target.pid)
      : undefined;
    const xid = typeof response.target.xid === 'string' && response.target.xid.trim() && response.target.xid.trim() !== '0'
      ? response.target.xid.trim()
      : undefined;
    const wmClass = normalizeWmClass(response.target.wmClass);
    if (!processName && !pid && !xid) return null;
    return {
      target: {
        processName: processName || (pid ? `pid:${pid}` : 'unknown'),
        bundleId: processName,
        pid,
        xid,
        ...(wmClass ? { wmClass } : {}),
      },
      frame: normalizeLinuxFocusedFrame(response.frame, options?.physicalToDip),
    };
  }

  async pasteVerified(
    target: LinuxX11PasteTarget | null | undefined,
    options?: { timeoutMs?: number },
  ): Promise<LinuxX11PasteVerificationResult> {
    const response = await this.sendWithRetry(
      {
        id: this.nextRequestId++,
        command: 'paste-verified',
        xid: target?.xid,
        pid: target?.pid,
        processName: target?.processName,
      },
      options?.timeoutMs ?? DEFAULT_PASTE_TIMEOUT_MS,
    );
    const rawOutcome = typeof response.outcome === 'string' ? response.outcome : '';
    const outcome: LinuxX11PasteOutcome = VALID_PASTE_OUTCOMES.has(rawOutcome as LinuxX11PasteOutcome)
      ? (rawOutcome as LinuxX11PasteOutcome)
      : response.ok
        ? 'command_issued'
        : 'failed';
    const shortcut: LinuxX11PasteShortcut | undefined =
      response.shortcut === 'ctrl+v' || response.shortcut === 'ctrl+shift+v'
        ? response.shortcut
        : undefined;
    return {
      ok: Boolean(response.ok) && outcome === 'command_issued',
      outcome,
      reason: typeof response.reason === 'string' && response.reason ? response.reason : undefined,
      commandIssued: response.commandIssued === true,
      ...(shortcut ? { shortcut } : {}),
      currentXid: typeof response.currentXid === 'string' && response.currentXid ? response.currentXid : undefined,
      currentPid: typeof response.currentPid === 'number' && response.currentPid > 0 ? response.currentPid : undefined,
      currentProcessName: typeof response.currentProcessName === 'string' && response.currentProcessName
        ? response.currentProcessName
        : undefined,
    };
  }

  async restoreFocus(
    target: LinuxX11PasteTarget | null | undefined,
    options?: { timeoutMs?: number },
  ): Promise<LinuxX11FocusRestoreResult> {
    if (!target?.xid && !target?.pid) {
      return { ok: false, reason: 'missing_target' };
    }
    const response = await this.sendWithRetry(
      {
        id: this.nextRequestId++,
        command: 'restore-focus',
        xid: target.xid,
        pid: target.pid,
      },
      options?.timeoutMs ?? DEFAULT_RESTORE_TIMEOUT_MS,
    );
    return {
      ok: Boolean(response.ok),
      reason: typeof response.reason === 'string' && response.reason ? response.reason : undefined,
      currentXid: typeof response.currentXid === 'string' && response.currentXid ? response.currentXid : undefined,
      currentPid: typeof response.currentPid === 'number' && response.currentPid > 0 ? response.currentPid : undefined,
    };
  }

  shutdown(): void {
    this.transport.stop();
  }

  private async sendWithRetry(
    payload: HelperRequestPayload,
    timeoutMs: number,
  ): Promise<HelperRawResponse> {
    try {
      return await this.transport.send(payload, timeoutMs);
    } catch (firstError) {
      // Never replay paste-verified after an ambiguous failure: a lost ACK
      // does not prove XTest paste keys were not issued.
      if (payload.command === 'paste-verified') throw firstError;
      if (this.transport.isAlive) throw firstError;
      const retryPayload = { ...payload, id: this.nextRequestId++ };
      return await this.transport.send(retryPayload, timeoutMs);
    }
  }
}

export type LinuxX11ClipboardPort = GuardedClipboardPort;
export type LinuxX11PasteGuardResult = GuardedPasteResult;

/**
 * Execute a guarded Linux X11 clipboard paste:
 * - Fails closed before touching the clipboard when text or target XID/PID is missing.
 * - Reuses the shared guarded clipboard paste critical section (snapshot -> write &
 *   read-back verify -> helper XGrabServer focus/modifier check + XTest Ctrl+V /
 *   Ctrl+Shift+V -> delayed restore on success or synchronous rollback on failure).
 */
export async function executeLinuxX11GuardedPaste<TSnapshot>(params: {
  text: string;
  target: LinuxX11PasteTarget | null;
  client: Pick<LinuxTextInsertionClient, 'pasteVerified'>;
  clipboard: LinuxX11ClipboardPort;
  captureSnapshot: () => TSnapshot | null;
  restoreSnapshotSync: (snapshot: TSnapshot, expectedTemporaryText: string) => void;
  scheduleSnapshotRestore: (snapshot: TSnapshot | null, expectedTemporaryText: string) => void;
}): Promise<LinuxX11PasteGuardResult> {
  if (!params.text) {
    return {
      ok: false,
      code: 'failed',
      message: 'There is no text to paste.',
      detail: 'empty_text',
    };
  }
  if (!params.target?.xid && !params.target?.pid) {
    return {
      ok: false,
      code: 'unavailable',
      message: 'Could not identify the target window for automatic input.',
      detail: 'missing_target',
    };
  }
  return executeGuardedClipboardPaste({
    text: params.text,
    target: params.target,
    pasteVerified: (target) => params.client.pasteVerified(target),
    clipboard: params.clipboard,
    captureSnapshot: params.captureSnapshot,
    restoreSnapshotSync: params.restoreSnapshotSync,
    scheduleSnapshotRestore: params.scheduleSnapshotRestore,
    defaultFailureDetail: 'linux_x11_paste_failed',
  });
}

export const linuxTextInsertionClient = new LinuxTextInsertionClient();
