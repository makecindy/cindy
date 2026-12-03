import { Button } from '@/components/ui/button';
/**
 * UserMessageEditBox
 * ---------------------------------------------------------------------------
 * edit-last-message: 最后一条 user 消息的 inline 编辑态(Codex 同款交互)。
 *
 * UserMessage 点铅笔后原地把文本气泡替换成本组件:textarea 预填原文 +
 * 右下 [取消][发送]。运行中点铅笔不中断当前 turn(interrupt 终止性、无恢复
 * 原语):中断、rewind 与重发都只在点「发送」时执行,取消对运行中的 turn 与
 * 对话历史都零副作用(原样恢复)。
 *
 * 发送时序:若 renderer 观察到 sessionRunning,先经 onRequestStop 中断,
 * 挂起等 idle(spinner 常亮),翻 false 后由 effect 接力提交,15s 超时兜底
 * 报错退回编辑态。main 侧
 * isTurnRunning 与 renderer 状态的毫秒级尾差由
 * commitEditAndResendWithRunningRetry 的有限重试消化。
 *
 * 文件回滚提示:mount 时静默跑一次 rewindPreview(dryRun)。上一轮有文件改动
 * 时在按钮左侧给一行小字;conversation-only 时明确告诉用户文件不会恢复,
 * 避免静默叠加旧改动。preview 失败不阻塞发送。
 *
 * 键盘:Enter 发送(与主 composer 一致)、Shift+Enter 换行、Esc 取消。
 * 附件:v1 不支持编辑态增删,原消息附件由编排层原样重建重发(chips 在
 * UserMessage 里保持只读展示)。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  findSlashCommandToken,
  isSlashCommandRuntimeAlias,
  leadingSlashCommandRange,
  restoreSlashCommandRuntimeAlias,
  slashCommandRangeCoversToken,
} from '@cindy/maker-shared/composer-palette';
import { cn } from '@/lib/utils';
import { ListComposerTextarea } from '@/components/new-chat/ListComposerTextarea';
import { toast } from '@/lib/toast';
import { ApiError } from '@/lib/httpClient';
import { rewindPreview } from '@/lib/sessionService';
import {
  readSendFollowCancelGeneration,
  tryRequestFollowLatest,
} from '@/components/chat/autoFollowIntent';
import { commitEditAndResendWithRunningRetry } from '@/lib/editLastUserMessage';
import type { RewindDraftImage } from '@/lib/rewindDraftAttachments';
import type { FileRef, PastedTextRange, SlashCommandRange } from '@/lib/imageRef';
import type { AgentInputReference } from '../../../shared/agentInputQueue';
import { FieldVoiceInputNotice } from '@/voice-input/FieldVoiceInputNotice';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { VoiceInputButton } from '@/voice-input/VoiceInputButton';

// 运行中发送的等待兜底:stop 发出后 renderer 迟迟观察不到 idle(远端断链、
// stop 丢失等)时,超过该时长报错退回编辑态,不让 spinner 永转。
const STOP_WAIT_TIMEOUT_MS = 15_000;

interface UserMessageEditBoxProps {
  sessionId: string;
  /** clientId of the message being edited (rewind target). */
  messageClientId: string;
  /** 原消息文本 — 预填进 textarea。 */
  initialText: string;
  /**
   * 可见文本未编辑时实际提交的原文。引用消息用它保留私有 marker / 交错顺序，
   * 同时 textarea 只展示剥过 marker 的 initialText。
   */
  initialSubmitText?: string;
  /** 原消息附件 — 只透传给编排层重建重发,本组件不渲染。 */
  images?: readonly RewindDraftImage[];
  files?: readonly FileRef[];
  /** Session workingDir(UserMessage prop)— session 行缺 workingDir 时兜底。 */
  workingDir: string;
  /** 原消息带「选中引用」编码标志(引用胶囊渲染门控)。可见文本未修改时
   *  原样携带；一旦编辑成 markerless 文本就移除，避免手写 blockquote 被误解析。 */
  quotesEncoded?: boolean;
  /** 原消息语义引用 range；可见文本未修改时原样携带。 */
  agentReferences?: readonly AgentInputReference[];
  /** 原消息长粘贴 range；可见文本未修改时原样携带。 */
  pastedTextRanges?: readonly PastedTextRange[];
  /** 原消息 slash range；undefined 表示旧消息缺少显式 marker，空数组也需保留。 */
  slashCommandRanges?: readonly SlashCommandRange[];
  /** 会话是否有 in-flight turn(renderer 视角)。发送时若为 true,先经
   *  onRequestStop 中断,再挂起等它翻 false 后提交。 */
  sessionRunning?: boolean;
  /** 目标消息是否仍处于乐观未落库态(任务/worktree 创建中、agent 启动中、
   *  远端发件箱在途等)。为 true 时点发送先挂起等落库确认,不得提前 stop 或
   *  rewind,避免把未落库消息误报为「已有更新的消息」或退回队列丢失编辑。 */
  isPendingPersist?: boolean;
  /** 发送时中断运行中 turn 的回调(UserMessage 注入,Stop 按钮同款语义,
   *  含"有队列则暂停队列"分支)。 */
  onRequestStop: () => void;
  /** 取消编辑(未发生任何副作用)。 */
  onCancel: () => void;
  /** rewind + 重发已成功发起,父组件退出编辑态。 */
  onSent: () => void;
  /**
   * 提交覆盖(被拦消息专用):被意识钩子拦下的消息从未落库、无 turn 可 rewind,
   * 常规 rewind 提交会抛 EDIT_NOT_LAST_MESSAGE。给它时 doCommit 改调本回调
   * (普通重发,失败抛错保留编辑态),不走 rewind 链路。
   */
  onCommitOverride?: (submission: {
    text: string;
    quotesEncoded?: boolean;
    agentReferences?: AgentInputReference[];
    pastedTextRanges?: PastedTextRange[];
    slashCommandRanges?: SlashCommandRange[];
  }) => Promise<void>;
}

