import { listImProviders, readImRuntimePorts } from './runtimePorts.js';
import { imText } from './imText';
import { eq } from 'drizzle-orm';
import { actualSourceIdForModel } from '@cindy/model-providers';

import { dbToMakerEngineKind } from '../../../shared/agentKindConversion.js';
import { pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines.js';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare.js';
import { getDbClient } from '../../localDb/client/current';
import { sessions } from '../../localDb/schema';
import { getSessionProvider, hasSessionProvider } from '../../maker-host/session-provider-store';
import { getPluginHarnessRegistry } from '../../cindy-brain/pluginHarnesses';

export async function resolveSessionErrorContext(sessionId: string): Promise<{
  providerLabel?: string;
  modelLabel?: string;
  taskLabel?: string;
  deviceLabel?: string;
}> {
  try {
    const [row] = await getDbClient()
      .drizzle.select({
        agentKind: sessions.agentKind,
        model: sessions.model,
        providerId: sessions.providerId,
        agentDeviceId: sessions.agentDeviceId,
        title: sessions.title,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (!row) return {};
    let deviceLabel: string | undefined;
    if (row.agentDeviceId && !isProviderShareAgentDeviceId(row.agentDeviceId)) {
      try {
        const resolvedName = readImRuntimePorts().resolveDeviceName(row.agentDeviceId);
        if (resolvedName) deviceLabel = resolvedName;
      } catch {
      }
    }
    const context = {
      taskLabel: imText('imBot.text.shared.quota.taskLabel', {
        title: row.title || imText('imBot.text.shared.quota.untitledTask'),
        id: sessionId.slice(0, 8),
      }),
      ...(row.model ? { modelLabel: row.model } : {}),
      ...(deviceLabel ? { deviceLabel } : {}),
    };
    if (!row.model) return context;
    const engineKind = dbToMakerEngineKind(row.agentKind);
    if (engineKind === 'acp') {
      const key = pluginEngineKeyFromProviderId(row.providerId);
      const baseKey = key?.replace(/~[a-z0-9]{8}$/, '') ?? null;
      const harness = baseKey
        ? getPluginHarnessRegistry().list().find((item) => item.key === baseKey)
        : undefined;
      return {
        ...context,
        modelLabel: row.model,
        ...(harness?.name ? { providerLabel: harness.name } : {}),
      };
    }
    const providers = await listImProviders(false)
      .catch(() => []);
    const selected = hasSessionProvider(sessionId) ? getSessionProvider(sessionId) : row.providerId;
    const providerId = actualSourceIdForModel(
      providers,
      selected?.trim() || null,
      row.model,
      engineKind,
    );
    const provider = providers.find((provider) => provider.id === providerId);
    const model = provider?.models[engineKind]?.find(
      (entry) => entry.id === row.model,
    );
    return { ...context, modelLabel: model?.name || row.model, providerLabel: provider?.name };
  } catch {
    return {};
  }
}
