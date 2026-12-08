/**
 * 群聊消息编辑状态机（主时间线与话题面板共用）。
 *
 * 负责：
 * - 单条消息的编辑生命周期（进入、修改、提交、取消）与账号/群/模式切换清理；
 * - 乐观并发控制（`expectedRevision`）与跨设备更新冲突（未改动时静默同步，已改动时保留输入并提供加载最新 / 覆盖保存）；
 * - 弱网/超时重试复用同一 `operationId`（仅内容与目标版本不变时）；
 * - 原消息被删除、群归档/解散、进入分享选择时自动退场；
 * - 群内任务联动提示：目标消息正有运行/排队/规划/选电脑中的工作时提醒用户保存会停掉当前回复。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  BOT_GROUP_EDIT_TEXT_MAX_CHARS,
  classifyBotGroupMessageActiveWork,
  isBotGroupMessageEditable,
  type BotGroupAssistantDeviceWait,
  type BotGroupEditActiveWorkMode,
  type BotGroupMessageView,
  type BotGroupSpeaker,
} from '../../../shared/botGroupChat';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { chatErrorKey } from './chatError';

export interface BotGroupEditConflict {
  latestRevision?: number;
  latestText?: string;
}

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
  onSubmit: (text: string, options?: { overwriteConflict?: boolean }) => Promise<boolean>;
  onReloadLatest: () => void;
  onCancel: () => void;
  onDraftTextChange?: (text: string) => void;
}

interface EditSession {
  token: number;
  messageId: string;
  expectedRevision: number;
  baselineText: string;
  hasAttachments: boolean;
  saving: boolean;
  attempt: { text: string; expectedRevision: number; clientId: string } | null;
  conflict: BotGroupEditConflict | null;
  error: string | null;
  loadNonce: number;
  loadText: string;
}

export function useBotGroupMessageEdit(options: {
  groupId: string;
  /** Resets active edit when switching group or thread root. */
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
  const [session, setSession] = useState<EditSession | null>(null);
  const sessionRef = useRef<EditSession | null>(null);
  sessionRef.current = session;
  const nextTokenRef = useRef(0);
  const nextNonceRef = useRef(0);
  const draftTextRef = useRef('');

  const clearSession = useCallback(() => {
    nextTokenRef.current += 1;
    sessionRef.current = null;
    setSession(null);
  }, []);

  // Reset when switching group/thread, becoming read-only, losing server support, or entering share mode.
  useEffect(() => {
    if (sessionRef.current) clearSession();
  }, [scopeKey, enabled, clearSession]);

  useEffect(() => {
    if ((readOnly || sharing) && sessionRef.current) clearSession();
  }, [readOnly, sharing, clearSession]);

  const liveMessage = useMemo(
    () => (session ? messages.find(item => item.id === session.messageId) : undefined),
    [messages, session],
  );

  // React to remote edits or deletions arriving while this message is being edited.
  useEffect(() => {
    const current = sessionRef.current;
    if (!current || !liveMessage) return;
    if (liveMessage.deleted) {
      if (!current.saving) {
        clearSession();
        toast.warning(t('bots.groupChat.server.edit.deleted'));
      }
      return;
    }
    const liveRevision = typeof liveMessage.revision === 'number' && liveMessage.revision > 0
      ? liveMessage.revision
      : 1;
    if (liveRevision <= current.expectedRevision) return;
    if (current.saving) return;
    const dirty = draftTextRef.current.trim() !== current.baselineText.trim();
    if (!dirty) {
      const nonce = ++nextNonceRef.current;
      draftTextRef.current = liveMessage.content;
      setSession(prev => prev && prev.token === current.token ? {
        ...prev,
        expectedRevision: liveRevision,
        baselineText: liveMessage.content,
        hasAttachments: (liveMessage.attachments?.length ?? 0) > 0,
        attempt: null,
        conflict: null,
        error: null,
        loadNonce: nonce,
        loadText: liveMessage.content,
      } : prev);
      return;
    }
    if (current.conflict?.latestRevision === liveRevision && current.conflict?.latestText === liveMessage.content) {
      return;
    }
    setSession(prev => prev && prev.token === current.token ? {
      ...prev,
      conflict: { latestRevision: liveRevision, latestText: liveMessage.content },
      error: null,
    } : prev);
  }, [liveMessage, clearSession, t]);

  const startEdit = useCallback((message: BotGroupMessageView) => {
    if (!enabled || readOnly || sharing) return;
    if (!isBotGroupMessageEditable(message)) return;
    if (sessionRef.current?.saving) return;
    const revision = typeof message.revision === 'number' && message.revision > 0 ? message.revision : 1;
    const token = ++nextTokenRef.current;
    const nonce = ++nextNonceRef.current;
    draftTextRef.current = message.content;
    setSession({
      token,
      messageId: message.id,
      expectedRevision: revision,
      baselineText: message.content,
      hasAttachments: (message.attachments?.length ?? 0) > 0,
      saving: false,
      attempt: null,
      conflict: null,
      error: null,
      loadNonce: nonce,
      loadText: message.content,
    });
  }, [enabled, readOnly, sharing]);

  const onDraftTextChange = useCallback((value: string) => {
    draftTextRef.current = value;
    setSession(prev => prev && prev.error ? { ...prev, error: null } : prev);
  }, []);

  const onReloadLatest = useCallback(() => {
    const current = sessionRef.current;
    if (!current || current.saving) return;
    const latestRevision = current.conflict?.latestRevision ?? liveMessage?.revision;
    const latestText = current.conflict?.latestText ?? liveMessage?.content;
    if (typeof latestRevision !== 'number' || typeof latestText !== 'string') return;
    const nonce = ++nextNonceRef.current;
    draftTextRef.current = latestText;
    setSession(prev => prev && prev.token === current.token ? {
      ...prev,
      expectedRevision: latestRevision,
      baselineText: latestText,
      hasAttachments: liveMessage ? (liveMessage.attachments?.length ?? 0) > 0 : prev.hasAttachments,
      attempt: null,
      conflict: null,
      error: null,
      loadNonce: nonce,
      loadText: latestText,
    } : prev);
  }, [liveMessage]);

  const onCancel = useCallback(() => {
    if (sessionRef.current?.saving) return;
    clearSession();
  }, [clearSession]);

  const onSubmit = useCallback(async (rawText: string, submitOptions?: { overwriteConflict?: boolean }): Promise<boolean> => {
    const current = sessionRef.current;
    if (!current || current.saving || readOnly || !enabled) return false;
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
    const targetRevision = overwrite && typeof current.conflict?.latestRevision === 'number'
      ? current.conflict.latestRevision
      : current.expectedRevision;
    const comparisonBaseline = overwrite && typeof current.conflict?.latestText === 'string'
      ? current.conflict.latestText
      : current.baselineText;
    if (trimmed === comparisonBaseline.trim()) {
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
    const clientId = current.attempt
      && current.attempt.text === trimmed
      && current.attempt.expectedRevision === targetRevision
      ? current.attempt.clientId
      : crypto.randomUUID();
    const attempt = { text: trimmed, expectedRevision: targetRevision, clientId };
    const owner = getDataOwnerGeneration();
    const token = current.token;
    setSession(prev => prev && prev.token === token
      ? { ...prev, saving: true, attempt, error: null }
      : prev);
    const rerunIfActive = classifyBotGroupMessageActiveWork(current.messageId, {
      speakers,
      assistantDeviceWaits,
      hasOpenPlan,
    }) === 'rerun';
    try {
      const result = await editApi({
        groupId,
        messageId: current.messageId,
        text: trimmed,
        expectedRevision: targetRevision,
        clientId,
        rerunIfActive,
      });
      if (!isDataOwnerGenerationCurrent(owner) || sessionRef.current?.token !== token) return false;
      if (result.ok) {
        clearSession();
        if (result.rerun === 'stop_timeout') {
          toast.info(t('bots.groupChat.server.edit.rerunPending'));
        } else if (result.rerun === 'blocked_by_plan') {
          toast.info(t('bots.groupChat.server.edit.rerunBlockedByPlan'));
        }
        onSaved?.();
        return true;
      }
      if (result.errorCode === 'MESSAGE_DELETED' || result.latestDeleted) {
        clearSession();
        toast.warning(t('bots.groupChat.server.edit.deleted'));
        onSaved?.();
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
        onSaved?.();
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
  }, [assistantDeviceWaits, clearSession, enabled, groupId, hasOpenPlan, onSaved, readOnly, speakers, t]);

  const activeWorkMode = useMemo<BotGroupEditActiveWorkMode>(
    () => (session
      ? classifyBotGroupMessageActiveWork(session.messageId, { speakers, assistantDeviceWaits, hasOpenPlan })
      : 'none'),
    [assistantDeviceWaits, hasOpenPlan, session, speakers],
  );

  const editSession = useMemo<BotGroupInlineEditProps | null>(() => {
    if (!session) return null;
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
      onSubmit,
      onReloadLatest,
      onCancel,
      onDraftTextChange,
    };
  }, [activeWorkMode, onCancel, onDraftTextChange, onReloadLatest, onSubmit, session]);

  return {
    editingMessageId: session?.messageId ?? null,
    startEdit,
    cancelEdit: onCancel,
    editSession,
  };
}
