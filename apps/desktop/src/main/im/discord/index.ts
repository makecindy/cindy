/**
 * main/im/discord/index.ts
 * ---------------------------------------------------------------------------
 * Wire personal and companion Discord connections to the shared orchestrator.
 */

import type { DiscordIM } from '@cindy/im';

import { IM_DEFAULT_EFFORT_OVERRIDES, IM_DEFAULT_SETTINGS } from '../../../shared/imDefaultSettings.js';
import { createImOrchestrator, type ImOrchestrator } from '../shared/orchestrator';
import type { ImOrchestratorConfig } from '../shared/types';
import { buildDiscordAdapterCore, type DiscordAdapterPorts } from './adapterCore';

export const DISCORD_ORCHESTRATOR_CONFIG: ImOrchestratorConfig = {
  agentKind: IM_DEFAULT_SETTINGS.agentKind,
  defaultModel: IM_DEFAULT_SETTINGS.agents[IM_DEFAULT_SETTINGS.agentKind].model,
  defaultPermissionMode: 'auto',
  effortOverrides: IM_DEFAULT_EFFORT_OVERRIDES,
};

export interface WireDiscordOrchestratorOptions {
  adapterPorts: DiscordAdapterPorts;
  /** 注册表键(缺省 = 渠道名, 即设置页那份)。 */
  instanceKey?: string;
  /** 固定 id(伙伴自有连接), 或每条消息现读(设置页那份个人机器人的「谁来回复」)。 */
  companionBotId?: string | (() => string | null);
}

export function wireDiscordOrchestrator(
  discordIm: DiscordIM,
  config: ImOrchestratorConfig,
  options: WireDiscordOrchestratorOptions,
): ImOrchestrator {
  return createImOrchestrator(
    buildDiscordAdapterCore(discordIm, config, options.adapterPorts, {
      connectionKey: options.instanceKey ?? 'personal',
      ...(options.companionBotId ? { companionBotId: options.companionBotId } : {}),
    }),
    {
      ...(options.instanceKey ? { instanceKey: options.instanceKey } : {}),
      ...(options.companionBotId ? { companionBotId: options.companionBotId } : {}),
    },
  );
}
