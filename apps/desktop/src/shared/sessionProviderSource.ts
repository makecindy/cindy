import { actualSourceIdForModel, type ProviderView } from '@cindy/model-providers';
import { dbToMakerAgentKind, isPluginEngineKind } from './agentKindConversion.js';

/** The task's actual route, including implicit defaults and retained explicit routes.
 * ACP ids are opaque; only the plugin catalog can identify them.
 */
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
      // A catalog missing its runtime map cannot prevent an explicit route from being shown.
    }
  }
  return explicit;
}
