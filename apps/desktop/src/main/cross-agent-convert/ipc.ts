import { ipcMain, BrowserWindow } from 'electron';

import { createLogger } from '../logger.js';
import { detect, type DetectInput } from './detector.js';
import { convertAll } from './converter.js';
import type { AgentKind, DetectResult, MigrationItem, MigrationStepEvent } from './types.js';

const log = createLogger('cross-agent-convert:ipc');

export const CROSS_AGENT_CHANNELS = {
  DETECT: 'maker:cross-agent:detect',
  CONVERT: 'maker:cross-agent:convert',
  STEP: 'maker:cross-agent:step',
} as const;

function broadcastStep(ev: MigrationStepEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(CROSS_AGENT_CHANNELS.STEP, ev);
    } catch (e) {
      log.warn(`broadcast step failed: ${String(e)}`);
    }
  }
}

export function registerCrossAgentConvertIpc(): void {
  log.info('registering maker:cross-agent:* IPC handlers');

  ipcMain.handle(
    CROSS_AGENT_CHANNELS.DETECT,
    async (_e, workingDir: unknown, agentKind: unknown): Promise<DetectResult> => {
      if (typeof workingDir !== 'string' || !workingDir) return { items: [] };
      if (agentKind !== 'claude-code' && agentKind !== 'codex') return { items: [] };
      return detect({ workingDir, agentKind: agentKind as AgentKind } satisfies DetectInput);
    },
  );

  ipcMain.handle(
    CROSS_AGENT_CHANNELS.CONVERT,
    async (_e, items: unknown) => {
      if (!Array.isArray(items)) {
        throw new Error('[INVALID_ITEMS]');
      }
      return convertAll(items as MigrationItem[], broadcastStep);
    },
  );

  log.info('maker:cross-agent:* IPC handlers registered');
}
