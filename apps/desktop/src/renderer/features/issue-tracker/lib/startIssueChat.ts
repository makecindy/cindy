import { resolveContextualDialogueTarget } from '@/features/cc-agent/lib/newTaskEntry';
import type { NewMakerRouteState } from '@/features/cc-agent/lib/newMakerRouteState';
import { clearComposerVoiceDictation, plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';

export const ISSUE_COMMAND_DRAFT_TEXT = '/issue ';

export function prefillIssueCommandDraft(): NewMakerRouteState {
  const resolved = resolveContextualDialogueTarget();
  clearComposerVoiceDictation(resolved.draftKey);
  saveDraft(resolved.draftKey, {
    text: plainTextToTiptapDoc(ISSUE_COMMAND_DRAFT_TEXT),
    attachments: [],
  });
  return resolved.routeState;
}
