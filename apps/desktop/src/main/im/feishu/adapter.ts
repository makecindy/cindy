import { persistChannelDeliveryFailure } from '../messagePersistence';
import fs from 'node:fs';
import { app } from 'electron';
import { createLogger } from '../../logger';
import type { FeishuIM } from '@cindy/im';
import type { ImChannelAdapter, ImOrchestratorConfig } from '../shared/types';
import { claimLegacyImPath, ownerScopedImUserDataPath } from '../ownerScopedStorage';
import { feishuText, ui } from './uiText';
import { feishuWorkingDirectory } from './workingDirectory';
import { buildFeishuAdapterCore, feishuToolsHint, type FeishuAdapterOptions, type FeishuAdapterPorts } from './adapterCore';

export { feishuToolsHint };

export const desktopFeishuAdapterPorts: FeishuAdapterPorts = {
  ensureWorkingDir(botAppId) {
    const dir = feishuWorkingDirectory(ownerScopedImUserDataPath(), botAppId);
    claimLegacyImPath(feishuWorkingDirectory(app.getPath('userData'), botAppId), dir);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  },
  text: feishuText,
  ui,
  channelToolsHint: feishuToolsHint,
  log: createLogger('im:feishu-adapter'),
  reportDeliveryFailure: (sessionId, text) => persistChannelDeliveryFailure(sessionId, text),
  contextFailureDetail: error => error,
};

export function buildFeishuAdapter(feishuIm: FeishuIM, config: ImOrchestratorConfig, options: FeishuAdapterOptions = {}): ImChannelAdapter {
  return buildFeishuAdapterCore(feishuIm, config, desktopFeishuAdapterPorts, options);
}
