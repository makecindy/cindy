import type { AgentKind } from '@cindy/maker-core';

export interface BotToolsetContext {
  botId: string;
  agentKind: AgentKind;
  workingDir: string;
  remoteHostId?: string | null;
}

const REMOTE_CC_CODEX_TOOLSET_IDS = new Set(['collab', 'memory', 'xdt_helper']);

export function isBotToolsetAvailableOnTarget(input: {
  agentKind: AgentKind;
  remoteHostId?: string | null;
  toolsetId: string;
}): boolean {
  if (!input.remoteHostId || input.agentKind === 'pi') return true;
  return REMOTE_CC_CODEX_TOOLSET_IDS.has(input.toolsetId);
}
