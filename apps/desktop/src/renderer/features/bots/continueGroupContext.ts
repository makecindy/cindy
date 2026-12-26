import { NEW_TASK_ROUTE, resolveLocalDialogueTarget } from '@/features/cc-agent/lib/newTaskEntry';
import { appendQuoteToDraft, flushDraft, getDraftPresence } from '@/lib/composerDraftStore';

export function continueGroupContext(text: string, push: (path: string, state: unknown) => void): boolean {
  const { draftKey, routeState } = resolveLocalDialogueTarget();
  flushDraft(draftKey);
  if (getDraftPresence(draftKey)) return false;
  appendQuoteToDraft(draftKey, { text });
  push(NEW_TASK_ROUTE, routeState);
  return true;
}
