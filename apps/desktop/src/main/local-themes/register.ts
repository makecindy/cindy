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
const MAX_SYNC_REREADS = 2;
let scanSeq = 0;
let syncSeq = 0;
let lastSync: { seq: number; payload: LocalThemesResult } | undefined;
let lastBroadcast: { seq: number; sentSeq: number; payload: LocalThemesResult } | undefined;
let visibleDiagnosticFiles: Set<string> | undefined;
let catchUpScheduled = false;
let catchUpTimer: ReturnType<typeof setTimeout> | undefined;

function sameLocalThemesResult(left: LocalThemesResult, right: LocalThemesResult): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function matchesSyncReadAfterBroadcast(payload: LocalThemesResult): boolean {
  if (!lastSync || !lastBroadcast || lastSync.seq < lastBroadcast.sentSeq) return false;
  const known = new Set(lastBroadcast.payload.diagnostics.map(({ file }) => file));
  return payload.diagnostics.every(({ file }) => known.has(file))
    && sameLocalThemesResult(payload, lastSync.payload);
}

function rememberReadDiagnostics(diagnosticFiles: Set<string>): void {
  if (!visibleDiagnosticFiles) {
    visibleDiagnosticFiles = diagnosticFiles;
    return;
  }
  for (const file of visibleDiagnosticFiles) {
    if (!diagnosticFiles.has(file)) visibleDiagnosticFiles.delete(file);
  }
}

function scheduleCatchUp(): void {
  if (catchUpScheduled) return;
  catchUpScheduled = true;
  catchUpTimer = setTimeout(() => {
    catchUpTimer = undefined;
    catchUpScheduled = false;
    void loadAndBroadcastLocalThemes(true)
      .then((payload) => {
        if (!payload.success) log.warn('Local themes catch-up scan failed:', payload.error);
      })
      .catch((error) => {
        log.warn('Local themes catch-up scan failed:', error);
      });
  }, 0);
}

async function loadAndBroadcastLocalThemes(protectPartial: boolean, check?: () => void): Promise<LocalThemesResult> {
  check?.();
  try { await refreshAppearanceTheme(check); }
  catch (error) { log.warn('Selected theme appearance could not be restored:', error); }
  check?.();
  let seq = ++scanSeq;
  let payload = await loadLocalThemes();
  let rereads = 0;
  for (;;) {
    if (!payload.success) return payload;
    if (lastBroadcast && seq < lastBroadcast.seq && lastBroadcast.seq >= syncSeq) return lastBroadcast.payload;
    check?.();
    if (seq >= syncSeq) break;
    if (lastSync && sameLocalThemesResult(payload, lastSync.payload)) break;
    if (rereads >= MAX_SYNC_REREADS) {
      scheduleCatchUp();
      break;
    }
    rereads++;
    seq = ++scanSeq;
    payload = await loadLocalThemes();
  }
  if (lastBroadcast && seq < lastBroadcast.seq && !matchesSyncReadAfterBroadcast(payload)) {
    return lastBroadcast.payload;
  }
  check?.();
  const diagnosticFiles = new Set(payload.diagnostics.map(({ file }) => file));
  const knownDiagnostics = visibleDiagnosticFiles;
  if (protectPartial && knownDiagnostics && [...diagnosticFiles].some((file) => !knownDiagnostics.has(file))) {
    rememberReadDiagnostics(diagnosticFiles);
    return payload;
  }
  visibleDiagnosticFiles = diagnosticFiles;
  lastBroadcast = { seq: Math.max(seq, lastBroadcast?.seq ?? 0), sentSeq: ++scanSeq, payload };
  for (const window of BrowserWindow.getAllWindows()) {
    if (!isTrustedCindyRendererWindow(window)) continue;
    check?.();
    try {
      window.webContents.send('local-themes:changed', payload);
    } catch (error) {
      log.warn(`Failed to push local themes to window ${window.id}:`, error);
    }
  }
  return payload;
}

function readLocalThemesSyncSnapshot(): LocalThemesResult {
  const payload = loadLocalThemesSync();
  if (!payload.success) return payload;
  syncSeq = ++scanSeq;
  lastSync = { seq: syncSeq, payload };
  rememberReadDiagnostics(new Set(payload.diagnostics.map(({ file }) => file)));
  return payload;
}

export async function broadcastLocalThemes(check?: () => void, protectPartial = false): Promise<void> {
  await loadAndBroadcastLocalThemes(protectPartial, check);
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
  syncSeq = 0;
  lastSync = undefined;
  lastBroadcast = undefined;
  visibleDiagnosticFiles = undefined;
  if (catchUpTimer !== undefined) {
    clearTimeout(catchUpTimer);
    catchUpTimer = undefined;
  }
  catchUpScheduled = false;
  startOmarchyThemeSync();
  ipcMain.on('local-themes:list-sync', (event) => {
    event.returnValue = readLocalThemesSyncSnapshot();
  });

  ipcMain.handle('local-themes:list', async () => loadAndBroadcastLocalThemes(true));
  ipcMain.handle('local-themes:write', async (_event, req: LocalThemeWriteRequest) => {
    const result = await writeLocalTheme(req);
    if (result.success) await broadcastLocalThemes(undefined, true);
    return result;
  });
  ipcMain.handle('local-themes:open-dir', async () => openLocalThemesDir());
  ipcMain.handle('local-themes:import', async (event) => {
    assertTrustedAppRendererEvent(event);
    const result = await importExternalTheme({
      parentWindow: BrowserWindow.fromWebContents(event.sender),
    });
    if (!result.canceled && result.written.length > 0) await broadcastLocalThemes(undefined, true);
    return result;
  });
  ipcMain.handle('local-themes:remove', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    const result = await removeInstalledTheme(id as string, getLocalThemesDir());
    if (result.success) await broadcastLocalThemes();
    return result;
  });
}
