import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { NEW_TASK_ROUTE, resolveLocalDialogueTarget } from '@/features/cc-agent/lib/newTaskEntry';
import {
  appendQuoteToDraft, flushDraft, getDraftPresence, waitForComposerDraftHydration,
} from '@/lib/composerDraftStore';

export type ContinueGroupContextResult = 'continued' | 'occupied' | 'stale';

export async function continueGroupContext(
  text: string,
  push: (path: string, state: unknown) => void,
): Promise<ContinueGroupContextResult> {
  const owner = getDataOwnerGeneration();
  await waitForComposerDraftHydration();
  if (!isDataOwnerGenerationCurrent(owner)) return 'stale';
  const { draftKey, routeState } = resolveLocalDialogueTarget();
  flushDraft(draftKey);
  if (getDraftPresence(draftKey)) return 'occupied';
  appendQuoteToDraft(draftKey, { text });
  push(NEW_TASK_ROUTE, routeState);
  return 'continued';
}
