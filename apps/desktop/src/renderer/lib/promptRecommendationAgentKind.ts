import type { AgentKind } from '@/hooks/useAgentCapabilities';

export function promptRecommendationAgentKind(input: {
  isPluginEngineSession: boolean;
  runtimeAgentKind: AgentKind | null | undefined;
}): AgentKind | 'acp' | null {
  if (input.isPluginEngineSession) return 'acp';
  return input.runtimeAgentKind ?? null;
}
