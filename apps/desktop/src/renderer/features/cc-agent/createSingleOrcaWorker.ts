import type { TFunction } from 'i18next';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { getCollaborationStartErrorMessage, getWorkerCreationErrorMessage, remoteWorkerProjectFailure } from './collaborationErrors';
import type { CreateWorkerForm } from './CreateWorkerPopover';
import type { WorkerInfo } from './hooks/workerProjectionStore';
import { invokeCreateOrcaMember } from './orcaMemberCreation';
import { assertRemoteWorkerCreationSupported } from './remoteCollabHandoff';
import { createWorkerLabel, requestWorkerLabelSuggestions, workerRoleForLabel } from './workerLabel';

export async function createSingleOrcaWorker({ leadSessionId, deviceId, form, workers, t }: {
  leadSessionId: string;
  deviceId?: string;
  form: CreateWorkerForm;
  workers: readonly Pick<WorkerInfo, 'label'>[];
  t: TFunction;
}): Promise<boolean> {
  const existingLabels = workers
    .map((w) => w.label)
    .filter((label): label is string => label !== null);
  const allocatedLabels = [...existingLabels];
  const owner = getDataOwnerGeneration();
  const suggestionRequest = requestWorkerLabelSuggestions([form.role]);
  const suggestions = suggestionRequest ? await suggestionRequest : undefined;
  if (!isDataOwnerGenerationCurrent(owner)) return false;
  const roleForLabel = workerRoleForLabel(form.role, suggestions);
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const label = createWorkerLabel(roleForLabel, allocatedLabels);
    try {
      if (deviceId && attempt === 0) await assertRemoteWorkerCreationSupported(deviceId, form);
      if (!isDataOwnerGenerationCurrent(owner)) return false;
      await invokeCreateOrcaMember({ leadSessionId, deviceId, form, label }, 'single');
      return true;
    } catch (err) {
      if (err instanceof Error && err.message.includes('DUPLICATE_LABEL')) {
        allocatedLabels.push(label);
        continue;
      }
      if (deviceId && remoteWorkerProjectFailure(err, form)) throw err;
      toast.error(getWorkerCreationErrorMessage(err, t, form, Boolean(deviceId)));
      return false;
    }
  }
  toast.error(
    getCollaborationStartErrorMessage(
      new Error('[DUPLICATE_LABEL] no unique worker label available'),
      t,
      { remoteDevice: Boolean(deviceId) },
    ),
  );
  return false;
}
