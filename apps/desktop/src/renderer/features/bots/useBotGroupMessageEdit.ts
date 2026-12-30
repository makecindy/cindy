import { useCallback, useEffect, useLayoutEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  BOT_GROUP_EDIT_TEXT_MAX_CHARS,
  classifyBotGroupMessageActiveWork,
  isBotGroupMessageEditable,
  type BotGroupAssistantDeviceWait,
  type BotGroupEditActiveWorkMode,
  groupPluginCaption,
  type BotGroupMessageView,
  type BotGroupSpeaker,
} from '../../../shared/botGroupChat';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { chatErrorKey, threadAccessLost } from './chatError';
import { useBotGroupMessageEditState, type BotGroupEditConflict } from './BotGroupMessageEditState';

export type { BotGroupEditConflict } from './BotGroupMessageEditState';

export interface BotGroupInlineEditProps {
  messageId: string;
  baselineText: string;
  hasAttachments: boolean;
  saving: boolean;
  conflict: BotGroupEditConflict | null;
  error: string | null;
  activeWorkMode: BotGroupEditActiveWorkMode;
  loadNonce: number;
  loadText: string;
  getDraftText?: () => string;
  onSubmit: (text: string, options?: { overwriteConflict?: boolean }) => Promise<boolean>;
  onReloadLatest: () => void;
  onCancel: () => void;
  onDraftTextChange?: (text: string) => void;
}

