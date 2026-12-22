import type { CommitShareImportOptions } from '../../session-share/sessionShareImport.js';
import { promises as fsp } from 'node:fs';
import path from 'node:path';

import { BrowserWindow, dialog, ipcMain } from 'electron';
import { BRAND_NAME } from '@cindy/maker-shared/branding';

import { isIpcErrorCode } from '../../../shared/ipc-errors.js';
import { createLogger } from '../../logger.js';
import { requireObject, requireString, throwIpcError } from '../../utils/ipcValidate.js';
import {
  exportSessionShare,
  type SessionShareExportOutcome,
} from '../../session-share/sessionShareExport.js';
import { SHARE_FILE_EXTENSIONS } from '../../session-share/xdtshareFormat.pure.js';
import { chooseSessionShareExportPath, commitSessionShareOnHost } from '../../session-share/sessionShareHost.desktop.js';
import { installSessionShareImportWindow } from '../../session-share/sessionShareWindow.desktop.js';
import {
  cancelShareDraft,
  inspectShareFile,
  unlockShareDraft,
  type CommitShareImportResult,
  type InspectResult,
  type SharePreview,
  type ShareImportDraftPrefs,
} from '../../session-share/sessionShareImport.js';

const log = createLogger('session-share-ipc');

interface SessionShareExportRequest {
  sessionId?: unknown;
  password?: unknown;
  excludeMedia?: unknown;
}

export type SessionShareExportResponse = SessionShareExportOutcome | { status: 'canceled' };

export type SessionShareInspectResponse = InspectResult | { status: 'canceled' };

function rethrowIpc(
  err: unknown,
  fallbackCode: 'SHARE_EXPORT_FAILED' | 'SHARE_IMPORT_FAILED',
): never {
  const code = (err as { code?: unknown }).code;
  const message = err instanceof Error ? err.message : String(err);
  if (isIpcErrorCode(code)) throwIpcError(code, message);
  throwIpcError(fallbackCode, message);
}

