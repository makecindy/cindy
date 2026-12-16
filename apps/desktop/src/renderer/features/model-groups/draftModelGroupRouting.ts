import { effectiveSourceIdForModel, type ProviderView } from '@cindy/model-providers';
import {
  isBelowReserveUnavailable,
  isCreditsExcludedFallback,
  isExpandedModelGroupId,
  type ModelGroupAgentKind,
  type ModelGroupResolveRequest,
  type ModelGroupResolveResult,
  type ModelGroupSelection,
} from '../../../shared/modelGroups';
import { isExhaustedRemoteOpenAiFallback } from '../../../shared/providerQuotaSource';
import { resolveModelGroup } from './modelGroupsClient';
import { resolveDeviceModelGroup } from './remoteModelGroups';

export function modelGroupOwnerDevice(
  selection: ModelGroupSelection,
  draftDeviceId: string | null | undefined,
): string | null {
  return draftDeviceId || selection.deviceId || null;
}

export function isExcludedDraftFallback(
  providers: readonly ProviderView[],
  fallback: { providerId?: string | null; model: string; persistedAgentKind: ModelGroupAgentKind; agentDeviceId?: string | null },
  result: ModelGroupResolveResult | null,
): boolean {
  if (fallback.agentDeviceId) {
    return isExhaustedRemoteOpenAiFallback(result, providers.find(view => view.id === fallback.providerId), {
      agentDeviceId: fallback.agentDeviceId,
      agentKind: fallback.persistedAgentKind,
      model: fallback.model,
    });
  }
  if (providers.some(view => view.id === fallback.providerId && view.subscriptionPoolAlias)) return true;
  if (result?.outcome !== 'unavailable') return false;
  if (isBelowReserveUnavailable(result)) return true;
  if (result.trace.some(entry =>
    !entry.agentDeviceId && entry.providerId === fallback.providerId && entry.model === fallback.model
    && entry.agentKind === fallback.persistedAgentKind && (entry.accountId !== undefined || entry.why === 'off'))) return true;
  if (!result.creditsExcludedSources || fallback.persistedAgentKind === 'acp') return false;
  const agent = fallback.persistedAgentKind === 'cc' ? 'claude-code' : fallback.persistedAgentKind;
  const providerId = effectiveSourceIdForModel([...providers], fallback.providerId, fallback.model, agent);
  return isCreditsExcludedFallback(result, { providerId });
}

export async function resolveDraftModelGroup(
  selection: ModelGroupSelection,
  options: {
    draftDeviceId?: string | null;
    draftFastMode?: boolean | 'ultrafast';
    context?: ModelGroupResolveRequest['context'];
    sshHostId?: string;
  },
): Promise<ModelGroupResolveResult | null> {
  const { draftDeviceId, draftFastMode, sshHostId } = options;
  const context = draftFastMode && isExpandedModelGroupId(selection.id) && !options.context?.fastMode
    ? { ...options.context, fastMode: draftFastMode }
    : options.context;
  if (draftDeviceId) return resolveDeviceModelGroup(draftDeviceId, selection, context, undefined, sshHostId ? { sshHostId } : undefined);
  if (!selection.deviceId) return resolveModelGroup(selection, context, undefined, sshHostId ? { sshHostId } : undefined);
  const owner = selection.deviceId;
  const result = await resolveDeviceModelGroup(owner, selection, context, { agentDeviceId: null }, { remoteInvocableOnly: true });
  return result?.outcome === 'routed' ? { ...result, route: { ...result.route, agentDeviceId: owner } } : result;
}
