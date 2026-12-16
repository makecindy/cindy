import { ipcMain, BrowserWindow } from 'electron';

import { createLogger } from '../logger.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { createCrossAgentOperations } from './crossAgentOperationsCore.js';
import type { MigrationStepEvent } from './types.js';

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
  const operations = createCrossAgentOperations({ emitStep: (_caller, event) => broadcastStep(event) });
  const callFor = (event: Electron.IpcMainInvokeEvent) => {
    assertTrustedAppRendererEvent(event);
    const sender = event.sender;
    return {
      caller: `renderer:${sender.id}`,
      assertCurrent: () => {
        if (sender.isDestroyed()) throw new Error('[CALLER_GONE]');
      },
    };
  };

  ipcMain.handle(CROSS_AGENT_CHANNELS.DETECT, async (event, workingDir: unknown, agentKind: unknown) =>
    operations.detect(callFor(event), workingDir, agentKind));

  ipcMain.handle(CROSS_AGENT_CHANNELS.CONVERT, async (event, items: unknown) =>
    operations.convert(callFor(event), items));

  log.info('maker:cross-agent:* IPC handlers registered');
}
