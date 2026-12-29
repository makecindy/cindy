import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron';

import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { TERMINAL_INVOKE, TERMINAL_PUSH } from './channels.js';
import {
  probeAvailableShells,
  type AvailableShell,
  type ShellId,
} from '../terminal/shellResolver.js';
import {
  type PtyManager,
  type PtyOwner,
  type CreateOptions,
  type CreateResult,
  type DataPayload,
  type ExitPayload,
} from '../terminal/ptyManager.js';
import { getDesktopHostTerminalService } from '../terminal/terminalService.desktop.js';
import {
  getDefaultShellPref,
  setDefaultShellPref,
} from '../terminal/terminalPrefsStore.js';
import { getMultiboxEnvForWorkingDir } from '../worktree/WorktreeManager.js';

const VALID_SHELL_PREFS: ReadonlySet<ShellId> = new Set<ShellId>([
  'auto',
  'zsh',
  'bash',
  'fish',
  'sh',
  'pwsh',
  'powershell',
  'cmd',
  'gitbash',
  'wsl',
]);

export interface TerminalHandlersOptions {
  getFallbackOwner?: () => WebContents | null;
}

export function registerTerminalHandlers(options?: TerminalHandlersOptions): PtyManager<PtyOwner> {
  const service = getDesktopHostTerminalService();
  service.bindUi({
    emitData: (target: WebContents, payload: DataPayload) => {
      if (!target.isDestroyed()) target.send(TERMINAL_PUSH.DATA, payload);
    },
    emitExit: (target: WebContents, payload: ExitPayload) => {
      if (!target.isDestroyed()) target.send(TERMINAL_PUSH.EXIT, payload);
    },
  }, options?.getFallbackOwner
    ? () => options.getFallbackOwner?.() ?? null
    : undefined);
  const manager = service.manager;

  ipcMain.handle(TERMINAL_INVOKE.CREATE, (event: IpcMainInvokeEvent, params: unknown) => {
    assertTrustedAppRendererEvent(event);
    const opts = parseCreateParams(params, event.sender);
    const multiboxEnv = getMultiboxEnvForWorkingDir(opts.cwd);
    const resolvedOpts: CreateOptions = {
      ...opts,
      shellPref: opts.shellPref === undefined ? getDefaultShellPref() : opts.shellPref,
      ...(multiboxEnv ? { env: { ...multiboxEnv, ...opts.env } } : {}),
    };
    try {
      const result = manager.create(resolvedOpts);
      return result satisfies CreateResult;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/ENOENT|not found|no such file/i.test(msg)) {
        throwIpcError('TERMINAL_SHELL_NOT_FOUND', `shell binary unavailable: ${msg}`);
      }
      throwIpcError('TERMINAL_SPAWN_FAILED', `failed to spawn pty: ${msg}`);
    }
  });

  ipcMain.handle(TERMINAL_INVOKE.WRITE, (event, idArg: unknown, dataArg: unknown) => {
    assertTrustedAppRendererEvent(event);
    const id = requireString(idArg, 'id');
    const data = requireString(dataArg, 'data');
    if (!manager.has(id)) throwIpcError('TERMINAL_NOT_FOUND', `pty session not found: ${id}`);
    manager.write(id, data);
  });

  ipcMain.handle(TERMINAL_INVOKE.RESIZE, (event, idArg: unknown, colsArg: unknown, rowsArg: unknown) => {
    assertTrustedAppRendererEvent(event);
    const id = requireString(idArg, 'id');
    const cols = requirePositiveInt(colsArg, 'cols');
    const rows = requirePositiveInt(rowsArg, 'rows');
    if (!manager.has(id)) throwIpcError('TERMINAL_NOT_FOUND', `pty session not found: ${id}`);
    manager.resize(id, cols, rows);
  });

  ipcMain.handle(TERMINAL_INVOKE.DISPOSE, (event, idArg: unknown) => {
    assertTrustedAppRendererEvent(event);
    const id = requireString(idArg, 'id');
    manager.dispose(id);
  });

  ipcMain.handle(TERMINAL_INVOKE.RESTART, (event, idArg: unknown) => {
    assertTrustedAppRendererEvent(event);
    const id = requireString(idArg, 'id');
    if (!manager.has(id)) throwIpcError('TERMINAL_NOT_FOUND', `pty session not found: ${id}`);
    try {
      const result = manager.restart(id, event.sender);
      return result satisfies CreateResult;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/still running/i.test(msg)) {
        throwIpcError('PRECONDITION_FAILED', 'cannot restart a session that has not exited');
      }
      if (/not found/i.test(msg)) {
        throwIpcError('TERMINAL_ALREADY_DISPOSED', `session already disposed: ${id}`);
      }
      throwIpcError('TERMINAL_SPAWN_FAILED', `restart failed: ${msg}`);
    }
  });

  ipcMain.handle(TERMINAL_INVOKE.READ, (event, idArg: unknown, cursorArg?: unknown, generationArg?: unknown) => {
    assertTrustedAppRendererEvent(event);
    const id = requireString(idArg, 'id');
    const cursor = cursorArg === undefined ? 0 : requireNonNegativeInt(cursorArg, 'cursor');
    const generation = generationArg === undefined ? undefined : requireString(generationArg, 'generation');
    if (!manager.has(id)) throwIpcError('TERMINAL_NOT_FOUND', `pty session not found: ${id}`);
    return manager.read(id, cursor, generation);
  });

  ipcMain.handle(TERMINAL_INVOKE.LIST_AVAILABLE_SHELLS, (event): AvailableShell[] => {
    assertTrustedAppRendererEvent(event);
    return probeAvailableShells();
  });

  ipcMain.handle(TERMINAL_INVOKE.GET_DEFAULT_SHELL_PREF, (event): ShellId => {
    assertTrustedAppRendererEvent(event);
    return getDefaultShellPref();
  });

  ipcMain.handle(TERMINAL_INVOKE.SET_DEFAULT_SHELL_PREF, (event, valueArg: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof valueArg !== 'string' || !VALID_SHELL_PREFS.has(valueArg as ShellId)) {
      throwIpcError('INVALID_PARAMS', `invalid shell pref: ${String(valueArg)}`);
    }
    setDefaultShellPref(valueArg as ShellId);
  });

  return manager;
}

