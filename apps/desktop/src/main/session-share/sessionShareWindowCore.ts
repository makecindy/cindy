import path from 'node:path';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { assertProjectRoot, captureProjectRoot, type ProjectRootIdentity } from '@cindy/maker-core/project-root-identity';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { createIpcError } from '../../shared/ipc-errors.js';
import { PICKER_GRANT_TTL_MS } from '../maker-ipc/writableDirectoryPickerGrant.js';
import { SHARE_FILE_EXT, SHARE_FILE_EXTENSIONS } from './xdtshareFormat.pure.js';

type Document = { id: string; signal: AbortSignal };
type OpenDialog = { showOpenDialog(original: BrowserWindow, options: Electron.OpenDialogOptions): Promise<Electron.OpenDialogReturnValue> };
type SaveDialog = { showSaveDialog(original: BrowserWindow, options: Electron.SaveDialogOptions): Promise<Electron.SaveDialogReturnValue> };
type WindowServices = {
  window(event: IpcMainInvokeEvent): BrowserWindow | null;
  owner(): string | null;
  dialog: OpenDialog & SaveDialog;
  fileTypeName: string;
  now?(): number;
};

export interface ShareFileSelection {
  document: string;
  file: string;
  dev: string;
  ino: string;
  ctime: string;
  size: string;
}

export interface ShareSaveSelection {
  document: string;
  file: string;
  dev: string;
  ino: string;
}

export interface ShareDirectorySelection {
  document: string;
  path: string;
  dev: string;
  ino: string;
  canonical: string;
  ancestors: string[];
}

type Sender = IpcMainInvokeEvent['sender'];
type DirectoryPick = { path: string; root: ProjectRootIdentity; dev: string; ino: string; expires: number };
type DraftWindow = {
  sender: Sender;
  frame: IpcMainInvokeEvent['senderFrame'];
  document: string;
  signal: AbortSignal;
  owner: string;
  pick?: DirectoryPick;
};

const MAX_DRAFT_WINDOWS = 64;
const draftWindows = new Map<string, DraftWindow>();

const WINDOW_CHANNELS = new Set(['local-db:session-share:inspect', 'local-db:session-share:commit', 'local-db:session-share:export']);

let services: WindowServices | undefined;
export function installSessionShareWindow(input: WindowServices) {
  services = input;
  draftWindows.clear();
}

function now() {
  return services?.now?.() ?? Date.now();
}

function rememberDraft(draftId: string, event: IpcMainInvokeEvent, document: Document, owner: string) {
  for (const [id, entry] of draftWindows) if (entry.signal.aborted) draftWindows.delete(id);
  draftWindows.delete(draftId);
  if (draftWindows.size >= MAX_DRAFT_WINDOWS) draftWindows.delete(draftWindows.keys().next().value!);
  draftWindows.set(draftId, { sender: event.sender, frame: event.senderFrame, document: document.id, signal: document.signal, owner });
}

function sameWindow(entry: DraftWindow, sender: Sender) {
  const frame = entry.frame;
  return !entry.signal.aborted && entry.sender === sender && !sender.isDestroyed() && !!frame && !frame.detached &&
    !frame.isDestroyed() && sender.mainFrame === frame && services?.owner() === entry.owner;
}

