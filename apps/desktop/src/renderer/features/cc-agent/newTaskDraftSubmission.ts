import {
  areAttachedFileSnapshotsEqual,
  flushDraft,
  getDraft,
  hasPendingDraftAttachments,
  subscribeDraftContent,
  tiptapDocHasContent,
  type ComposerDraft,
} from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import { rewriteToRemoteMedia } from '../../../shared/remoteMediaUrl';

function sameSubmittedAttachment(file: AttachedFile, current: AttachedFile): boolean {
  if (file === current) return true;
  if (file.mcpAppResourceKey !== current.mcpAppResourceKey ||
      JSON.stringify(file.annotationRegions) !== JSON.stringify(current.annotationRegions)) return false;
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

type RemoteDraftTarget = { generation: number; sshHostId?: string | null; deviceId?: string | null };
const pendingRemoteDrafts = new Set<(key: string, target: RemoteDraftTarget) => void>();

export function markRemoteDraftEdited(key: string, target: RemoteDraftTarget) {
  for (const notify of pendingRemoteDrafts) notify(key, target);
}

export function captureNewTaskDraftSubmission(
  key: string,
  isCurrentOwner: () => boolean,
  clear: () => void,
  remote?: RemoteDraftTarget,
) {
  flushDraft(key);
  const draft = getDraft(key);
  let changed = false;
  const onRemoteEdit = (editedKey: string, target: RemoteDraftTarget) => {
    if (key === editedKey && remote?.generation === target.generation &&
        remote.sshHostId === target.sshHostId && remote.deviceId === target.deviceId) {
      changed = true;
      dispose();
    }
  };
  if (remote?.sshHostId || remote?.deviceId) pendingRemoteDrafts.add(onRemoteEdit);
  const unsubscribe = subscribeDraftContent(key, () => {
    if (!sameSubmittedContent(draft, getDraft(key))) {
      changed = true;
      dispose();
    }
  });
  function dispose() {
    pendingRemoteDrafts.delete(onRemoteEdit);
    unsubscribe();
  }
  return {
    draft,
    clearIfUnchanged() {
      if (changed || !isCurrentOwner()) return;
      flushDraft(key);
      dispose();
      if (!changed && !hasPendingDraftAttachments(key) && sameSubmittedContent(draft, getDraft(key))) clear();
    },
    dispose,
  };
}
