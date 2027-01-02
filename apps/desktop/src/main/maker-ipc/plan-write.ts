import { ipcMain } from 'electron';
import * as fs from 'fs';
import * as path from 'path';

import { createLogger } from '../logger.js';
import { trackManualTeammateWrite } from './memoryTidyWriteActivityCore.js';

import { MAKER_INVOKE } from './channels.js';
import { pendingInteractionResolvers } from './pendingInteractionRegistry.js';

const log = createLogger('maker-ipc/plan-write');

export function registerMakerPlanWriteIpc(): void {
  ipcMain.handle(
    MAKER_INVOKE.WRITE_PLAN_FILE,
    async (
      _event: Electron.IpcMainInvokeEvent,
      params: { sessionId?: string; requestId: string; planFilePath: string; content: string },
    ): Promise<{ success: boolean; error?: string }> => {
      try {
        const { sessionId, requestId, planFilePath, content } = params;
        const pending = pendingInteractionResolvers.get(requestId);
        if (pending?.kind === 'plan_review' && pending.sessionId === sessionId && !pending.migrated
          && typeof content === 'string') pending.planDraft = content;
        if (planFilePath === '') return { success: true };

        if (typeof planFilePath !== 'string' || !planFilePath) {
          return { success: false, error: 'Missing planFilePath' };
        }
        if (typeof content !== 'string') {
          return { success: false, error: 'Invalid content' };
        }
        if (!path.isAbsolute(planFilePath)) {
          return { success: false, error: 'planFilePath must be absolute' };
        }
        const normalized = path.normalize(planFilePath);
        if (normalized.split(path.sep).includes('..')) {
          return { success: false, error: 'Path traversal not allowed' };
        }
        if (!normalized.toLowerCase().endsWith('.md')) {
          return { success: false, error: 'Only .md files are writable here' };
        }

        await trackManualTeammateWrite(
          { path: normalized },
          () => fs.promises.writeFile(normalized, content, 'utf-8'),
        );
        return { success: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error('write-plan-file failed', { error: message });
        return { success: false, error: message };
      }
    },
  );
}
