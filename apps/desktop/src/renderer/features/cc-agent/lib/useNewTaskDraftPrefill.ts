import { COMPOSER_DRAFT_NEW_SESSION_KEY, parseComposerDraftGetResult } from '@cindy/device-link';
import { useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import {
  armedDetachedVoiceDraftToken,
  clearArmedDetachedVoiceDraft,
  hasPendingComposerSend,
  waitForPendingComposerSend,
} from '@/components/new-chat/composerSendOwnership';
import { toast } from '@/components/ui/toast';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { takeComposerSubmitRequest } from '@/lib/composerActionsBus';
import {
  cancelPendingDraftAttachments,
  captureLocalNewComposerDraftContents,
  clearComposerVoiceDictation,
  draftHasContent,
  flushDraft,
  getDraft,
  hasComposerVoiceDictation,
  pendingDraftAttachmentTokens,
  plainTextToTiptapDoc,
  projectLocalNewComposerDraft,
  saveDraft,
  waitForComposerDraftHydration,
} from '@/lib/composerDraftStore';
import { NEW_TASK_ROUTE, resolveContextualDialogueTarget } from './newTaskEntry';

async function readLocalDraft() {
  try {
    const raw = await window.electronAPI?.composerDraft?.get(COMPOSER_DRAFT_NEW_SESSION_KEY);
    if (raw?.draft === undefined) return undefined;
    const result = parseComposerDraftGetResult(raw);
    if (result?.sessionKey === COMPOSER_DRAFT_NEW_SESSION_KEY &&
      (result.draft === null || result.draft.sessionKey === COMPOSER_DRAFT_NEW_SESSION_KEY)) return result.draft;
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

    const localDraftApi = !target.deviceId && Boolean(window.electronAPI?.composerDraft);
    const retry = () => toast.error(t('taskMove.retry'));

    await waitForComposerDraftHydration();
    if (!current()) return;
    await waitForPendingComposerSend(key);
    if (!current()) return;
    flushDraft(key);
    let draft = getDraft(key);
    const files = pendingDraftAttachmentTokens(key);
    const pendingVoice = armedDetachedVoiceDraftToken(key);
    const dictated = hasComposerVoiceDictation(key);
    const unchanged = () => {
      const next = pendingDraftAttachmentTokens(key);
      return getDraft(key) === draft && pendingVoice === armedDetachedVoiceDraftToken(key)
        && dictated === hasComposerVoiceDictation(key)
        && files.length === next.length && files.every((file, i) => file === next[i]);
    };
    const hasContent = () => draftHasContent(draft) || files.length > 0 || pendingVoice !== null || dictated;
    if (!hasContent() && localDraftApi) {
      const stored = await readLocalDraft();
      if (!current()) return;
      if (stored === undefined) return retry();
      await waitForPendingComposerSend(key);
      if (!current()) return;
      flushDraft(key);
      if (!unchanged()) return;
      if (stored) {
        projectLocalNewComposerDraft(stored, owner.dataOwnerId);
        draft = getDraft(key);
        if (!hasContent()) return retry();
      }
    }
    if (hasContent()) {
      const knowsContents = localDraftApi ? captureLocalNewComposerDraftContents() : undefined;
      const accepted = await dialog?.confirm({
        title: t('ccAgent.sidebar.deepLink.replaceDraftTitle'),
        description: text,
        confirmText: t('ccAgent.sidebar.deepLink.replaceDraftConfirm'),
        cancelText: t('ccAgent.sidebar.deepLink.replaceDraftCancel'),
        autoFocusConfirm: false,
      }, controller.signal);
      if (!accepted || !current()) return;
      await waitForPendingComposerSend(key);
      if (!current()) return;
      const stored = knowsContents ? await readLocalDraft() : null;
      if (!current()) return;
      if (knowsContents && (stored === undefined || hasPendingComposerSend(key))) return retry();
      flushDraft(key);
      if (!unchanged()) {
        if (knowsContents) retry();
        return;
      }
      if (stored && knowsContents && !knowsContents(stored)) {
        projectLocalNewComposerDraft(stored, owner.dataOwnerId);
        return retry();
      }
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
