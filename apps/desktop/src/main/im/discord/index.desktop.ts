import type { DiscordIM } from '@cindy/im';
import type { ImOrchestratorConfig } from '../shared/types';
import { desktopDiscordAdapterPorts } from './adapter.desktop';
import { wireDiscordOrchestrator as wireSharedDiscordOrchestrator, type WireDiscordOrchestratorOptions } from './index';
import { registerDiscordSessionAuthIpc } from './sessionAuth';

interface DesktopDiscordOrchestratorOptions extends Omit<WireDiscordOrchestratorOptions, 'adapterPorts'> {
  sessionAuthIpc?: boolean;
}

export function wireDiscordOrchestrator(
  discordIm: DiscordIM,
  config: ImOrchestratorConfig,
  { sessionAuthIpc = true, ...options }: DesktopDiscordOrchestratorOptions = {},
) {
  const orchestrator = wireSharedDiscordOrchestrator(discordIm, config, { ...options, adapterPorts: desktopDiscordAdapterPorts });
  if (sessionAuthIpc) registerDiscordSessionAuthIpc(config);
  return orchestrator;
}
