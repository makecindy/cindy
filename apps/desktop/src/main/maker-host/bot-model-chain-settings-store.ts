import { app } from 'electron';
import type { BotModelRoute } from '../../shared/botModelChain.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { getMakerIfReady } from './index.js';
import { getDesktopProviderService } from './createDesktopProviderService.js';
import { getModelVisibilityOverride, waitForModelVisibilityMirror } from './model-visibility-mirror.js';
import { readModelGroupsConfig, readModelGroupsConfigForSelected } from '../model-groups/store.js';
import { isExpandedModelGroupId, modelGroupsConfigForRemote, type ModelGroupsConfig } from '../../shared/modelGroups.js';
import { isDeletedCustomRoute } from '../model-groups/botRoutes.js';
import { createBotModelChainStore } from './bot-model-chain-settingsCore.js';

export { inspectBotModelChainSettings, readExplicitBotModelChain, type BotModelChainSettings } from './bot-model-chain-settingsCore.js';

const store = createBotModelChainStore({
  isDeletedRoute: id => isDeletedCustomRoute(id, readModelGroupsConfigForSelected()),
  legacyUserDataDir: () => app.getPath('userData'),
  readProviders: () => getDesktopProviderService().listProviders({ allowSideEffects: false }),
  availableAgents: () => new Set((getMakerIfReady()?.listAvailableAgents() ?? [])
    .map(agent => agent === 'claude-code' ? 'cc' : agent)),
  waitForModelVisibility: () => waitForModelVisibilityMirror(),
  modelVisibilityOverride: (...args) => getModelVisibilityOverride(...args),
  log: desktopMakerLogger.child('bot-model-chain-settings-store'),
});

export const {
  readBotModelChainSettings,
  readBotModelChainSettingsState,
  writeBotModelChainSettings,
  resetBotModelChainSettings,
  readEffectiveBotModelSelection,
  readEffectiveBotModelChain,
  readEffectiveBotPrimaryRoute,
} = store;

let previewModelGroup: Parameters<typeof store.setBotModelGroupPreview>[0] = null;
export function setBotModelGroupPreview(next: typeof previewModelGroup): void {
  previewModelGroup = next;
  store.setBotModelGroupPreview(next);
}

export function listBotModelGroupsForRemote(): ModelGroupsConfig {
  return modelGroupsConfigForRemote(readModelGroupsConfig());
}

export async function fillBotModelGroupRoutes(chain: readonly BotModelRoute[]): Promise<BotModelRoute[]> {
  const config = readModelGroupsConfigForSelected();
  return Promise.all(chain.map(async (route) => {
    if (!route.modelGroup) return route;
    if (isDeletedCustomRoute(route.modelGroup, config)) {
      throw new Error('这台电脑上找不到所选智能路由，请刷新后重新选择');
    }
    const pick = route.effort && isExpandedModelGroupId(route.modelGroup) ? { savedEffort: route.effort } : undefined;
    const picked = previewModelGroup ? await previewModelGroup(route.modelGroup, pick).catch(() => null) : null;
    return picked ? { ...picked, modelGroup: route.modelGroup } : route;
  }));
}
