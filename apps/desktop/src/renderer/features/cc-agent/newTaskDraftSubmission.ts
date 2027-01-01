import {
  areAttachedFileSnapshotsEqual,
  captureComposerSuggestionRecovery,
  flushDraft,
  getDraft,
  hasPendingDraftAttachments,
  holdDraftInlineImages,
  subscribeDraftContent,
  tiptapDocHasContent,
  withRecordedImageMigration,
  type ComposerDraft,
} from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import { rewriteToRemoteMedia } from '../../../shared/remoteMediaUrl';

function sameSubmittedAttachment(submitted: AttachedFile, current: AttachedFile): boolean {
  if (submitted === current) return true;
  const file = current.url === submitted.url ? submitted : withRecordedImageMigration(submitted);
  if (file.mcpAppResourceKey !== current.mcpAppResourceKey ||
      JSON.stringify([file.annotationRegions, file.annotationCrop]) !==
        JSON.stringify([current.annotationRegions, current.annotationCrop])) return false;
  if (areAttachedFileSnapshotsEqual(file, current)) return true;
  if (!file.url || !current.remoteTargetDeviceId || current.remoteMediaUrl !== file.url ||
      current.url !== rewriteToRemoteMedia(file.url, current.remoteTargetDeviceId)) return false;
  return areAttachedFileSnapshotsEqual({ ...file, url: current.url, path: current.path }, current);
}

function sameSubmittedContent(submitted: ComposerDraft | undefined, current: ComposerDraft | undefined): boolean {
  if (submitted === current) return true;
  if (!submitted || !current) return false;
  if (submitted.attachments.length !== current.attachments.length ||
      submitted.pendingGhostId !== current.pendingGhostId ||
      submitted.permissionModeOverride !== current.permissionModeOverride ||
      submitted.builtInSkillIntent !== current.builtInSkillIntent) return false;
  if (submitted.text !== current.text && (tiptapDocHasContent(submitted.text) || tiptapDocHasContent(current.text)) &&
      JSON.stringify(submitted.text) !== JSON.stringify(current.text)) return false;
  const comments = current.browserComments ?? [];
  const quotes = current.quotes ?? [];
  return comments.length === (submitted.browserComments?.length ?? 0) &&
    comments.every((item, index) => item === submitted.browserComments?.[index]) &&
    quotes.length === (submitted.quotes?.length ?? 0) &&
    quotes.every((item, index) => item === submitted.quotes?.[index]) &&
    submitted.attachments.every((file, index) => sameSubmittedAttachment(file, current.attachments[index]!));
}

type DraftSelectionTarget = {
  generation: number;
  sshHostId?: string | null;
  deviceId?: string | null;
  workingDir?: string | null;
};
const pendingDraftSelections = new Set<(key: string, target: DraftSelectionTarget) => void>();

export function markDraftSelectionEdited(key: string, target: DraftSelectionTarget) {
  for (const notify of pendingDraftSelections) notify(key, target);
}

export function captureNewTaskDraftSubmission(
  key: string,
  isCurrentOwner: () => boolean,
  clear: () => void,
  selection?: DraftSelectionTarget,
) {
  flushDraft(key);
  const draft = getDraft(key);
  const suggestionRecovery = captureComposerSuggestionRecovery(key);
  const releaseInlineImages = holdDraftInlineImages(key);
  let changed = false;
  const onSelectionEdit = (editedKey: string, target: DraftSelectionTarget) => {
    if (key === editedKey && selection?.generation === target.generation &&
        selection.sshHostId === target.sshHostId && selection.deviceId === target.deviceId &&
        (target.workingDir === undefined || selection.workingDir === target.workingDir)) {
      changed = true;
      dispose();
    }
  };
  if (selection) pendingDraftSelections.add(onSelectionEdit);
  const unsubscribe = subscribeDraftContent(key, () => {
    if (!sameSubmittedContent(draft, getDraft(key))) {
      changed = true;
      dispose();
    }
  });
  function dispose() {
    releaseInlineImages();
    pendingDraftSelections.delete(onSelectionEdit);
    unsubscribe();
  }
  return {
    draft,
    suggestionRecovery,
    clearIfUnchanged() {
      if (changed || !isCurrentOwner()) return;
      flushDraft(key);
      dispose();
      if (!changed && !hasPendingDraftAttachments(key) && sameSubmittedContent(draft, getDraft(key))) clear();
    },
    dispose,
  };
}
