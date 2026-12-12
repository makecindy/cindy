import { cloudManagementProviderRegistry } from '../host-settings/managementCalls.js';

import type { Maker } from '@cindy/maker-core';
import { BrowserWindow } from 'electron';
import { createLogger } from '../logger.js';

import { readClaudeApiKey } from '../maker-host/auth-adapters.js';
import { clearChatgptBridgeCredentialCache } from '../maker-host/anthropic-responses-bridge-host.js';
import { refreshDiscoveredCodexModels } from '../maker-host/createDesktopProviderService.js';
import { requestCodexModelBackfill } from '../maker-host/index.js';
import { syncOpenAiMediaAfterCodexAuthChange } from '../maker-host/model-discovery/openai-media.js';
import { registerMakerAuthHandlers } from './authHandlers.js';
import { createElectronIpcHandlerRegistry } from './electronIpcRegistry.js';

const log = createLogger('maker-ipc:auth');

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(channel, payload);
    } catch (e) {
      log.warn(`broadcast to window failed: ${String(e)}`);
    }
  }
}

export function registerMakerAuthIpc(maker: Maker): void {
  log.info('registering maker:auth:* IPC handlers');

  registerMakerAuthHandlers(
    cloudManagementProviderRegistry(createElectronIpcHandlerRegistry()),
    maker,
    broadcast,
    readClaudeApiKey,
    async (authenticated, liveModelsApplied, isCurrent) => {
      if (!isCurrent()) return;
      clearChatgptBridgeCredentialCache();
      if (!authenticated || !liveModelsApplied) {
        if (authenticated) {
          log.warn('Codex live model refresh was not applied; falling back to models_cache');
        }
        await refreshDiscoveredCodexModels(authenticated, isCurrent);
      }
      if (authenticated && isCurrent()) {
        await requestCodexModelBackfill({ liveModelsApplied });
      }
      syncOpenAiMediaAfterCodexAuthChange();
    },
  );

  log.info('maker:auth:* IPC handlers registered');
}
