import { actualSourceIdForModel, type ProviderView } from '@cindy/model-providers';
import { dbToMakerAgentKind, isPluginEngineKind } from './agentKindConversion.js';

export function sessionProviderSource(
  task: { providerId?: string | null; model?: string | null; agentKind?: string | null },
  providers: readonly ProviderView[],
  pluginEngines: readonly { providerId: string }[] = [],
): string | null {
  const explicit = task.providerId?.trim() || null;
  if (isPluginEngineKind(task.agentKind)) {
    return explicit && pluginEngines.some(engine => engine.providerId === explicit) ? explicit : null;
  }
  if (task.model) {
    try {
      return actualSourceIdForModel(providers as ProviderView[], explicit, task.model, dbToMakerAgentKind(task.agentKind)) ?? explicit;
    } catch {
    }
  }
  return explicit;
}