export function registerSessionShareIpc(
  capture?: (event: Electron.IpcMainInvokeEvent) => {
    bindInspected(draftId: string): void;
    unlock(input: { draftId: string; password: string }): Promise<SharePreview>;
    commit(input: Pick<CommitShareImportOptions, 'draftId' | 'workingDir' | 'draftPrefs' | 'overwrite' | 'useWorktree'>): Promise<CommitShareImportResult>;
    cancel(input: { draftId: string }): { ok: boolean };
  },
): void {
  installSessionShareImportWindow();
  ipcMain.handle(
    'local-db:session-share:export',
    async (_e, request?: SessionShareExportRequest): Promise<SessionShareExportResponse> => {
      const payload = requireObject(request, 'request');
      const sessionId = requireString(payload.sessionId, 'sessionId');
      const password =
        typeof payload.password === 'string' && payload.password.length > 0
          ? payload.password
          : null;
      const excludeMedia = payload.excludeMedia === true;

      const targetPath = await chooseSessionShareExportPath(sessionId);
      if (!targetPath) return { status: 'canceled' };

      try {
        return await exportSessionShare({
          sessionId,
          targetPath,
          password,
          excludeMedia,
        });
      } catch (err) {
        log.warn('session share export failed', {
          sessionId,
          code: (err as { code?: unknown }).code,
          message: err instanceof Error ? err.message : String(err),
        });
        rethrowIpc(err, 'SHARE_EXPORT_FAILED');
      }
    },
  );

  ipcMain.handle(
    'local-db:session-share:inspect',
    async (event, request?: { filePath?: unknown }): Promise<SessionShareInspectResponse> => {
      const caller = capture?.(event);
      let filePath = typeof request?.filePath === 'string' ? request.filePath : null;
      if (!filePath) {
        const targetWin = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
        if (!targetWin) return { status: 'canceled' };
        const result = await dialog.showOpenDialog(targetWin, {
          properties: ['openFile'],
          filters: [
            {
              name: `${BRAND_NAME} Session Share`,
              extensions: SHARE_FILE_EXTENSIONS.map((ext) => ext.slice(1)),
            },
          ],
        });
        if (result.canceled || result.filePaths.length === 0) return { status: 'canceled' };
        filePath = result.filePaths[0];
      }
      try {
        const result = await inspectShareFile(filePath);
        try { caller?.bindInspected(result.draftId); }
        catch (error) { cancelShareDraft(result.draftId); throw error; }
        return result;
      } catch (err) {
        log.warn('session share inspect failed', {
          code: (err as { code?: unknown }).code,
          message: err instanceof Error ? err.message : String(err),
        });
        rethrowIpc(err, 'SHARE_IMPORT_FAILED');
      }
    },
  );

  ipcMain.handle(
    'local-db:session-share:unlock',
    async (_e, request?: { draftId?: unknown; password?: unknown }): Promise<SharePreview> => {
      const payload = requireObject(request, 'request');
      const draftId = requireString(payload.draftId, 'draftId');
      const password = requireString(payload.password, 'password');
      try {
        return capture ? await capture(_e).unlock({ draftId, password }) : await unlockShareDraft(draftId, password);
      } catch (err) {
        rethrowIpc(err, 'SHARE_IMPORT_FAILED');
      }
    },
  );

  ipcMain.handle(
    'local-db:session-share:commit',
    async (
      _e,
      request?: {
        draftId?: unknown;
        workingDir?: unknown;
        draftPrefs?: unknown;
        overwrite?: unknown;
        useWorktree?: unknown;
      },
    ): Promise<CommitShareImportResult> => {
      const payload = requireObject(request, 'request');
      const draftId = requireString(payload.draftId, 'draftId');
      const workingDir = typeof payload.workingDir === 'string' ? payload.workingDir : null;
      const draftPrefs = sanitizeDraftPrefs(payload.draftPrefs);
      const overwrite = payload.overwrite === true;
      const useWorktree = payload.useWorktree === true;
      try {
        const options = { draftId, workingDir, draftPrefs, overwrite, useWorktree };
        return capture ? await capture(_e).commit(options) : await commitSessionShareOnHost(options);
      } catch (err) {
        log.warn('session share commit failed', {
          code: (err as { code?: unknown }).code,
          message: err instanceof Error ? err.message : String(err),
        });
        rethrowIpc(err, 'SHARE_IMPORT_FAILED');
      }
    },
  );

  ipcMain.handle('local-db:session-share:cancel', async (_e, request?: { draftId?: unknown }) => {
    const draftId = typeof request?.draftId === 'string' ? request.draftId : null;
    if (capture) return capture(_e).cancel({ draftId: draftId ?? '' });
    if (draftId) cancelShareDraft(draftId);
    return { ok: true };
  });

  ipcMain.handle(
    'local-db:session-share:classify-path',
    async (
      _e,
      request?: { path?: unknown },
    ): Promise<{ kind: 'share' | 'directory' | 'other' }> => {
      const raw = typeof request?.path === 'string' ? request.path : '';
      if (!raw) return { kind: 'other' };
      const stat = await fsp.stat(raw).catch(() => null);
      if (!stat) return { kind: 'other' };
      if (stat.isDirectory()) return { kind: 'directory' };
      const ext = path.extname(raw).toLowerCase();
      if (stat.isFile() && (SHARE_FILE_EXTENSIONS as readonly string[]).includes(ext)) {
        return { kind: 'share' };
      }
      return { kind: 'other' };
    },
  );
}

function sanitizeDraftPrefs(raw: unknown): ShareImportDraftPrefs | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  return {
    model: typeof r.model === 'string' && r.model.length > 0 ? r.model : undefined,
    effort: typeof r.effort === 'string' ? r.effort : undefined,
    permissionMode: typeof r.permissionMode === 'string' ? r.permissionMode : undefined,
    planMode: r.planMode === true,
    fastMode: (r.fastMode === 'ultrafast' ? 'ultrafast' : r.fastMode === true),
    providerId: typeof r.providerId === 'string' && r.providerId.length > 0 ? r.providerId : null,
  };
}