export function useBotGroupMessageEdit(options: {
  groupId: string;
  scopeKey: string;
  messages: readonly BotGroupMessageView[];
  enabled: boolean;
  readOnly: boolean;
  sharing: boolean;
  speakers?: readonly Pick<BotGroupSpeaker, 'sourceMessageId' | 'stopping' | 'executionStatus'>[];
  assistantDeviceWaits?: readonly Pick<BotGroupAssistantDeviceWait, 'sourceMessageId'>[];
  hasOpenPlan?: boolean;
  onSaved?: () => void;
}) {
  const {
    groupId,
    scopeKey,
    messages,
    enabled,
    readOnly,
    sharing,
    speakers,
    assistantDeviceWaits,
    hasOpenPlan,
    onSaved,
  } = options;
  const { t } = useTranslation();
  const {
    session, setSession, sessionRef, nextTokenRef, nextNonceRef, draftTextRef, onSavedRef,
  } = useBotGroupMessageEditState();

  useLayoutEffect(() => {
    onSavedRef.current = onSaved;
    return () => { onSavedRef.current = undefined; };
  }, [onSaved, onSavedRef]);

  const clearSession = useCallback(() => {
    nextTokenRef.current += 1;
    draftTextRef.current = '';
    sessionRef.current = null;
    setSession(null);
  }, [draftTextRef, nextTokenRef, sessionRef, setSession]);

  useEffect(() => {
    const current = sessionRef.current;
    if (current && (current.scopeKey !== scopeKey || !enabled || readOnly || sharing)) clearSession();
  }, [scopeKey, enabled, readOnly, sharing, clearSession, sessionRef]);

  const liveMessage = useMemo(
    () => (session ? messages.find(item => item.id === session.messageId) : undefined),
    [messages, session],
  );

  const isSaving = session?.saving ?? false;

  useEffect(() => {
    const current = sessionRef.current;
    if (!current || !liveMessage) return;
    if (!isBotGroupMessageEditable(liveMessage)) {
      clearSession();
      if (liveMessage.deleted) toast.warning(t('bots.groupChat.server.edit.deleted'));
      return;
    }
    if (current.saving) return;
    const liveRevision = typeof liveMessage.revision === 'number' && liveMessage.revision > 0
      ? liveMessage.revision
      : 1;
    if (liveRevision <= current.expectedRevision || liveRevision < (current.conflict?.latestRevision ?? 0)) return;
    const liveText = groupPluginCaption(liveMessage.content, liveMessage.pluginCard);
    const dirty = draftTextRef.current.trim() !== current.baselineText.trim();
    if (!dirty) {
      const nonce = ++nextNonceRef.current;
      draftTextRef.current = liveText;
      setSession(prev => prev && prev.token === current.token ? {
        ...prev,
        expectedRevision: liveRevision,
        baselineText: liveText,
        hasAttachments: !!liveMessage.pluginCard || (liveMessage.attachments?.length ?? 0) > 0,
        attempt: null,
        conflict: null,
        error: null,
        loadNonce: nonce,
        loadText: liveText,
      } : prev);
      return;
    }
    if (current.conflict?.latestRevision === liveRevision && current.conflict?.latestText === liveText) {
      return;
    }
    setSession(prev => prev && prev.token === current.token ? {
      ...prev,
      conflict: { latestRevision: liveRevision, latestText: liveText },
      error: null,
    } : prev);
  }, [liveMessage, isSaving, clearSession, draftTextRef, nextNonceRef, sessionRef, setSession, t]);

  const startEdit = useCallback((message: BotGroupMessageView) => {
    if (!enabled || readOnly || sharing) return;
    if (!isBotGroupMessageEditable(message)) return;
    if (sessionRef.current?.saving) return;
    const revision = typeof message.revision === 'number' && message.revision > 0 ? message.revision : 1;
    const token = ++nextTokenRef.current;
    const nonce = ++nextNonceRef.current;
    const caption = groupPluginCaption(message.content, message.pluginCard);
    draftTextRef.current = caption;
    setSession({
      scopeKey,
      token,
      messageId: message.id,
      expectedRevision: revision,
      baselineText: caption,
      hasAttachments: !!message.pluginCard || (message.attachments?.length ?? 0) > 0,
      saving: false,
      attempt: null,
      conflict: null,
      error: null,
      loadNonce: nonce,
      loadText: caption,
    });
  }, [enabled, readOnly, sharing, scopeKey, draftTextRef, nextNonceRef, nextTokenRef, sessionRef, setSession]);

  const onDraftTextChange = useCallback((value: string) => {
    draftTextRef.current = value;
    setSession(prev => prev && prev.error ? { ...prev, error: null } : prev);
  }, [draftTextRef, setSession]);

  const onReloadLatest = useCallback(() => {
    const current = sessionRef.current;
    if (!current || current.saving) return;
    const latestRevision = current.conflict?.latestRevision ?? liveMessage?.revision;
    const latestText = current.conflict?.latestText ?? (liveMessage && groupPluginCaption(liveMessage.content, liveMessage.pluginCard));
    if (typeof latestRevision !== 'number' || typeof latestText !== 'string') return;
    const nonce = ++nextNonceRef.current;
    draftTextRef.current = latestText;
    setSession(prev => prev && prev.token === current.token ? {
      ...prev,
      expectedRevision: latestRevision,
      baselineText: latestText,
      hasAttachments: liveMessage ? !!liveMessage.pluginCard || (liveMessage.attachments?.length ?? 0) > 0 : prev.hasAttachments,
      attempt: null,
      conflict: null,
      error: null,
      loadNonce: nonce,
      loadText: latestText,
    } : prev);
  }, [liveMessage, draftTextRef, nextNonceRef, sessionRef, setSession]);

  const onCancel = useCallback(() => {
    if (sessionRef.current?.saving) return;
    clearSession();
  }, [clearSession, sessionRef]);

  const onSubmit = useCallback(async (rawText: string, submitOptions?: { overwriteConflict?: boolean }): Promise<boolean> => {
    const current = sessionRef.current;
    if (!current || current.saving || readOnly || sharing || !enabled || current.scopeKey !== scopeKey) return false;
    const trimmed = rawText.trim();
    if (trimmed.length > BOT_GROUP_EDIT_TEXT_MAX_CHARS) {
      setSession(prev => prev && prev.token === current.token
        ? { ...prev, error: t('bots.groupChat.composer.tooLong', { max: BOT_GROUP_EDIT_TEXT_MAX_CHARS }) }
        : prev);
      return false;
    }
    if (trimmed.length === 0 && !current.hasAttachments) {
      setSession(prev => prev && prev.token === current.token
        ? { ...prev, error: t('bots.groupChat.server.edit.empty') }
        : prev);
      return false;
    }
    const overwrite = submitOptions?.overwriteConflict === true;
    if (current.conflict && !overwrite) {
      return false;
    }
    const retryPendingAttempt = Boolean(
      overwrite
      && current.attempt
      && current.attempt.text === trimmed
      && typeof current.conflict?.latestRevision === 'number'
      && current.conflict.latestRevision > current.attempt.expectedRevision
      && typeof current.conflict?.latestText === 'string'
      && current.conflict.latestText.trim() === trimmed,
    );
    const targetRevision = retryPendingAttempt
      ? current.attempt!.expectedRevision
      : overwrite && typeof current.conflict?.latestRevision === 'number'
        ? current.conflict.latestRevision
        : current.expectedRevision;
    const comparisonBaseline = overwrite && typeof current.conflict?.latestText === 'string'
      ? current.conflict.latestText
      : current.baselineText;
    if (!retryPendingAttempt && trimmed === comparisonBaseline.trim()) {
      clearSession();
      return true;
    }
    const editApi = window.electronAPI?.maker?.chatServer?.editMessage;
    if (typeof editApi !== 'function') {
      setSession(prev => prev && prev.token === current.token
        ? { ...prev, error: t('bots.groupChat.server.requestFailed') }
        : prev);
      return false;
    }
    const mode = classifyBotGroupMessageActiveWork(current.messageId, {
      speakers,
      assistantDeviceWaits,
      hasOpenPlan,
    });
    const rerunIfActive = retryPendingAttempt
      ? current.attempt!.rerunIfActive
      : mode === 'rerun'
        ? true
        : mode === 'stop_only'
          ? false
          : undefined;
    const clientId = retryPendingAttempt
      ? current.attempt!.clientId
      : current.attempt
        && current.attempt.text === trimmed
        && current.attempt.expectedRevision === targetRevision
        ? current.attempt.clientId
        : crypto.randomUUID();
    const attempt = { text: trimmed, expectedRevision: targetRevision, clientId, rerunIfActive };
    const owner = getDataOwnerGeneration();
    const token = current.token;
    setSession(prev => prev && prev.token === token
      ? { ...prev, saving: true, attempt, error: null }
      : prev);
    try {
      const result = await editApi({
        groupId,
        messageId: current.messageId,
        text: trimmed,
        expectedRevision: targetRevision,
        clientId,
        ...(rerunIfActive !== undefined ? { rerunIfActive } : {}),
      });
      if (!isDataOwnerGenerationCurrent(owner) || sessionRef.current?.token !== token) return false;
      if (result.ok) {
        clearSession();
        if (result.rerun === 'stop_timeout') {
          toast.info(t('bots.groupChat.server.edit.rerunPending'));
        } else if (result.rerun === 'blocked_by_plan') {
          toast.info(t('bots.groupChat.server.edit.rerunBlockedByPlan'));
        } else if (result.rerun === 'failed') {
          toast.warning(t('bots.groupChat.server.edit.rerunFailed'));
        }
        (onSavedRef.current ?? onSaved)?.();
        return true;
      }
      if (result.errorCode === 'MESSAGE_DELETED' || result.latestDeleted) {
        clearSession();
        toast.warning(t('bots.groupChat.server.edit.deleted'));
        (onSavedRef.current ?? onSaved)?.();
        return false;
      }
      if (threadAccessLost(result.errorCode) || result.errorCode === 'MESSAGE_NOT_EDITABLE') {
        clearSession();
        toast.warning(t(chatErrorKey(result.errorCode)));
        return false;
      }
      if (result.errorCode === 'REVISION_CONFLICT') {
        setSession(prev => prev && prev.token === token ? {
          ...prev,
          saving: false,
          attempt: null,
          conflict: {
            latestRevision: result.latestRevision,
            latestText: result.latestText,
          },
          error: null,
        } : prev);
        (onSavedRef.current ?? onSaved)?.();
        return false;
      }
      setSession(prev => prev && prev.token === token ? {
        ...prev,
        saving: false,
        error: t(chatErrorKey(result.errorCode)),
      } : prev);
      return false;
    } catch {
      if (!isDataOwnerGenerationCurrent(owner) || sessionRef.current?.token !== token) return false;
      setSession(prev => prev && prev.token === token ? {
        ...prev,
        saving: false,
        error: t('bots.groupChat.server.requestFailed'),
      } : prev);
      return false;
    }
  }, [assistantDeviceWaits, clearSession, enabled, groupId, hasOpenPlan, onSaved, onSavedRef, readOnly, scopeKey, sessionRef, setSession, sharing, speakers, t]);

  const activeWorkMode = useMemo<BotGroupEditActiveWorkMode>(
    () => (session
      ? classifyBotGroupMessageActiveWork(session.messageId, { speakers, assistantDeviceWaits, hasOpenPlan })
      : 'none'),
    [assistantDeviceWaits, hasOpenPlan, session, speakers],
  );

  const getDraftText = useCallback(() => draftTextRef.current, [draftTextRef]);

  const editSession = useMemo<BotGroupInlineEditProps | null>(() => {
    if (!session || session.scopeKey !== scopeKey || !enabled || readOnly || sharing
      || !liveMessage || !isBotGroupMessageEditable(liveMessage)) return null;
    return {
      messageId: session.messageId,
      baselineText: session.baselineText,
      hasAttachments: session.hasAttachments,
      saving: session.saving,
      conflict: session.conflict,
      error: session.error,
      activeWorkMode,
      loadNonce: session.loadNonce,
      loadText: session.loadText,
      getDraftText,
      onSubmit,
      onReloadLatest,
      onCancel,
      onDraftTextChange,
    };
  }, [activeWorkMode, enabled, getDraftText, liveMessage, onCancel, onDraftTextChange, onReloadLatest, onSubmit, readOnly, scopeKey, session, sharing]);

  return {
    editingMessageId: editSession?.messageId ?? null,
    startEdit,
    cancelEdit: onCancel,
    editSession,
  };
}
