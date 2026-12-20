import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { throwIpcError } from '../utils/ipcValidate.js';

export const CARD_MAIL_INLINE_IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp'] as const;
export const CARD_MAIL_ATTACHMENT_MAX_BYTES = 16 * 1024 * 1024;

export interface CardMailFileSelection {
  readonly document: string;
  readonly file: string;
  readonly dev: string;
  readonly ino: string;
  readonly ctime: string;
  readonly size: string;
}

export interface CardMailAttachmentDialog {
  showOpenDialog(
    original: BrowserWindow,
    options: Electron.OpenDialogOptions,
  ): Promise<Electron.OpenDialogReturnValue>;
}

export function isAllowedCardMailInlineExtension(filePath: string): boolean {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return (CARD_MAIL_INLINE_IMAGE_EXTENSIONS as readonly string[]).includes(ext);
}

export async function pickCardMailAttachmentFile(
  document: string,
  window: BrowserWindow,
  inline: boolean,
  assertDocument: () => void,
  dialog: CardMailAttachmentDialog,
): Promise<CardMailFileSelection | null> {
  const current = () => {
    assertDocument();
    if (!document || window.isDestroyed() || window.webContents.isDestroyed()) {
      throwIpcError('PERMISSION_DENIED', 'Original mail attachment window unavailable');
    }
  };
  current();
  const frame = window.webContents.mainFrame;
  const result = await dialog.showOpenDialog(window, {
    properties: ['openFile'],
    ...(inline ? { filters: [{ name: 'Images', extensions: [...CARD_MAIL_INLINE_IMAGE_EXTENSIONS] }] } : {}),
  });
  current();
  if (frame.detached || window.webContents.mainFrame !== frame) {
    throwIpcError('PERMISSION_DENIED', 'Original mail attachment document changed');
  }
  if (result.canceled || !result.filePaths.length) return null;
  const selected = result.filePaths[0];
  if (
    result.filePaths.length !== 1
    || typeof selected !== 'string'
    || !path.isAbsolute(selected)
    || selected.includes('\0')
  ) {
    throwIpcError('INVALID_PARAMS', 'Expected one local attachment file');
  }
  if (inline && !isAllowedCardMailInlineExtension(selected)) {
    throwIpcError('INVALID_PARAMS', 'Expected an image attachment file');
  }
  let original: ReturnType<typeof lstatSync>;
  let file: string;
  let stat: ReturnType<typeof lstatSync>;
  try {
    original = lstatSync(selected, { bigint: true });
    file = realpathSync.native(selected);
    stat = lstatSync(file, { bigint: true });
  } catch {
    throwIpcError('INVALID_PARAMS', 'Selected attachment file is unavailable');
  }
  if (
    original.isSymbolicLink()
    || !original.isFile()
    || !stat.isFile()
    || !stat.ino
    || original.dev !== stat.dev
    || original.ino !== stat.ino
    || stat.size > BigInt(CARD_MAIL_ATTACHMENT_MAX_BYTES)
  ) {
    throwIpcError('INVALID_PARAMS', 'Expected an original regular attachment file within size limit');
  }
  if (inline && !isAllowedCardMailInlineExtension(file)) {
    throwIpcError('INVALID_PARAMS', 'Expected an image attachment file');
  }
  return Object.freeze({
    document,
    file,
    dev: String(stat.dev),
    ino: String(stat.ino),
    ctime: String(stat.ctimeNs),
    size: String(stat.size),
  });
}
