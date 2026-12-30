import { app } from 'electron';

import type { BotModelRoute } from '../../shared/botModelChain.js';
import { readBotSettingsProfile } from '../localDb/ipc/bots.js';
import { readEffectiveBotModelChain } from '../maker-host/bot-model-chain-settings-store.js';
import { ensureBotWorkspaceDir } from './botProfileFolder.js';
import { createRoutineAutomations } from './botRoutineAutomationsCore.js';

export { isRoutineAutomationId } from './botRoutineAutomationsCore.js';

const schedulerHost = () => import('../scheduler-host/index.desktop.js');

export const { findRoutineAutomations, writeRoutineAutomations, setRoutineAutomationsRunning } = createRoutineAutomations({
  loader: async () => (await schedulerHost()).getProjectAutomationLoader(),
  scheduler: async () => (await schedulerHost()).getScheduler(),
});

export async function prepareTeammateRoutineProject(botId: string, ownerRoot: string,
  assertCurrent: () => void = () => {}): Promise<{ workingDir: string; route: BotModelRoute | null }> {
  const { migrateTeammateToV2 } = await import('./botV2Migration.js');
  await migrateTeammateToV2(botId, ownerRoot, assertCurrent);
  assertCurrent();
  const workingDir = await ensureBotWorkspaceDir(ownerRoot, botId, app.getPath('userData'));
  const profile = await readBotSettingsProfile(botId);
  assertCurrent();
  const [route] = await readEffectiveBotModelChain(profile.capabilities as unknown as Record<string, unknown>).catch(() => []);
  return { workingDir, route: route ?? null };
}
