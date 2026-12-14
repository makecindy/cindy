import { isSyntheticTriggerContent } from '@cindy/maker-shared/synthetic-trigger';
import type { TurnModelChange } from '@cindy/maker-shared/model-route';
import type { EngineKind } from '@cindy/maker-core';

export interface TurnModelIdentity {
  agentKind: EngineKind;
  model: string;
  providerId: string | null;
  providerDeviceId?: string;
}

export async function recordTurnModelChange(
  current: TurnModelIdentity,
  deps: {
    input?: { content: string; autoResume: boolean };
    readPrevious: () => Promise<TurnModelIdentity | null>;
    record: (model: TurnModelIdentity) => Promise<boolean>;
    publish: (change: TurnModelChange) => Promise<void>;
  },
): Promise<void> {
  if (deps.input && !deps.input.autoResume && isSyntheticTriggerContent(deps.input.content)) return;
  const previous = await deps.readPrevious();
  if (!await deps.record(current)) return;
  if (!previous || previous.agentKind !== current.agentKind) return;
  if (current.agentKind === 'acp' && previous.providerId !== current.providerId) return;
  if (previous.model === current.model
    && (previous.providerId === undefined || previous.providerId === current.providerId)) return;
  await deps.publish({
    fromModel: previous.model, toModel: current.model, modelOnly: true,
    fromProviderId: previous.providerId, toProviderId: current.providerId,
    ...(previous.providerDeviceId && { fromProviderDeviceId: previous.providerDeviceId }),
    ...(current.providerDeviceId && { toProviderDeviceId: current.providerDeviceId }),
  });
}
