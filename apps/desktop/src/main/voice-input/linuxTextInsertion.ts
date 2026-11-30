import { app, type Rectangle } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';

import { createLogger } from '../logger.js';
import { normalizeFocusedWindowFrame } from './overlayPlacement.js';

const log = createLogger('voice-input-linux-insertion');

const DEFAULT_START_TIMEOUT_MS = 4000;
const DEFAULT_CAPTURE_TIMEOUT_MS = 1200;
const DEFAULT_INSERT_TIMEOUT_MS = 6000;
const DEFAULT_RESTORE_TIMEOUT_MS = 1500;
const SCRIPT_NAME = 'linux-x11-text-insertion.py';

export type LinuxX11PasteTarget = {
  processName: string;
  bundleId: string;
  pid?: number;
  /** X11 Window ID (XID) serialized as decimal string. */
  xid?: string;
};

export type LinuxX11A11ySnapshot = {
  verified: boolean;
  isPassword: boolean;
  roleName?: string;
  reason?: string;
};

export type LinuxX11CapturedOverlayTarget = {
  target: LinuxX11PasteTarget;
  a11y: LinuxX11A11ySnapshot;
  /** Physical screen coordinates returned by X11 (converted to DIP by caller). */
  frame: Rectangle | null;
};

export type LinuxX11InsertOutcome =
  | 'inserted'
  | 'target_changed'
  | 'password_field'
  | 'unverified_focus'
  | 'modifiers_held'
  | 'failed';

