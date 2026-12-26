import { modelGroupCandidateKey } from '../../../shared/modelGroups';
import type {
  ModelGroupBindSessionResult, ModelGroupResolveResult, ModelGroupSelection,
  ModelGroupBindSessionRequest, ModelGroupSwitchOffer,
} from '../../../shared/modelGroups';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';

type Route = Pick<ModelGroupSwitchOffer, 'agentKind' | 'providerId' | 'model' | 'agentDeviceId' | 'accountId'>;
type Options = { taskEffort?: boolean; taskEffortLevel?: string };

export async function confirmSessionRoute(
  sessionId: string,
  selection: ModelGroupSelection,
  result: ModelGroupResolveResult | Route | null,
  options: Options,
  write: (request: ModelGroupBindSessionRequest) => Promise<ModelGroupBindSessionResult>,
): Promise<boolean> {
  const route = !result ? null : 'outcome' in result ? (result.outcome === 'routed' ? result.route : null) : result;
  if (!route) return false;
  const owner = getDataOwnerGeneration();
  const candidate = {
    agentKind: route.agentKind, providerId: route.providerId, model: route.model,
    ...(route.agentDeviceId ? { agentDeviceId: route.agentDeviceId } : {}),
    ...(route.accountId ? { accountId: route.accountId } : {}),
  };
  const receipt = await write({
    sessionId, selection, route: candidate, confirmBinding: true,
    ...(options.taskEffort !== undefined ? { taskEffort: options.taskEffort } : {}),
    ...(options.taskEffort && options.taskEffortLevel ? { taskEffortLevel: options.taskEffortLevel } : {}),
  });
  return isDataOwnerGenerationCurrent(owner) && receipt?.deferred === false
    && receipt.sessionId === sessionId && receipt.pickedKey === modelGroupCandidateKey(candidate)
    && receipt.selection?.type === selection.type && receipt.selection.id === selection.id
    && (receipt.selection.deviceId ?? null) === (selection.deviceId ?? null)
    && (options.taskEffort === undefined || !!receipt.taskEffort === options.taskEffort)
    && (!options.taskEffort || !options.taskEffortLevel || receipt.taskEffortLevel === options.taskEffortLevel);
}