export async function pickSessionShareDirectory(event: IpcMainInvokeEvent, document: Document | undefined,
  draftId: unknown, defaultPath?: unknown): Promise<{ success: true; path: string | null }> {
  if (typeof draftId !== 'string' || !draftId || draftId.length > 128 ||
      (defaultPath !== undefined && (typeof defaultPath !== 'string' || !path.isAbsolute(defaultPath)))) invalid();
  if (!document) deny();
  const { native, window, check } = captureWindow(event, document);
  const entry = draftWindows.get(draftId) ?? deny();
  const owned = () => {
    check();
    if (draftWindows.get(draftId) !== entry || entry.document !== document.id || !sameWindow(entry, event.sender)) deny();
  };
  owned();
  const result = await native.dialog.showOpenDialog(window, {
    properties: ['openDirectory', 'createDirectory'],
    ...(defaultPath ? { defaultPath } : {}),
  });
  owned();
  if (result.canceled || !result.filePaths.length) return { success: true, path: null };
  const selected = result.filePaths[0]!;
  if (result.filePaths.length !== 1 || !path.isAbsolute(selected)) invalid();
  const root = await captureProjectRoot(await realpath(selected)).catch(() => null) ?? changedDirectory();
  owned();
  const stat = statSync(root.canonical, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory()) changedDirectory();
  entry.pick = { path: path.resolve(selected), root, dev: String(stat.dev), ino: String(stat.ino), expires: now() + PICKER_GRANT_TTL_MS };
  return { success: true, path: selected };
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

async function pickShareTarget(document: string, window: BrowserWindow, check: () => void, dialog: SaveDialog,
  fileTypeName: string, fileName: string): Promise<ShareSaveSelection | null> {
  const result = await dialog.showSaveDialog(window, { defaultPath: fileName,
    filters: [{ name: fileTypeName, extensions: [SHARE_FILE_EXT.slice(1)] }] });
  check();
  if (result.canceled || !result.filePath) return null;
  if (!path.isAbsolute(result.filePath)) invalid();
  const directory = realpathSync.native(path.dirname(result.filePath));
  const stat = statSync(directory, { bigint: true });
  if (!stat.isDirectory()) invalid();
  return { document, file: path.join(directory, path.basename(result.filePath)), dev: String(stat.dev), ino: String(stat.ino) };
}

function changedDirectory(): never {
  throw createIpcError('WRITABLE_DIRECTORY_TARGET_CHANGED', 'Choose the working directory again');
}

async function authorizedDirectory(event: IpcMainInvokeEvent, document: string, draftId: string, directory: string,
  check: () => void): Promise<ShareDirectorySelection> {
  if (!path.isAbsolute(directory) || directory.trim() !== directory) invalid();
  const entry = draftWindows.get(draftId);
  const pick = entry?.pick;
  if (!entry || !pick || entry.document !== document || !sameWindow(entry, event.sender) || pick.expires <= now() ||
      pick.path !== path.resolve(directory))
    throw createIpcError('WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED', 'Choose the working directory again');
  const verify = async () => {
    if (await realpath(directory).catch(() => null) !== pick.root.canonical) changedDirectory();
    await assertProjectRoot(pick.root).catch(changedDirectory);
    const stat = statSync(pick.root.canonical, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isDirectory() || String(stat.dev) !== pick.dev || String(stat.ino) !== pick.ino) changedDirectory();
  };
  await verify();
  check();
  if (entry.pick !== pick || !sameWindow(entry, event.sender)) changedDirectory();
  return { document, path: directory, dev: pick.dev, ino: pick.ino, canonical: pick.root.canonical, ancestors: [...pick.root.ancestors] };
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
    const draftId = (result as { draftId?: unknown } | null)?.draftId;
    if (typeof draftId === 'string' && draftId) rememberDraft(draftId, event, document, native.owner()!);
    return result;
  }
  if (channel === 'local-db:session-share:export') {
    const { sessionId, password, excludeMedia } = input;
    if (typeof sessionId !== 'string' || !sessionId || (password != null && typeof password !== 'string') ||
        (excludeMedia !== undefined && typeof excludeMedia !== 'boolean')) invalid();
    const { ticket, fileName } = await call({ start: true, sessionId }) as { ticket: string; fileName: string };
    check();
    const target = await pickShareTarget(document.id, window, check, native.dialog, native.fileTypeName, fileName);
    if (!target) return { status: 'canceled' };
    return call({ ticket, target, ...(password ? { password } : {}), ...(excludeMedia ? { excludeMedia } : {}) });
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
