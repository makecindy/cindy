import { dbToMakerAgentKind, isPluginEngineKind } from '../../../../shared/agentKindConversion';
import type { AgentSwitchIntentRecord } from '@/lib/makerChatStore';

export function isReroutedSwitch(
  intent: Pick<AgentSwitchIntentRecord, 'target' | 'providerId' | 'agentDeviceId' | 'preparation'> | null | undefined,
  current: { agentKind?: string | null; providerId?: string | null; agentDeviceId?: string | null } | null | undefined,
): boolean {
  if (!intent || intent.preparation || !current) return false;
  const pluginEngine = isPluginEngineKind(current.agentKind);
  if (intent.target !== (pluginEngine ? 'acp' : dbToMakerAgentKind(current.agentKind))) return true;
  if (pluginEngine && intent.providerId !== (current.providerId ?? null)) return true;
  return intent.agentDeviceId !== undefined && intent.agentDeviceId !== (current.agentDeviceId ?? null);
}
