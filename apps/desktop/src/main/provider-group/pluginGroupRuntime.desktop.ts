import { listPluginEngineViewsForAdmission } from '../maker-ipc/pluginEnginesIpc.js';
import { readPluginHarnessUsage } from '../cindy-brain/pluginHarnesses.js';
import { listPluginEnginePoolSources, readPluginEnginePoolView } from '../plugin-engine-accounts/runtime.js';
import { pluginGroupQuotaFromPool } from './pluginGroupRoutingFacts.js';
import type { PluginGroupLocalPorts } from './pluginGroupRuntime.js';

export function desktopPluginGroupPorts(): PluginGroupLocalPorts {
  return {
    listEngines: () => listPluginEngineViewsForAdmission(),
    async readQuota(engine) {
      if (engine.accounts?.methods.length) {
        const pool = await readPluginEnginePoolView(engine.providerId);
        const facts = pluginGroupQuotaFromPool(pool);
        const models = new Map(listPluginEnginePoolSources(engine.providerId)?.map(source => [source.id, source]) ?? []);
        return facts?.map((fact, index) => {
          const source = models.get(pool.accounts[index]!.id);
          return {
            ...fact, eligible: fact.eligible && source?.admissible !== false,
            models: source?.supportedModelIds ?? source?.declaredModelIds,
          };
        }) ?? null;
      }
      if (!engine.reportsUsage) return null;
      const usage = await readPluginHarnessUsage(engine.key);
      return [{ eligible: true, providerId: engine.providerId, usage: usage ?? undefined }];
    },
  };
}
