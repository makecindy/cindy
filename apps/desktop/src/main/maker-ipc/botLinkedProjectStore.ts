import { BrowserWindow } from 'electron';
import { MAKER_PUSH } from './channels.js';
import { createLogger } from '../logger.js';
import * as core from './botLinkedProjectStoreCore.js';

export { MAX_LINKED_PROJECTS, normalizeLinkedProjectStore, readBotLinkedProjects,
  linkedProjectDirectoryKey, readCompanionWorkbench } from './botLinkedProjectStoreCore.js';

const log = createLogger('bot-linked-projects');

export async function setBotLinkedProject(...args: Parameters<typeof core.setBotLinkedProject>) {
  await core.setBotLinkedProject(...args);
  broadcastBotLinkedProjectsChanged(args[1]);
}

export async function mergeCompanionWorkbench(...args: Parameters<typeof core.mergeCompanionWorkbench>) {
  await core.mergeCompanionWorkbench(...args);
  broadcastBotLinkedProjectsChanged(args[1]);
}

/**
 * Linked projects or "opened by this teammate" records changed. The channel name is kept from the
 * V1 workbench (`maker:bot-workbench:changed`); the renderer re-reads follow scopes on it.
 */
export function broadcastBotLinkedProjectsChanged(botId: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(MAKER_PUSH.BOT_WORKBENCH_CHANGED, { botId });
    } catch (error) {
      log.warn('Bot linked projects broadcast failed', { error: String(error) });
    }
  }
}
