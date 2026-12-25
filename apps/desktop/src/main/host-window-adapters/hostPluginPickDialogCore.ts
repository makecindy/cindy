import fs from 'node:fs';
import path from 'node:path';
import { createIpcError } from '../../shared/ipc-errors.js';

export const HOST_PLUGIN_PICK_DIALOG_METHOD = 'plugin.pickDialog';

export interface HostPluginPickDialogRequest {
  readonly method: typeof HOST_PLUGIN_PICK_DIALOG_METHOD;
  readonly nonce: string;
  readonly documentId: string;
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly ghostName: string;
  readonly purpose: string | null;
  readonly fileAccess: boolean;
  readonly lane?: 'workspace';
}

export interface HostPluginPickDialogReply {
  readonly nonce: string;
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly documentId: string;
  readonly cancelled: boolean;
  readonly directory: string | null;
}

export interface HostPluginPickOwner {
  readonly ownerId: string;
  readonly ownerGeneration: number;
}

interface DialogOptions {
  title: string;
  message: string;
  properties: Array<'openDirectory' | 'createDirectory'>;
}

const NONCE_PATTERN = /^[0-9a-f-]{36}$/i;
const NONCE_HISTORY = 256;

function boundedText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max && !value.includes('\0');
}

function isGeneration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isSelectedDirectory(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('\0') && path.isAbsolute(value);
}

export function isHostPluginPickDialogRequest(value: unknown): value is HostPluginPickDialogRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  return c.method === HOST_PLUGIN_PICK_DIALOG_METHOD && typeof c.nonce === 'string' && NONCE_PATTERN.test(c.nonce)
    && boundedText(c.documentId, 200) && boundedText(c.ownerId, 200) && isGeneration(c.ownerGeneration)
    && boundedText(c.ghostName, 200) && (c.purpose === null || boundedText(c.purpose, 200))
    && typeof c.fileAccess === 'boolean' && (c.lane === undefined || (c.lane === 'workspace' && c.fileAccess === false));
}

export function isHostPluginPickDialogReply(value: unknown): value is HostPluginPickDialogReply {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  if (typeof c.nonce !== 'string' || !NONCE_PATTERN.test(c.nonce) || !boundedText(c.ownerId, 200)
    || !isGeneration(c.ownerGeneration) || !boundedText(c.documentId, 200) || typeof c.cancelled !== 'boolean') return false;
  return c.cancelled ? c.directory === null : isSelectedDirectory(c.directory);
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function createHostPluginPickDialog<TWindow>(deps: {
  readOwner(): HostPluginPickOwner | null;
  isBoundaryPending(): boolean;
  findDocumentWindow(documentId: string): { window: TWindow; signal: AbortSignal } | undefined;
  isMainWindow(window: TWindow): boolean;
  dialogText(input: { fileAccess: boolean; lane?: 'workspace' }): { title: string; message: string };
  showOpenDialog(window: TWindow, options: DialogOptions): Promise<{ canceled: boolean; filePaths: string[] }>;
  realpath?(target: string): Promise<string>;
}) {
  const used = new Set<string>();
  let open = false;

  return async function handlePlatformRequest(
    raw: unknown,
    owner: HostPluginPickOwner,
    signal: AbortSignal,
  ): Promise<HostPluginPickDialogReply> {
    signal.throwIfAborted();
    if (!isHostPluginPickDialogRequest(raw)) throw createIpcError('INVALID_PARAMS', 'Invalid plugin directory picker request');
    if (used.has(raw.nonce)) throw createIpcError('PERMISSION_DENIED', 'Plugin directory picker request already used');
    used.add(raw.nonce);
    if (used.size > NONCE_HISTORY) used.delete(used.values().next().value!);
    const assertOwner = () => {
      const current = deps.readOwner();
      if (deps.isBoundaryPending() || raw.ownerId !== owner.ownerId || raw.ownerGeneration !== owner.ownerGeneration
        || current?.ownerId !== owner.ownerId || current.ownerGeneration !== owner.ownerGeneration) {
        throw createIpcError('OWNER_CHANGED', 'Plugin directory picker owner changed');
      }
    };
    assertOwner();
    const found = deps.findDocumentWindow(raw.documentId);
    if (!found || found.signal.aborted || !deps.isMainWindow(found.window)) {
      throw createIpcError('PERMISSION_DENIED', 'Original main window unavailable');
    }
    const assertWindow = () => {
      signal.throwIfAborted();
      found.signal.throwIfAborted();
      assertOwner();
      if (deps.findDocumentWindow(raw.documentId)?.window !== found.window || !deps.isMainWindow(found.window)) {
        throw createIpcError('PERMISSION_DENIED', 'Original main window retired');
      }
    };
    if (open) throw createIpcError('PRECONDITION_FAILED', 'Plugin directory picker already open');
    open = true;
    const text = deps.dialogText({ fileAccess: raw.fileAccess, ...(raw.lane ? { lane: raw.lane } : {}) });
    const message = text.message.replaceAll('{{name}}', () => raw.ghostName);
    const dialog = Promise.resolve().then(() => deps.showOpenDialog(found.window, {
      title: text.title,
      message: raw.purpose ? `${message}\n${raw.purpose}` : message,
      properties: ['openDirectory', 'createDirectory'],
    }));
    void dialog.then(() => { open = false; }, () => { open = false; });
    const picked = await untilAborted(dialog, AbortSignal.any([signal, found.signal]));
    assertWindow();
    const reply = { nonce: raw.nonce, ownerId: owner.ownerId, ownerGeneration: owner.ownerGeneration, documentId: raw.documentId };
    if (picked.canceled || picked.filePaths.length === 0) return { ...reply, cancelled: true, directory: null };
    const directory = await (deps.realpath ?? fs.promises.realpath)(picked.filePaths[0]!);
    assertWindow();
    if (!isSelectedDirectory(directory)) throw createIpcError('INVALID_PARAMS', 'Invalid selected plugin directory');
    return { ...reply, cancelled: false, directory };
  };
}