function parseCreateParams(raw: unknown, owner: WebContents): CreateOptions {
  if (!raw || typeof raw !== 'object') {
    throwIpcError('INVALID_PARAMS', 'create params must be an object');
  }
  const obj = raw as Record<string, unknown>;
  const id = requireString(obj.id, 'id');
  const cwd = requireString(obj.cwd, 'cwd');
  const cols = optionalPositiveInt(obj.cols);
  const rows = optionalPositiveInt(obj.rows);
  const shellPref = optionalShellPref(obj.shellPref);
  return { id, cwd, cols, rows, shellPref, owner };
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throwIpcError('INVALID_PARAMS', `${name} must be a non-empty string`);
  }
  return value;
}

function requirePositiveInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || !Number.isInteger(value)) {
    throwIpcError('INVALID_PARAMS', `${name} must be a positive integer`);
  }
  return value;
}

function requireNonNegativeInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || !Number.isInteger(value)) {
    throwIpcError('INVALID_PARAMS', `${name} must be a non-negative integer`);
  }
  return value;
}

function optionalPositiveInt(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || !Number.isInteger(value)) {
    throwIpcError('INVALID_PARAMS', `optional number must be a positive integer if provided`);
  }
  return value;
}

function optionalShellPref(value: unknown): ShellId | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string' || !VALID_SHELL_PREFS.has(value as ShellId)) {
    throwIpcError('INVALID_PARAMS', `invalid shellPref: ${String(value)}`);
  }
  return value as ShellId;
}