export type LinuxX11InsertVerificationResult = {
  ok: boolean;
  outcome: LinuxX11InsertOutcome;
  reason?: string;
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
  | { id: number; command: 'insert-verified'; xid?: string; pid?: number; processName?: string; text: string }
  | { id: number; command: 'restore-focus'; xid?: string; pid?: number };

type HelperRawResponse = {
  id?: number;
  event?: string;
  ok?: boolean;
  reason?: string;
  outcome?: string;
  target?: {
    processName?: string;
    pid?: number;
    xid?: string;
  };
  a11y?: {
    verified?: boolean;
    isPassword?: boolean;
    roleName?: string;
    reason?: string;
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

class PythonLinuxX11HelperTransport implements LinuxX11HelperTransport {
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

  constructor(private readonly scriptPath: () => string = () => resolveLinuxTextInsertionHelperPath()) {}

  get isAlive(): boolean {
    return Boolean(this.child && !this.child.killed && this.child.exitCode === null);
  }

  async start(): Promise<void> {
    if (this.isAlive && !this.startPromise) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn('/usr/bin/python3', ['-I', '-u', this.scriptPath()], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: process.env,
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
    return this.startPromise;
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
        if (!child.killed && child.exitCode === null) {
          child.kill('SIGTERM');
          const killTimer = setTimeout(() => {
            try {
              if (!child.killed && child.exitCode === null) child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }, 1500);
          killTimer.unref();
        }
      } catch {
        // ignore
      }
    }
  }
}

const VALID_INSERT_OUTCOMES = new Set<LinuxX11InsertOutcome>([
  'inserted',
  'target_changed',
  'password_field',
  'unverified_focus',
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
    if (!processName && !pid && !xid) return null;
    return {
      target: {
        processName: processName || (pid ? `pid:${pid}` : 'unknown'),
        bundleId: processName,
        pid,
        xid,
      },
      a11y: {
        verified: response.a11y?.verified === true,
        isPassword: response.a11y?.isPassword === true,
        roleName: typeof response.a11y?.roleName === 'string' && response.a11y.roleName.trim()
          ? response.a11y.roleName.trim()
          : undefined,
        reason: typeof response.a11y?.reason === 'string' && response.a11y.reason.trim()
          ? response.a11y.reason.trim()
          : undefined,
      },
      frame: normalizeLinuxFocusedFrame(response.frame, options?.physicalToDip),
    };
  }

  async insertVerified(
    target: LinuxX11PasteTarget | null | undefined,
    text: string,
    options?: { timeoutMs?: number },
  ): Promise<LinuxX11InsertVerificationResult> {
    const response = await this.sendWithRetry(
      {
        id: this.nextRequestId++,
        command: 'insert-verified',
        xid: target?.xid,
        pid: target?.pid,
        processName: target?.processName,
        text,
      },
      options?.timeoutMs ?? DEFAULT_INSERT_TIMEOUT_MS,
    );
    const rawOutcome = typeof response.outcome === 'string' ? response.outcome : '';
    const outcome: LinuxX11InsertOutcome = VALID_INSERT_OUTCOMES.has(rawOutcome as LinuxX11InsertOutcome)
      ? (rawOutcome as LinuxX11InsertOutcome)
      : response.ok
        ? 'inserted'
        : 'failed';
    return {
      ok: Boolean(response.ok) && outcome === 'inserted',
      outcome,
      reason: typeof response.reason === 'string' && response.reason ? response.reason : undefined,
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
      // Never replay insert-verified after an ambiguous failure: a lost ACK
      // does not prove keystrokes were not injected.
      if (payload.command === 'insert-verified') throw firstError;
      if (this.transport.isAlive) throw firstError;
      const retryPayload = { ...payload, id: this.nextRequestId++ };
      return await this.transport.send(retryPayload, timeoutMs);
    }
  }
}

export type LinuxX11InsertGuardResult =
  | { ok: true; currentProcessName?: string }
  | { ok: false; code: 'unavailable' | 'failed'; message: string; detail: string };

/**
 * Execute zero-clipboard Linux X11 verified text insertion:
 * - Never reads or writes the system clipboard.
 * - Fails closed when target is missing, focus shifted, AT-SPI2 cannot verify
 *   the focused element, a password field is focused, or modifiers are held.
 */
export async function executeLinuxX11GuardedInsertion(params: {
  text: string;
  target: LinuxX11PasteTarget | null;
  client: Pick<LinuxTextInsertionClient, 'insertVerified'>;
}): Promise<LinuxX11InsertGuardResult> {
  const { text, target, client } = params;
  if (!text) {
    return {
      ok: false,
      code: 'failed',
      message: 'There is no text to insert.',
      detail: 'empty_text',
    };
  }
  if (!target?.xid && !target?.pid) {
    return {
      ok: false,
      code: 'unavailable',
      message: 'Could not identify the target window for automatic input.',
      detail: 'missing_target',
    };
  }

  let result: LinuxX11InsertVerificationResult;
  try {
    result = await client.insertVerified(target, text);
  } catch (error) {
    return {
      ok: false,
      code: 'failed',
      message: 'Could not insert text into the current app.',
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  if (result.ok && result.outcome === 'inserted') {
    return { ok: true, currentProcessName: result.currentProcessName };
  }

  switch (result.outcome) {
    case 'password_field':
      return {
        ok: false,
        code: 'unavailable',
        message: 'Automatic input is disabled in password fields.',
        detail: result.reason || 'password_field_focused',
      };
    case 'unverified_focus':
      return {
        ok: false,
        code: 'unavailable',
        message: 'Could not verify the focused input field via accessibility.',
        detail: result.reason || 'atspi_unverified',
      };
    case 'target_changed':
      return {
        ok: false,
        code: 'unavailable',
        message: 'The target window changed before automatic input completed.',
        detail: result.reason || 'target_changed',
      };
    case 'modifiers_held':
      return {
        ok: false,
        code: 'unavailable',
        message: 'Release held modifier keys before automatic input.',
        detail: result.reason || 'physical_modifiers_held',
      };
    default:
      return {
        ok: false,
        code: 'failed',
        message: 'Could not insert text into the current app.',
        detail: result.reason || 'linux_x11_insert_failed',
      };
  }
}

export const linuxTextInsertionClient = new LinuxTextInsertionClient();
