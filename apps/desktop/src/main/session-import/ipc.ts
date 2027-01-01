import { ipcMain } from 'electron';

import { getMaker } from '../maker-host/index.js';
import { listPluginEngineViewsForAdmission } from '../maker-ipc/pluginEnginesIpc.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  cancelImport,
  importJob,
  latestImportJob,
  beginImportRecovery, recoverInterruptedImports,
  relocateImportedSession,
  startImport,
} from './executor.js';
import { listOriginalSessions, openOriginalSession, type OriginalSessionsPorts } from './originalSessionsCore.js';
import { registerSessionImportRemoteResource } from './remoteResource.js';
import { invalidateImportScan, scanImportSources } from './scan.js';
import * as desktopRuntime from './sessionImportRuntime.desktop.js';
import { captureImportRequest, installImportRuntime } from './sessionImportOwnership.js';
import { SESSION_IMPORT_KEY_RE, type ImportJobView, type ImportScanResult } from './types.js';
import type { OriginalSessionList, OriginalSessionOpening } from '../../shared/sessionImport.js';

installImportRuntime(desktopRuntime);

const MAX_KEYS = 5000;
const originals: OriginalSessionsPorts = {
  maker: () => getMaker(),
  engines: (...args) => listPluginEngineViewsForAdmission(...args),
};

function keysOf(request: unknown): string[] {
  const raw = (request as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(raw)) throwIpcError('INVALID_PARAMS', 'keys must be an array');
  const keys = raw.filter((k): k is string => typeof k === 'string' && SESSION_IMPORT_KEY_RE.test(k));
  if (keys.length === 0) throwIpcError('INVALID_PARAMS', 'no valid keys');
  if (keys.length > MAX_KEYS) throwIpcError('INVALID_PARAMS', 'too many keys');
  return keys;
}

export function registerSessionImportIpc(): void {
  invalidateImportScan();
  registerSessionImportRemoteResource();

  ipcMain.handle('local-db:session-import:scan', async (_e, request?: { force?: unknown }): Promise<ImportScanResult> => {
    beginImportRecovery();
    return scanImportSources(request?.force === true);
  });

  ipcMain.handle('local-db:session-import:start', async (_e, request: unknown): Promise<ImportJobView> => {
    return startImport(keysOf(request));
  });

  ipcMain.handle('local-db:session-import:status', async (_e, request?: { requestId?: unknown }): Promise<ImportJobView | null> => {
    const captured = captureImportRequest();
    await recoverInterruptedImports();
    captured.preSend();
    const id = typeof request?.requestId === 'string' ? request.requestId : null;
    return id ? importJob(id) : latestImportJob();
  });

  ipcMain.handle('local-db:session-import:cancel', async (_e, request: { requestId?: unknown }): Promise<boolean> => {
    if (typeof request?.requestId !== 'string') throwIpcError('INVALID_PARAMS', 'requestId is required');
    return cancelImport(request.requestId);
  });

  ipcMain.handle('local-db:session-import:list-original', async (event, request: { providerId?: unknown; cwd?: unknown }): Promise<OriginalSessionList> => {
    assertTrustedAppRendererEvent(event);
    if (typeof request?.providerId !== 'string') throwIpcError('INVALID_PARAMS', 'providerId is required');
    return listOriginalSessions(originals, {
      providerId: request.providerId, ...(typeof request.cwd === 'string' && request.cwd ? { cwd: request.cwd } : {}),
    });
  });

  ipcMain.handle('local-db:session-import:open-original', async (event, request: { providerId?: unknown; id?: unknown }): Promise<OriginalSessionOpening> => {
    assertTrustedAppRendererEvent(event);
    if (typeof request?.providerId !== 'string' || typeof request.id !== 'string') {
      throwIpcError('INVALID_PARAMS', 'providerId and id are required');
    }
    return openOriginalSession(originals, { providerId: request.providerId, id: request.id });
  });

  ipcMain.handle('local-db:session-import:relocate', async (_e, request: { sessionId?: unknown; workingDir?: unknown }) => {
    if (typeof request?.sessionId !== 'string' || typeof request?.workingDir !== 'string') {
      throwIpcError('INVALID_PARAMS', 'sessionId and workingDir are required');
    }
    await relocateImportedSession(request.sessionId, request.workingDir);
    return { ok: true };
  });
}
