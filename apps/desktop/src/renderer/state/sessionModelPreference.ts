import type { SessionPreferencePush } from '../../shared/sessionModelPreference';
import { isDataOwnerPushStampCurrent } from '../contexts/dataOwnerGeneration';
import type { Effort } from '../lib/userPreferences.types';
import { editProviderModelMemoryBatch, getProviderModelMemoryOwner } from './providerModelMemory';

export function listenForSessionModelPreferences(api: Pick<Window['electronAPI'], 'onMakerSessionPrefApply' | 'syncSessionModelPref'>) {
  let sequence = 0;
  let prepared: SessionPreferencePush | undefined;
  return api.onMakerSessionPrefApply(message => {
    const { phase, receipt } = message;
    if (!receipt || !receipt.owner?.dataOwnerId || !Number.isSafeInteger(receipt.sequence)
      || !Number.isFinite(receipt.expiresAt) || Date.now() >= receipt.expiresAt
      || !isDataOwnerPushStampCurrent(receipt.owner) || getProviderModelMemoryOwner() !== receipt.owner.dataOwnerId) {
      if (receipt) api.syncSessionModelPref(receipt, 'failed');
      return;
    }
    if (phase === 'prepare' && receipt.sequence > sequence) {
      sequence = receipt.sequence;
      prepared = message;
      api.syncSessionModelPref(receipt, 'ready');
      return;
    }
    if (phase !== 'apply' || !prepared || sequence !== receipt.sequence || receipt.ticket !== prepared.receipt.ticket) {
      api.syncSessionModelPref(receipt, 'failed');
      return;
    }
    const { agent, providerId, model, effort, fast } = prepared;
    prepared = undefined;
    const saved = editProviderModelMemoryBatch([
      ...(effort === undefined ? [] : [{ kind: 'set-effort' as const, agent, providerId, model, effort: effort as Effort }]),
      ...(fast === undefined ? [] : [{ kind: 'set-fast' as const, agent, providerId, model, enabled: fast }]),
    ]);
    api.syncSessionModelPref(receipt, saved ? 'saved' : 'failed');
  });
}