export function UserMessageEditBox({
  sessionId,
  messageClientId,
  initialText,
  initialSubmitText,
  images,
  files,
  workingDir,
  quotesEncoded,
  agentReferences,
  pastedTextRanges,
  slashCommandRanges,
  sessionRunning,
  isPendingPersist,
  onRequestStop,
  onCancel,
  onSent,
  onCommitOverride,
}: UserMessageEditBoxProps) {
  const { t } = useTranslation();
  const [text, setText] = useState(initialText);
  const [submitting, setSubmitting] = useState(false);
  const [stoppingVoice, setStoppingVoice] = useState(false);
  // state 版本驱动 UI(按钮 disable / spinner);ref 版本是同步防重入守卫——
  // rewindCommit 不幂等(第二次会打在已软删的消息上),不能赌 state 更新时序。
  const submittingRef = useRef(false);
  // 未落库 / 运行中发送的挂起标记:先等 isPendingPersist 翻 false,再等
  // sessionRunning 翻 false,随后由 effect 接力提交。
  const pendingSendRef = useRef(false);
  const pendingCommitTextRef = useRef<string | null>(null);
  const pendingStopRequestedRef = useRef(false);
  const pendingWaitKindRef = useRef<'persist' | 'stop' | null>(null);
  const waitTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // null = preview 未返回/失败(不显示提示)。
  const [rollbackHint, setRollbackHint] = useState<
    { kind: 'files'; count: number } | { kind: 'conversation-only' } | null
  >(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const voice = useFieldVoiceInput({
    draftKey: `user-msg-edit:${sessionId}:${messageClientId}`,
    inputRef: textareaRef,
    value: text,
    onChange: (next) => setText(next),
    disabled: submitting,
  });

  // 静默 preview 文件回滚影响。失败/软拒绝都归 null(不提示、不阻塞)。
  // 依赖里带 sessionRunning / isPendingPersist:未落库或运行中先跳过,
  // 等落库且停稳后重跑一次补齐提示。
  useEffect(() => {
    if (sessionRunning || isPendingPersist) return;
    let cancelled = false;
    rewindPreview(sessionId, messageClientId)
      .then((result) => {
        if (cancelled) return;
        const fileCount = result.filesChanged?.length ?? 0;
        if (result.canRewind && fileCount > 0) {
          setRollbackHint({ kind: 'files', count: fileCount });
        } else if (result.canRewind && result.conversationOnly) {
          setRollbackHint({ kind: 'conversation-only' });
        }
      })
      .catch(() => {
        // preview 只是提示性信息,静默失败。
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, messageClientId, sessionRunning, isPendingPersist]);

  // autofocus + 光标置尾(Codex 同款),只在 mount 时跑一次。
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  // autosize:高度跟随内容,上限交给 CSS max-h(超出转内部滚动)。
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [voice.displayText]);

  const hasAttachments = (images?.length ?? 0) > 0 || (files?.length ?? 0) > 0;
  const busy = submitting || stoppingVoice;
  const canSend = (voice.displayText.trim().length > 0 || hasAttachments) && !busy;

  const startWaitTimeout = useCallback((kind: 'persist' | 'stop') => {
    if (waitTimeoutRef.current) clearTimeout(waitTimeoutRef.current);
    pendingWaitKindRef.current = kind;
    waitTimeoutRef.current = setTimeout(() => {
      if (!pendingSendRef.current) return;
      pendingSendRef.current = false;
      pendingCommitTextRef.current = null;
      pendingStopRequestedRef.current = false;
      const waitKind = pendingWaitKindRef.current;
      pendingWaitKindRef.current = null;
      waitTimeoutRef.current = null;
      submittingRef.current = false;
      setSubmitting(false);
      toast.error(
        waitKind === 'persist'
          ? t('chat.userMessage.editPendingPersist')
          : t('chat.userMessage.editStopTimeout'),
      );
    }, STOP_WAIT_TIMEOUT_MS);
  }, [t]);

  // 真正执行 rewind + 重发。前提:renderer 已观察到消息落库且会话 idle(main 侧
  // 守卫的毫秒级尾差由 WithRunningRetry 内部有限重试消化;若 renderer 尚未观察到
  // running 但 main 正在跑,首次 SESSION_RUNNING 会补发一次 onRequestStop)。
  const doCommit = useCallback(async (overrideText?: string, stopAlreadyRequested = false) => {
    const commitText = overrideText ?? text;
    try {
      const visibleTextUnchanged = commitText === initialText;
      const originalWireText = initialSubmitText ?? initialText;
      const originalHadConfirmedRange = slashCommandRangeCoversToken(
        slashCommandRanges,
        findSlashCommandToken(originalWireText),
      );
      const submitText = visibleTextUnchanged
        ? originalWireText
        : restoreSlashCommandRuntimeAlias(originalWireText, commitText, slashCommandRanges);
      const preserveQuoteMetadata = quotesEncoded && visibleTextUnchanged;
      const preservedAgentReferences =
        visibleTextUnchanged && agentReferences && agentReferences.length > 0
          ? [...agentReferences]
          : undefined;
      const preservedPastedTextRanges =
        visibleTextUnchanged && pastedTextRanges && pastedTextRanges.length > 0
          ? [...pastedTextRanges]
          : undefined;
      const rebuiltSlashRange = leadingSlashCommandRange(submitText);
      const submitTokenIsRuntimeAlias = rebuiltSlashRange
        ? isSlashCommandRuntimeAlias(submitText.slice(rebuiltSlashRange.start, rebuiltSlashRange.end))
        : false;
      const preservedSlashCommandRanges = visibleTextUnchanged && slashCommandRanges !== undefined
        ? [...slashCommandRanges]
        : submitTokenIsRuntimeAlias && originalHadConfirmedRange && rebuiltSlashRange
          ? [rebuiltSlashRange]
          : undefined;
      const followStartGeneration = readSendFollowCancelGeneration(sessionId);
      // 点发送就跟底。等受理会让阅读历史时的残留上翻把票作废。
      tryRequestFollowLatest({
        sourceSessionId: sessionId,
        currentSessionId: sessionId,
        startGeneration: followStartGeneration,
      });
      if (onCommitOverride) {
        // 被拦消息:普通重发(不 rewind)。失败抛错落入下方 catch 保留编辑态。
        await onCommitOverride({
          text: submitText,
          ...(preserveQuoteMetadata ? { quotesEncoded: true } : {}),
          ...(preservedAgentReferences ? { agentReferences: preservedAgentReferences } : {}),
          ...(preservedPastedTextRanges ? { pastedTextRanges: preservedPastedTextRanges } : {}),
          ...(preservedSlashCommandRanges !== undefined ? { slashCommandRanges: preservedSlashCommandRanges } : {}),
        });
      } else {
        await commitEditAndResendWithRunningRetry({
          sessionId,
          clientId: messageClientId,
          text: submitText,
          images,
          files,
          fallbackWorkingDir: workingDir,
          ...(preserveQuoteMetadata ? { quotesEncoded: true } : {}),
          ...(preservedAgentReferences ? { agentReferences: preservedAgentReferences } : {}),
          ...(preservedPastedTextRanges ? { pastedTextRanges: preservedPastedTextRanges } : {}),
          ...(preservedSlashCommandRanges !== undefined ? { slashCommandRanges: preservedSlashCommandRanges } : {}),
          ...(rollbackHint?.kind === 'conversation-only' ? { allowFileRestore: false } : {}),
          ...(!stopAlreadyRequested ? { onSessionRunning: onRequestStop } : {}),
        });
      }
      submittingRef.current = false;
      setSubmitting(false);
      onSent();
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'UNKNOWN';
      const msg =
        code === 'SESSION_RUNNING'
          ? t('chat.userMessage.editStopTimeout')
          : code === 'EDIT_MESSAGE_NOT_PERSISTED'
            ? t('chat.userMessage.editPendingPersist')
            : code === 'EDIT_QUEUE_NOT_EMPTY'
              ? t('chat.userMessage.editQueueNotEmpty')
              : code === 'EDIT_NOT_LAST_MESSAGE' || code === 'REWIND_TARGET_NOT_LATEST'
                ? t('chat.userMessage.editNotLast')
                : code === 'NO_LIVE_QUERY'
                  ? t('chat.rewind.errors.noLiveQuery')
                  : code === 'NO_PRIOR_ASSISTANT'
                    ? t('chat.rewind.errors.noPriorAssistantCommit')
                    : t('chat.userMessage.editFailed');
      toast.error(msg);
      // 保持编辑态(文本不丢),用户可重试或取消。
      submittingRef.current = false;
      setSubmitting(false);
    }
  }, [sessionId, messageClientId, text, initialText, initialSubmitText, images, files, workingDir, quotesEncoded, agentReferences, pastedTextRanges, slashCommandRanges, rollbackHint, onRequestStop, onSent, onCommitOverride, t]);

  const handleSend = useCallback(async () => {
    if (!canSend || submittingRef.current) return;
    submittingRef.current = true;
    let finalText = text;
    if (voice.isBusy) {
      setStoppingVoice(true);
      try {
        const stoppedText = await voice.stop();
        if (stoppedText === null) {
          submittingRef.current = false;
          return;
        }
        finalText = stoppedText;
      } finally {
        setStoppingVoice(false);
      }
      if (!finalText.trim() && !hasAttachments) {
        submittingRef.current = false;
        return;
      }
    }
    setSubmitting(true);
    if (isPendingPersist && !onCommitOverride) {
      // 目标消息尚未落库(刚发任务、worktree 创建中、agent 启动中或远端发件箱在途):
      // 先等落库确认(isPendingPersist 翻 false),不提前 stop(否则 pre-persist turn
      // 会退回 pendingQueue 并撤掉气泡导致编辑内容丢失),也不提前查库误报「已有新消息」。
      pendingCommitTextRef.current = finalText;
      pendingSendRef.current = true;
      pendingStopRequestedRef.current = false;
      startWaitTimeout('persist');
      return;
    }
    if (sessionRunning) {
      // 运行中发送:此刻才中断当前 turn(点铅笔不中断),挂起等 renderer
      // 观察到 idle(sessionRunning 翻 false → 下方 effect 接力提交)。15s 兜底:
      // stop 一直没生效(远端断链等)则报错退回编辑态,文本不丢。
      onRequestStop();
      pendingCommitTextRef.current = finalText;
      pendingSendRef.current = true;
      pendingStopRequestedRef.current = true;
      startWaitTimeout('stop');
      return;
    }
    void doCommit(finalText, false);
  }, [canSend, text, voice.isBusy, voice.stop, hasAttachments, isPendingPersist, onCommitOverride, sessionRunning, onRequestStop, startWaitTimeout, doCommit]);

  // 等待落库与停止的接力:先等 isPendingPersist 翻 false,若此时会话正在跑则发一次
  // stop 并等 sessionRunning 翻 false,随后提交。
  useEffect(() => {
    if (!pendingSendRef.current) return;
    if (isPendingPersist && !onCommitOverride) return;
    if (sessionRunning) {
      if (!pendingStopRequestedRef.current) {
        pendingStopRequestedRef.current = true;
        onRequestStop();
        startWaitTimeout('stop');
      }
      return;
    }
    const stopAlreadyRequested = pendingStopRequestedRef.current;
    pendingSendRef.current = false;
    pendingStopRequestedRef.current = false;
    pendingWaitKindRef.current = null;
    const queuedText = pendingCommitTextRef.current ?? undefined;
    pendingCommitTextRef.current = null;
    if (waitTimeoutRef.current) {
      clearTimeout(waitTimeoutRef.current);
      waitTimeoutRef.current = null;
    }
    void doCommit(queuedText, stopAlreadyRequested);
  }, [isPendingPersist, onCommitOverride, sessionRunning, onRequestStop, startWaitTimeout, doCommit]);

  // 卸载时清理等待定时器(挂起的发送随组件一起消亡,不落孤儿 toast)。
  useEffect(
    () => () => {
      if (waitTimeoutRef.current) clearTimeout(waitTimeoutRef.current);
    },
    [],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Escape') {
        if (voice.isBusy) return;
        e.preventDefault();
        if (!busy) onCancel();
        return;
      }
      // Enter 发送 / Shift+Enter 换行 — 与主 composer 的提交习惯一致。
      // IME 组合中的 Enter(选字)不触发发送。
      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        void handleSend();
      }
    },
    [voice.isBusy, busy, onCancel, handleSend],
  );

  return (
    <div
      className={cn(
        'w-full rounded-xl',
        'border border-[var(--msg-user-border)]',
        'bg-[var(--msg-user-bg)]',
        'px-4 pt-3 pb-2.5',
      )}
    >
      <ListComposerTextarea
        ref={textareaRef}
        value={voice.displayText}
        readOnly={voice.isBusy}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={handleKeyDown}
        disabled={submitting}
        spellCheck={false}
        rows={1}
        className={cn(
          'chat-content-text block w-full resize-none outline-none border-none bg-transparent p-0',
          'max-h-[40vh] overflow-y-auto',
          'text-15 font-normal leading-[1.6] text-[var(--msg-user-text)]',
          'disabled:opacity-60',
        )}
      />
      <FieldVoiceInputNotice {...voice.noticeProps} className="mt-1.5" />
      <div className="mt-2 flex items-center justify-end gap-2">
        {rollbackHint?.kind === 'files' && (
          <span className="min-w-0 flex-1 truncate text-left text-11 text-[var(--text-tertiary)]">
            {t('chat.userMessage.editRollbackHint', { count: rollbackHint.count })}
          </span>
        )}
        {rollbackHint?.kind === 'conversation-only' && (
          <span className="min-w-0 flex-1 truncate text-left text-11 text-[var(--text-tertiary)]">
            {t('chat.userMessage.editConversationOnlyHint')}
          </span>
        )}
        <VoiceInputButton {...voice.buttonProps} testId="user-message-edit-voice" tipSide="top" />
        <Button
          variant="secondary"
          size="sm"
          compact
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="shrink-0"
        >
          {t('chat.userMessage.editCancel')}
        </Button>
        <Button
          variant="cta"
          size="sm"
          compact
          loading={busy}
          type="button"
          onClick={() => void handleSend()}
          disabled={!canSend}
          className="shrink-0"
        >
          {t('chat.userMessage.editSend')}
        </Button>
      </div>
    </div>
  );
}
