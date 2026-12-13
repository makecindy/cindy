import type {
  ModelGroupBindSessionResult, ModelGroupResolveResult, ModelGroupSelection,
  ModelGroupSessionBindingView, ModelGroupSwitchOffer,
} from '../../../shared/modelGroups';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';

type Route = Pick<ModelGroupSwitchOffer, 'agentKind' | 'providerId' | 'model' | 'agentDeviceId' | 'accountId'>;
type Options = { taskEffort?: boolean; taskEffortLevel?: string };

export async function confirmSessionRoute(
  sessionId: string,
  selection: ModelGroupSelection,
  result: ModelGroupResolveResult | Route | null,
  options: Options,
  write: (request: { sessionId: string; selection: ModelGroupSelection; route: Route } & Options) => Promise<ModelGroupBindSessionResult>,
  read: () => Promise<ModelGroupSessionBindingView | null>,
): Promise<boolean> {
  const route = !result ? null : 'outcome' in result ? (result.outcome === 'routed' ? result.route : null) : result;
  if (!route) return false;
  const owner = getDataOwnerGeneration();
  const receipt = await write({
    sessionId, selection,
    route: {
      agentKind: route.agentKind, providerId: route.providerId, model: route.model,
      ...(route.agentDeviceId ? { agentDeviceId: route.agentDeviceId } : {}),
      ...(route.accountId ? { accountId: route.accountId } : {}),
    },
    ...(options.taskEffort !== undefined ? { taskEffort: options.taskEffort } : {}),
    ...(options.taskEffort && options.taskEffortLevel ? { taskEffortLevel: options.taskEffortLevel } : {}),
  });
  if (receipt?.deferred || !isDataOwnerGenerationCurrent(owner)) return false;
  const binding = await read();
  return isDataOwnerGenerationCurrent(owner) && !!binding
    && binding.selection?.type === selection.type && binding.selection.id === selection.id
    && (binding.selection.deviceId ?? null) === (selection.deviceId ?? null)
    && (!route.accountId || !binding.currentAccountId || binding.currentAccountId === route.accountId)
    && (options.taskEffort === undefined || !!binding.taskEffort === options.taskEffort)
    && (!options.taskEffort || !options.taskEffortLevel || binding.taskEffortLevel === options.taskEffortLevel);
}
