import crypto from 'node:crypto';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import path from 'node:path';

import type { BrowserWindow, IpcMainInvokeEvent, SaveDialogOptions, SaveDialogReturnValue } from 'electron';

import { normalizeSuggestedMarkdownFileName } from '../shared/sessionMarkdownFileName.js';
import { isIpcError } from '../shared/ipc-errors.js';
import { createLogger } from './logger.js';
import { requireObject, requireString, throwIpcError } from './utils/ipcValidate.js';
import { renameWithTransientRetry } from './utils/renameWithTransientRetry.js';

const log = createLogger('session-markdown-save');

export const MAX_MARKDOWN_EXPORT_BYTES = 32 * 1024 * 1024;
const FORBIDDEN_PATH_FIELDS = ['filePath', 'path', 'targetPath', 'defaultPath'] as const;

export type SaveMarkdownFileResult =
  | { status: 'ok' }
  | { status: 'canceled' }
  | { status: 'aborted' };

export interface SaveMarkdownFileDeps {
  assertTrustedSender(event: IpcMainInvokeEvent): void;
  windowForSender(sender: IpcMainInvokeEvent['sender']): BrowserWindow | null;
  showSaveDialog(win: BrowserWindow, options: SaveDialogOptions): Promise<SaveDialogReturnValue>;
  ownerScopeKey(): string;
  isBoundaryPending(): boolean;
  sessionDbHandle(): unknown;
  isSessionAlive(sessionId: string): Promise<boolean>;
  writeFileAtomic?(
    targetPath: string,
    content: string,
    assertOwnerCurrent: () => void,
  ): Promise<void>;
}

async function defaultWriteMarkdownAtomic(
  targetPath: string,
  content: string,
  assertOwnerCurrent: () => void,
): Promise<void> {
  const existing = await fsp.lstat(targetPath, { bigint: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  });
  if (existing && !existing.isFile()) {
    throwIpcError('PRECONDITION_FAILED', 'Export target is not a regular file');
  }
  const existingMode =
    existing && process.platform !== 'win32' ? Number(existing.mode & 0o777n) : null;

  const tempPath = path.join(
    path.dirname(targetPath),
    `.cindy-md-export-${crypto.randomUUID()}.tmp`,
  );
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  let handle: fsp.FileHandle | null = null;
  let published = false;
  try {
    handle = await fsp.open(tempPath, flags, 0o600);
    await handle.writeFile(content, 'utf8');
    if (existingMode !== null && existingMode !== 0o600) {
      await handle.chmod(existingMode);
    }
    await handle.sync();
    await handle.close();
    handle = null;

    assertOwnerCurrent();
    await renameWithTransientRetry(tempPath, targetPath, {
      assertCurrent: assertOwnerCurrent,
    });
    published = true;
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    if (!published) {
      await fsp.unlink(tempPath).catch(() => undefined);
    }
  }
}

export async function saveMarkdownFileWithDialog(
  event: IpcMainInvokeEvent,
  payload: unknown,
  deps: SaveMarkdownFileDeps,
): Promise<SaveMarkdownFileResult> {
  deps.assertTrustedSender(event);

  const params = requireObject(payload, 'request');
  for (const forbiddenKey of FORBIDDEN_PATH_FIELDS) {
    if (forbiddenKey in params && params[forbiddenKey] !== undefined) {
      throwIpcError('INVALID_PARAMS', `Unexpected field: ${forbiddenKey}`);
    }
  }

  const sessionId = requireString(params.sessionId, 'sessionId');
  const content = params.content;
  if (typeof content !== 'string' || content.length === 0) {
    throwIpcError('INVALID_PARAMS', 'content must be a non-empty string');
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_MARKDOWN_EXPORT_BYTES) {
    throwIpcError('INVALID_PARAMS', 'content exceeds export size limit');
  }
  if (params.defaultFileName !== undefined && typeof params.defaultFileName !== 'string') {
    throwIpcError('INVALID_PARAMS', 'defaultFileName must be a string');
  }
  const safeDefaultFileName = normalizeSuggestedMarkdownFileName(params.defaultFileName);

  const initialOwnerScope = deps.ownerScopeKey();
  const initialDbHandle = deps.sessionDbHandle();
  const isOwnerCurrent = (): boolean =>
    !deps.isBoundaryPending() &&
    deps.ownerScopeKey() === initialOwnerScope &&
    deps.sessionDbHandle() === initialDbHandle;
  const assertOwnerCurrent = (): void => {
    if (!isOwnerCurrent()) {
      throwIpcError('PRECONDITION_FAILED', 'Owner changed during export');
    }
  };

  if (!isOwnerCurrent()) return { status: 'aborted' };
  if (!(await deps.isSessionAlive(sessionId))) {
    if (!isOwnerCurrent()) return { status: 'aborted' };
    throwIpcError('NOT_FOUND', 'Session not found');
  }
  if (!isOwnerCurrent()) return { status: 'aborted' };

  const win = deps.windowForSender(event.sender);
  if (!win || win.isDestroyed()) return { status: 'canceled' };

  const picked = await deps.showSaveDialog(win, {
    defaultPath: safeDefaultFileName,
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  });
  if (picked.canceled || !picked.filePath) return { status: 'canceled' };

  if (!isOwnerCurrent()) return { status: 'aborted' };
  if (!(await deps.isSessionAlive(sessionId))) {
    if (!isOwnerCurrent()) return { status: 'aborted' };
    throwIpcError('NOT_FOUND', 'Session not found');
  }
  if (!isOwnerCurrent()) return { status: 'aborted' };

  const writeAtomic = deps.writeFileAtomic ?? defaultWriteMarkdownAtomic;
  try {
    await writeAtomic(picked.filePath, content, assertOwnerCurrent);
    return { status: 'ok' };
  } catch (error) {
    if (!isOwnerCurrent()) return { status: 'aborted' };
    if (isIpcError(error)) throw error;
    log.warn('session markdown export write failed', {
      sessionRef: sessionId.slice(0, 8),
      code: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN',
    });
    throwIpcError('SHARE_EXPORT_FAILED', 'Failed to save Markdown file');
  }
}
