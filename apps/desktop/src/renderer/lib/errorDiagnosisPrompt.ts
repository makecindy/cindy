import type { TFunction } from 'i18next';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import {
  resolveContextualDialogueTarget,
  type ContextualDialogueTargetOptions,
} from '@/features/cc-agent/lib/newTaskEntry';
import type { NewMakerRouteState } from '@/features/cc-agent/lib/newMakerRouteState';
import {
  draftHasContent,
  getDraft,
  plainTextToTiptapDoc,
  saveDraft,
  clearComposerVoiceDictation,
} from '@/lib/composerDraftStore';

export interface ErrorDiagnosisSource {
  message: string;
  details: string;
  reason?: string | null;
}

export type ErrorDiagnosisTarget = Pick<
  ContextualDialogueTargetOptions,
  'deviceId' | 'deviceName' | 'ownerId'
>;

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

export function resolveErrorDiagnosisTarget(target?: ErrorDiagnosisTarget) {
  return resolveContextualDialogueTarget(target);
}

export function prefillErrorDiagnosisDraft(
  prompt: string,
  target?: ErrorDiagnosisTarget,
): NewMakerRouteState {
  const resolved = resolveContextualDialogueTarget(target);
  const existing = getDraft(resolved.draftKey);
  const added = plainTextToTiptapDoc(prompt);
  const existingContent = existing?.text?.content ?? [];
  if (existing && draftHasContent(existing)) {
    saveDraft(resolved.draftKey, {
      ...existing,
      text: { ...added, content: [...existingContent, ...(added.content ?? [])] },
    });
    return resolveContextualDialogueTarget({
      ...target,
      preserveWorkspaceIfSameDevice: true,
    }).routeState;
  }
  clearComposerVoiceDictation(resolved.draftKey);
  saveDraft(resolved.draftKey, { text: added, attachments: [] });
  return resolved.routeState;
}
