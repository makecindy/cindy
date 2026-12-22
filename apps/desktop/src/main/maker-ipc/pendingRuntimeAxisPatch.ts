import { effectiveSourceIdForModel, findCatalogModel, type ProviderView } from '@cindy/model-providers';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import type { Logger } from '../logger.js';
import {
  getPendingSessionRuntimeMutation,
  resolveCompatibleSessionRuntimeAxisPatch,
  type SessionRuntimeAxisPatch,
  type SessionRuntimeProfile,
} from './sessionRuntimeControl.js';

export interface PendingRuntimeAxisPatchPorts {
  getDesktopProviderService: () => Pick<ReturnType<typeof import('../maker-host/createDesktopProviderService.js').getDesktopProviderService>, 'listProviders'>;
  readAgentDeviceProviders?: (deviceId: string, agent: SessionRuntimeProfile['agentKind'],
    model: string, providerId: string | null) => Promise<ProviderView[]>;
  log: Logger;
}

export function createResolvePendingRuntimeAxisPatch(ports: PendingRuntimeAxisPatchPorts) {
  const { getDesktopProviderService, readAgentDeviceProviders, log } = ports;

  const resolvePendingRuntimeAxisPatch = async (
    sessionId: string,
    patch: SessionRuntimeAxisPatch,
  ): Promise<SessionRuntimeAxisPatch> => {
    const pending = getPendingSessionRuntimeMutation(sessionId);
    if (!pending) return patch;
    if (pending.profile.agentKind === 'acp') {
      return patch.effort !== undefined ? { effort: patch.effort } : {};
    }
    try {
      const providers = pending.profile.agentDeviceId
        ? await readAgentDeviceProviders?.(pending.profile.agentDeviceId, pending.profile.agentKind,
            pending.profile.model, pending.profile.providerId) ?? []
        : await getDesktopProviderService().listProviders({
            allowSideEffects: false,
            catalog: getActiveCatalog(),
          });
      const pendingProviderId =
        pending.profile.providerId ??
        effectiveSourceIdForModel(
          providers,
          null,
          pending.profile.model,
          pending.profile.agentKind,
        );
      const provider = providers.find((candidate) => candidate.id === pendingProviderId);
      const model = findCatalogModel(provider, pending.profile.model, pending.profile.agentKind, {
        exact: true,
      });
      if (!model) return {};
      return resolveCompatibleSessionRuntimeAxisPatch({
        model,
        profile: pending.profile,
        patch,
      });
    } catch (error) {
      log.debug('pending runtime axis capability lookup failed', {
        sessionId,
        model: pending.profile.model,
        providerId: pending.profile.providerId,
        error: error instanceof Error ? error.message : String(error),
      });
      return {};
    }
  };
  return resolvePendingRuntimeAxisPatch;
}
