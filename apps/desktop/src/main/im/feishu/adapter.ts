import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { createLogger } from '../../logger';
import type { FeishuIM } from '@cindy/im';
import type { ImChannelAdapter, ImOrchestratorConfig } from '../shared/types';
import { claimLegacyImPath, ownerScopedImUserDataPath } from '../ownerScopedStorage';
import { feishuText, ui } from './uiText';
import { buildFeishuAdapterCore, type FeishuAdapterOptions, type FeishuAdapterPorts } from './adapterCore';

export { feishuToolsHint } from './adapterCore';

export const desktopFeishuAdapterPorts: FeishuAdapterPorts = {
  ensureWorkingDir(botAppId) {
    const dir = ownerScopedImUserDataPath('im-working-dir', botAppId);
    claimLegacyImPath(path.join(app.getPath('userData'), 'im-working-dir', botAppId), dir);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  },
  text: feishuText,
  ui,
  log: createLogger('im:feishu-adapter'),
  contextFailureDetail: error => error,
};

export function buildFeishuAdapter(feishuIm: FeishuIM, config: ImOrchestratorConfig, options: FeishuAdapterOptions = {}): ImChannelAdapter {
  return buildFeishuAdapterCore(feishuIm, config, desktopFeishuAdapterPorts, options);
}
