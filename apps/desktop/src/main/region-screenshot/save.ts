import { app, dialog, type NativeImage } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';

import { createLogger } from '../logger';
import { t } from '../i18n.desktop';
import type { RegionRecordingFormat } from '../../shared/regionCapture';
import { encodeScreenshotImage } from './encodeImage';

const log = createLogger('region-screenshot:save');

let lastDirectory: string | null = null;

const pad = (value: number) => String(value).padStart(2, '0');

function defaultFileName(now = new Date()): string {
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
    now.getHours(),
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${t('regionScreenshot.saveFileName')} ${stamp}.png`;
}

export async function saveScreenshotImage(image: NativeImage): Promise<boolean> {
  const directory = lastDirectory ?? app.getPath('pictures');
  const result = await dialog.showSaveDialog({
    defaultPath: path.join(directory, defaultFileName()),
    filters: [
      { name: 'PNG', extensions: ['png'] },
      { name: 'JPEG', extensions: ['jpg', 'jpeg'] },
    ],
  });
  if (result.canceled || !result.filePath) return false;
  const extension = path.extname(result.filePath).toLowerCase();
  const isJpeg = extension === '.jpg' || extension === '.jpeg';
  const filePath = extension ? result.filePath : `${result.filePath}.png`;
  try {
    await fs.writeFile(filePath, await encodeScreenshotImage(image, isJpeg));
    lastDirectory = path.dirname(filePath);
    return true;
  } catch (error) {
    log.warn('screenshot save failed', { error });
    void dialog.showMessageBox({
      type: 'error',
      message: t('regionScreenshot.saveFailed'),
      detail: error instanceof Error ? error.message : String(error),
      noLink: true,
    });
    return false;
  }
}

export async function saveRegionRecording(bytes: Uint8Array, format: RegionRecordingFormat, isCurrent: () => boolean = () => true): Promise<boolean> {
  if (!isCurrent()) return false;
  const result = await dialog.showSaveDialog({
    defaultPath: path.join(lastDirectory ?? app.getPath('videos'), `${t(`regionScreenshot.live.${format === 'gif' ? 'gif' : 'video'}`)} ${Date.now()}.${format}`),
    filters: [{ name: format === 'gif' ? 'GIF' : 'MP4', extensions: [format] }],
  });
  if (result.canceled || !result.filePath || !isCurrent()) return false;
  const filePath = result.filePath.toLowerCase().endsWith(`.${format}`) ? result.filePath : `${result.filePath}.${format}`;
  try {
    if (filePath === result.filePath) {
      await fs.writeFile(filePath, bytes);
    } else {
      await fs.writeFile(filePath, bytes, { flag: 'wx' });
    }
    lastDirectory = path.dirname(filePath);
    return true;
  } catch (error) {
    const pathOccupied = filePath !== result.filePath && (error as NodeJS.ErrnoException | null)?.code === 'EEXIST';
    void dialog.showMessageBox({
      type: 'error',
      message: t(pathOccupied ? 'projectSettings.pathOccupied' : 'regionScreenshot.saveFailed'),
      noLink: true,
    });
    return false;
  }
}
