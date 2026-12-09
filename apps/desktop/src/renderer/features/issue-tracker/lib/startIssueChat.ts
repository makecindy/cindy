import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { clearComposerVoiceDictation, plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';
import { resetDraftWorkspaceTargets } from '@/state/newMakerDraft';

export const ISSUE_COMMAND_DRAFT_TEXT = '/issue ';

export function prefillIssueCommandDraft(): void {
  clearComposerVoiceDictation(NEW_MAKER_DRAFT_KEY);
  saveDraft(NEW_MAKER_DRAFT_KEY, {
    text: plainTextToTiptapDoc(ISSUE_COMMAND_DRAFT_TEXT),
    attachments: [],
  });
  resetDraftWorkspaceTargets();
}
