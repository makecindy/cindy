import { BrowserWindow, ipcMain } from 'electron';

import type { LocalThemesResult, LocalThemeWriteRequest } from '../../shared/local-themes';
import {
  assertTrustedAppRendererEvent,
  isTrustedCindyRendererWindow,
} from '../security/trustedAppRenderer.js';
import { createLogger } from '../logger';
import { importExternalTheme } from './importer';
import { getLocalThemesDir, loadLocalThemes, loadLocalThemesSync } from './loader';
import { watchOmarchyTheme } from './omarchy';
import { removeInstalledTheme } from './packages';
import { openLocalThemesDir, writeLocalTheme } from './writer';
import { refreshAppearanceTheme } from '../appearance-settings-ipc';

const log = createLogger('local-themes/register');
let scanSeq = 0;
let lastBroadcast: { seq: number; payload: LocalThemesResult } | undefined;

async function loadAndBroadcastLocalThemes(check?: () => void): Promise<LocalThemesResult> {
  check?.();
  try { await refreshAppearanceTheme(check); }
  catch (error) { log.warn('Selected theme appearance could not be restored:', error); }
  check?.();
  const seq = ++scanSeq;
  const payload = await loadLocalThemes();
  if (payload.success) {
    if (lastBroadcast && seq < lastBroadcast.seq) return lastBroadcast.payload;
    check?.();
    lastBroadcast = { seq, payload };
    for (const window of BrowserWindow.getAllWindows()) {
      if (!isTrustedCindyRendererWindow(window)) continue;
      check?.();
      try {
        window.webContents.send('local-themes:changed', payload);
      } catch (error) {
        log.warn(`Failed to push local themes to window ${window.id}:`, error);
      }
    }
  }
  return payload;
}

export async function broadcastLocalThemes(check?: () => void): Promise<void> {
  await loadAndBroadcastLocalThemes(check);
}

export function startOmarchyThemeSync(): void {
  try {
    const watcher = watchOmarchyTheme(() => {
      log.info('Omarchy theme switched; pushing themes to windows');
      void broadcastLocalThemes();
    });
    if (!watcher) return;
    log.info('Watching Omarchy theme switches');
    watcher.on('error', (error) => log.error('Omarchy theme watcher failed:', error));
  } catch (error) {
    log.error('Omarchy theme watcher not started:', error);
  }
}

export function registerLocalThemesIpc(): void {
  scanSeq = 0;
  lastBroadcast = undefined;
  startOmarchyThemeSync();
  ipcMain.on('local-themes:list-sync', (event) => {
    event.returnValue = loadLocalThemesSync();
  });

  ipcMain.handle('local-themes:list', async () => loadAndBroadcastLocalThemes());
  ipcMain.handle('local-themes:write', async (_event, req: LocalThemeWriteRequest) => {
    const result = await writeLocalTheme(req);
    if (result.success) await broadcastLocalThemes();
    return result;
  });
  ipcMain.handle('local-themes:open-dir', async () => openLocalThemesDir());
  ipcMain.handle('local-themes:import', async (event) => {
    assertTrustedAppRendererEvent(event);
    const result = await importExternalTheme({
      parentWindow: BrowserWindow.fromWebContents(event.sender),
    });
    if (!result.canceled && result.written.length > 0) await broadcastLocalThemes();
    return result;
  });
  ipcMain.handle('local-themes:remove', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    const result = await removeInstalledTheme(id as string, getLocalThemesDir());
    if (result.success) await broadcastLocalThemes();
    return result;
  });
}
