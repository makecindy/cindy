import type { TFunction } from 'i18next';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import {
  draftHasContent,
  getDraft,
  plainTextToTiptapDoc,
  saveDraft,
  clearComposerVoiceDictation,
} from '@/lib/composerDraftStore';
import { resetDraftWorkspaceTargets } from '@/state/newMakerDraft';

export interface ErrorDiagnosisSource {
  message: string;
  details: string;
  reason?: string | null;
}

export function buildErrorDiagnosisPrompt(
  t: TFunction,
  sessionUrl: string | null,
  source: ErrorDiagnosisSource,
): string {
  const details = redactSensitiveText(source.details).trim();
  return t(sessionUrl ? 'chat.errorBanner.diagnosePrompt' : 'chat.errorBanner.diagnosePromptWithoutSession', {
    sessionUrl,
    message: redactSensitiveText(source.message).trim(),
    details: source.reason
      ? `${details}\nreason: ${redactSensitiveText(source.reason).trim()}`
      : details,
  });
}

export function prefillErrorDiagnosisDraft(prompt: string): void {
  const existing = getDraft(NEW_MAKER_DRAFT_KEY);
  const added = plainTextToTiptapDoc(prompt);
  const existingContent = existing?.text?.content ?? [];
  if (existing && draftHasContent(existing)) {
    saveDraft(NEW_MAKER_DRAFT_KEY, {
      ...existing,
      text: { ...added, content: [...existingContent, ...(added.content ?? [])] },
    });
    return;
  }
  clearComposerVoiceDictation(NEW_MAKER_DRAFT_KEY);
  saveDraft(NEW_MAKER_DRAFT_KEY, { text: added, attachments: [] });
  resetDraftWorkspaceTargets();
}
