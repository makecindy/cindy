import path from 'node:path';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { createIpcError } from '../../shared/ipc-errors.js';
import { isWritableDirectoryGrantErrorCode } from '../../shared/writableDirectoryGrantError.js';
import { consumeWritableDirectoryPickerGrants } from '../maker-ipc/writableDirectoryPickerGrant.js';
import { SHARE_FILE_EXTENSIONS } from './xdtshareFormat.pure.js';

type Document = { id: string; signal: AbortSignal };
type OpenDialog = { showOpenDialog(original: BrowserWindow, options: Electron.OpenDialogOptions): Promise<Electron.OpenDialogReturnValue> };
type WindowServices = {
  window(event: IpcMainInvokeEvent): BrowserWindow | null;
  owner(): string | null;
  dialog: OpenDialog;
  fileTypeName: string;
};

export interface ShareFileSelection {
  document: string;
  file: string;
  dev: string;
  ino: string;
  ctime: string;
  size: string;
}

export interface ShareDirectorySelection {
  document: string;
  path: string;
  dev: string;
  ino: string;
}

const WINDOW_CHANNELS = new Set(['local-db:session-share:inspect', 'local-db:session-share:commit']);

let services: WindowServices | undefined;
export function installSessionShareWindow(input: WindowServices) {
  services = input;
}

export function isSessionShareWindowChannel(channel: string) {
  return WINDOW_CHANNELS.has(channel);
}

function deny(): never {
  throw createIpcError('PERMISSION_DENIED', 'Original import window required');
}

function invalid(): never {
  throw createIpcError('INVALID_PARAMS', 'Invalid share import request');
}

function captureWindow(event: IpcMainInvokeEvent, document: Document) {
  const native = services ?? deny();
  const frame = event.senderFrame;
  const owner = native.owner();
  const window = native.window(event) ?? deny();
  const check = () => {
    if (!owner || native.owner() !== owner || !frame || frame.detached || frame.isDestroyed() || frame.parent ||
        document.signal.aborted || window.isDestroyed() || window.webContents !== event.sender ||
        event.sender.isDestroyed() || frame !== event.sender.mainFrame || window !== native.window(event)) deny();
  };
  check();
  return { native, window, check };
}

function request(args: readonly unknown[]): Record<string, unknown> {
  if (args.length > 1) invalid();
  const value = args[0] ?? {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

export async function pickShareFile(document: string, window: BrowserWindow, check: () => void, dialog: OpenDialog,
  fileTypeName: string, suggested?: string): Promise<ShareFileSelection | null> {
  check();
  const frame = window.webContents.mainFrame;
  const result = await dialog.showOpenDialog(window, {
    properties: ['openFile'],
    filters: [{ name: fileTypeName, extensions: SHARE_FILE_EXTENSIONS.map(ext => ext.slice(1)) }],
    ...(suggested ? { defaultPath: suggested } : {}),
  });
  check();
  if (frame.detached || window.webContents.mainFrame !== frame) deny();
  if (result.canceled || !result.filePaths.length) return null;
  const chosen = result.filePaths[0]!;
  if (result.filePaths.length !== 1 || !path.isAbsolute(chosen)) invalid();
  const original = lstatSync(chosen, { bigint: true });
  const file = realpathSync.native(chosen);
  const stat = lstatSync(file, { bigint: true });
  if (!original.isFile() || !stat.isFile() || !stat.ino || original.dev !== stat.dev || original.ino !== stat.ino) invalid();
  return { document, file, dev: String(stat.dev), ino: String(stat.ino), ctime: String(stat.ctimeNs), size: String(stat.size) };
}

async function authorizedDirectory(event: IpcMainInvokeEvent, document: string, draftId: string, directory: string,
  check: () => void): Promise<ShareDirectorySelection> {
  if (!path.isAbsolute(directory) || directory.trim() !== directory) invalid();
  try {
    await consumeWritableDirectoryPickerGrants({ scopeId: draftId, senderId: event.sender.id, requestedDirs: [directory], previousDirs: [], checkOnly: true });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (isWritableDirectoryGrantErrorCode(code)) throw createIpcError(code, 'Choose the working directory again');
    throw error;
  }
  check();
  const stat = statSync(directory, { bigint: true });
  if (!stat.isDirectory() || !stat.ino) throw createIpcError('WRITABLE_DIRECTORY_UNAVAILABLE', 'Working directory unavailable');
  return { document, path: directory, dev: String(stat.dev), ino: String(stat.ino) };
}

export async function invokeSessionShareImport(event: IpcMainInvokeEvent, document: Document,
  channel: string, args: readonly unknown[], call: (body: unknown) => Promise<unknown>): Promise<unknown> {
  const { native, window, check } = captureWindow(event, document);
  const input = request(args);
  if (channel === 'local-db:session-share:inspect') {
    const suggested = input.filePath;
    if (Object.keys(input).some(key => key !== 'filePath') ||
        (suggested !== undefined && (typeof suggested !== 'string' || !path.isAbsolute(suggested)))) invalid();
    const { ticket } = await call({ start: true }) as { ticket: string };
    check();
    const selected = await pickShareFile(document.id, window, check, native.dialog, native.fileTypeName, suggested);
    check();
    if (!selected) return { status: 'canceled' };
    const result = await call({ ticket, selected });
    check();
    return result;
  }
  if (channel !== 'local-db:session-share:commit') deny();
  const { draftId, workingDir, draftPrefs, overwrite, useWorktree } = input;
  if (typeof draftId !== 'string' || !draftId || (workingDir != null && typeof workingDir !== 'string') ||
      (overwrite !== undefined && typeof overwrite !== 'boolean') || (useWorktree !== undefined && typeof useWorktree !== 'boolean') ||
      (draftPrefs != null && (typeof draftPrefs !== 'object' || Array.isArray(draftPrefs)))) invalid();
  const directory = workingDir ? await authorizedDirectory(event, document.id, draftId, workingDir, check) : undefined;
  check();
  const result = await call({
    draftId, ...(workingDir != null ? { workingDir } : {}), ...(draftPrefs != null ? { draftPrefs } : {}),
    ...(overwrite !== undefined ? { overwrite } : {}), ...(useWorktree !== undefined ? { useWorktree } : {}),
    ...(directory ? { directory } : {}),
  });
  check();
  return result;
}
