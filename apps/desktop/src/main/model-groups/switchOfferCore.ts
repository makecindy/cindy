import type { ModelGroupApplySwitchOfferResult, ModelGroupSwitchOffer } from '../../shared/modelGroups.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export type SwitchOfferApplier = (
  sessionId: string,
  expected: ModelGroupSwitchOffer,
  hint: { providerGroupExhausted?: boolean; excludeCurrentModel?: boolean },
) => Promise<ModelGroupApplySwitchOfferResult>;

function readExpectedSwitchOffer(raw: unknown): {
  sessionId: string;
  expected: ModelGroupSwitchOffer;
  hint: { providerGroupExhausted?: boolean; excludeCurrentModel?: boolean };
} {
  const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const offer = value.offer && typeof value.offer === 'object' ? value.offer as Record<string, unknown> : null;
  const text = (input: unknown) => typeof input === 'string' && input.length > 0 && input.length <= 512 ? input : undefined;
  const sessionId = text(value.sessionId);
  const selection = offer?.selection && typeof offer.selection === 'object' ? offer.selection as Record<string, unknown> : null;
  const agentKind = offer?.agentKind;
  if (!sessionId || !offer || !selection || !text(selection.type) || !text(selection.id) || !text(offer.providerId) || !text(offer.model)
    || (agentKind !== 'cc' && agentKind !== 'codex' && agentKind !== 'pi' && agentKind !== 'acp')) {
    throwIpcError('INVALID_PARAMS', 'model group switch offer is invalid');
  }
  return {
    sessionId,
    expected: offer as unknown as ModelGroupSwitchOffer,
    hint: {
      ...(value.providerGroupExhausted === true ? { providerGroupExhausted: true } : {}),
      ...(value.excludeCurrentModel === true ? { excludeCurrentModel: true } : {}),
    },
  };
}

export async function applyModelGroupSwitchOffer(raw: unknown, isRemote: boolean, resolveApplier: () => SwitchOfferApplier | null): Promise<ModelGroupApplySwitchOfferResult> {
  if (isRemote) throwIpcError('PERMISSION_DENIED', 'model group switch offer can only be applied locally');
  const { sessionId, expected, hint } = readExpectedSwitchOffer(raw);
  const switchOfferApplier = resolveApplier();
  return switchOfferApplier ? switchOfferApplier(sessionId, expected, hint) : 'failed';
}
