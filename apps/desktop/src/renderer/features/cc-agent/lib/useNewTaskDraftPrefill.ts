import { COMPOSER_DRAFT_NEW_SESSION_KEY } from '@cindy/device-link';
import { useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import {
  armedDetachedVoiceDraftToken,
  clearArmedDetachedVoiceDraft,
  waitForPendingComposerSend,
} from '@/components/new-chat/composerSendOwnership';
import { toast } from '@/components/ui/toast';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { takeComposerSubmitRequest } from '@/lib/composerActionsBus';
import {
  cancelPendingDraftAttachments,
  clearComposerVoiceDictation,
  draftHasContent,
  flushDraft,
  getDraft,
  hasComposerVoiceDictation,
  pendingDraftAttachmentTokens,
  plainTextToTiptapDoc,
  saveDraft,
  waitForComposerDraftHydration,
} from '@/lib/composerDraftStore';
import { NEW_TASK_ROUTE, resolveContextualDialogueTarget } from './newTaskEntry';

async function readLocalDraftRevision(): Promise<number | null | undefined | 'attachments'> {
  try {
    const result = await window.electronAPI?.composerDraft?.get(COMPOSER_DRAFT_NEW_SESSION_KEY);
    if (result?.sessionKey !== COMPOSER_DRAFT_NEW_SESSION_KEY) return undefined;
    if (result.draft?.attachments.length) return 'attachments';
    return result.draft === null ? null : result.draft.revision;
  } catch {
    return undefined;
  }
}

export function useNewTaskDraftPrefill(text: string, options?: {
  deviceId?: string | null;
  deviceName?: string | null;
  recipientId?: string;
  onReady?: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const dialog = useOptionalConfirmDialog();
  const retryList = useRef(false);
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), [text, options?.deviceId, options?.recipientId]);

  return async () => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const owner = getDataOwnerGeneration();
    const target = resolveContextualDialogueTarget(options);
    const key = target.draftKey;
    const current = () => !controller.signal.aborted && isDataOwnerGenerationCurrent(owner)
      && resolveContextualDialogueTarget(options).draftKey === key;

    await waitForComposerDraftHydration({ retryFailed: retryList.current && !target.deviceId });
    if (!current()) return;
    await waitForPendingComposerSend(key);
    if (!current()) return;
    flushDraft(key);
    const draft = getDraft(key);
    const files = pendingDraftAttachmentTokens(key);
    const pendingVoice = armedDetachedVoiceDraftToken(key);
    const dictated = hasComposerVoiceDictation(key);
    const unchanged = () => {
      const next = pendingDraftAttachmentTokens(key);
      return getDraft(key) === draft && pendingVoice === armedDetachedVoiceDraftToken(key)
        && dictated === hasComposerVoiceDictation(key)
        && files.length === next.length && files.every((file, i) => file === next[i]);
    };
    const hasContent = draftHasContent(draft) || files.length > 0 || pendingVoice !== null || dictated;
    const readRevision = async () => {
      const revision = await readLocalDraftRevision();
      if (!current()) return undefined;
      retryList.current = revision === 'attachments';
      if (revision === undefined || revision === 'attachments') {
        toast.error(t('taskMove.retry'));
        return undefined;
      }
      return revision;
    };
    let unseenRevision: number | null = null;
    if (!hasContent && !target.deviceId && window.electronAPI?.composerDraft) {
      const revision = await readRevision();
      if (revision === undefined || !current()) return;
      unseenRevision = revision;
      await waitForPendingComposerSend(key);
      if (!current()) return;
      flushDraft(key);
      if (!unchanged()) return;
    }
    if (hasContent || unseenRevision !== null) {
      const accepted = await dialog?.confirm({
        title: t('ccAgent.sidebar.deepLink.replaceDraftTitle'),
        description: text,
        confirmText: t('ccAgent.sidebar.deepLink.replaceDraftConfirm'),
        cancelText: t('ccAgent.sidebar.deepLink.replaceDraftCancel'),
        autoFocusConfirm: false,
      }, controller.signal);
      if (!accepted || !current()) return;
      if (unseenRevision !== null && (await readRevision() !== unseenRevision || !current())) return;
      await waitForPendingComposerSend(key);
      if (!current()) return;
      flushDraft(key);
      if (!unchanged()) return;
    }

    takeComposerSubmitRequest(key);
    cancelPendingDraftAttachments(key);
    if (pendingVoice) clearArmedDetachedVoiceDraft();
    clearComposerVoiceDictation(key);
    saveDraft(key, { text: plainTextToTiptapDoc(text), attachments: [] });
    options?.onReady?.();
    navigate(NEW_TASK_ROUTE, { state: target.routeState });
  };
}
