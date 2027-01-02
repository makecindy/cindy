import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CornerDownLeft, Pencil } from 'lucide-react';

import { shouldCardShortcutYield } from '@/lib/editableKeyboardTarget';
import { useSplitPaneFocus } from '@/features/cc-agent/splitPaneFocus';
import { cn } from '@/lib/utils';
import { Tip } from '@/components/ui/tooltip';
import { FieldVoiceInputNotice } from '@/voice-input/FieldVoiceInputNotice';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { VoiceInputButton } from '@/voice-input/VoiceInputButton';
import { SendButton } from './SendButton';
import { ListComposerTextarea } from './ListComposerTextarea';
import { sixAnswerRows, useAnswerComposerExpanded } from './useAnswerComposerExpanded';
import { useCardInputDeviceActions } from './useCardInputDeviceActions';
import { useUnsentWork } from '@/lib/unsentWork';
import { formatPlanReviewFeedback, type PlanAnnotation } from './planAnnotations';

interface PlanActionCardProps {
  keyboardShortcutsEnabled?: boolean;
  inputDeviceActionsEnabled?: boolean;
  requestId: string;
  submitting?: boolean;
  approveBlocked?: boolean;
  onRespond: (requestId: string, approved: boolean, feedback?: string) => void;
  onCancel?: (requestId: string) => void;
  annotations?: PlanAnnotation[];
  hasNewComment?: boolean;
  commitAnnotations?: () => PlanAnnotation[] | null;
}

const EMPTY_PLAN_ANNOTATIONS: PlanAnnotation[] = [];

export function PlanActionCard({
  requestId, submitting: submitted = false, onRespond, onCancel, keyboardShortcutsEnabled: keyboardShortcutsRequested = true,
  inputDeviceActionsEnabled = false,
  approveBlocked = false,
  annotations: annotationsProp,
  hasNewComment = false,
  commitAnnotations,
}: PlanActionCardProps) {
  const { t } = useTranslation();
  const annotations = annotationsProp ?? EMPTY_PLAN_ANNOTATIONS;
  const hasAnnotations = hasNewComment || annotations.some((item) => item.comment.trim());
  const prepareFeedbackText = useCallback(
    (overall: string) => {
      const current = commitAnnotations ? commitAnnotations() : annotations;
      if (!current) return '';
      return formatPlanReviewFeedback(current, overall, {
        quoteLabel: t('newChat.planReview.feedbackQuoteLabel'),
        commentLabel: t('newChat.planReview.feedbackCommentLabel'),
      });
    },
    [commitAnnotations, annotations, t],
  );
  const paneFocused = useSplitPaneFocus();
  const keyboardShortcutsEnabled = keyboardShortcutsRequested && paneFocused;
  const [feedback, setFeedback] = useState('');
  const [isEditing, setIsEditing] = useState(false);
  const [voiceSubmitting, setVoiceSubmitting] = useState(false);
  const [voiceReleaseToSendActive, setVoiceReleaseToSendActive] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const sendButtonRef = useRef<HTMLButtonElement>(null);
  const feedbackRef = useRef(feedback);
  feedbackRef.current = feedback;
  useUnsentWork('question', Boolean(feedback.trim()) || hasNewComment);
  const voiceSubmitRef = useRef(false);
  const pendingVoiceFocusRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const voice = useFieldVoiceInput({
    draftKey: requestId,
    inputRef,
    inputElementKey: isEditing,
    value: feedback,
    onChange: (next) => {
      feedbackRef.current = next;
      setFeedback(next);
    },
    disabled: submitted,
    active: !submitted,
    enableShortcut: isEditing,
    enableLongPress: isEditing,
  });
  const voiceRef = useRef(voice);
  voiceRef.current = voice;

  const displayedFeedback = voice.displayText;
  const composerExpanded = useAnswerComposerExpanded(inputRef, displayedFeedback, sixAnswerRows);
  const voiceLocked = voice.isBusy || voiceSubmitting;

  useEffect(() => {
    if (!isEditing || !pendingVoiceFocusRef.current) return;
    pendingVoiceFocusRef.current = false;
    inputRef.current?.focus();
  }, [isEditing]);

  const handleApprove = useCallback(() => {
    if (submitted || approveBlocked || voiceSubmitRef.current) return;
    if (voiceRef.current.isBusy) void voiceRef.current.cancel();
    onRespond(requestId, true);
  }, [requestId, onRespond, submitted, approveBlocked]);

  const handleSubmitFeedback = useCallback(async () => {
    if (submitted || voiceSubmitRef.current) return;
    if (voiceRef.current.isBusy) {
      voiceSubmitRef.current = true;
      setVoiceSubmitting(true);
      try {
        const finalText = await voiceRef.current.stop();
        if (!mountedRef.current || finalText === null) return;
        const formatted = prepareFeedbackText(finalText);
        if (!formatted) return;
        onRespond(requestId, false, formatted);
      } finally {
        voiceSubmitRef.current = false;
        if (mountedRef.current) setVoiceSubmitting(false);
      }
      return;
    }
    const formatted = prepareFeedbackText(feedbackRef.current);
    if (!formatted) return;
    onRespond(requestId, false, formatted);
  }, [prepareFeedbackText, requestId, onRespond, submitted]);

  const handleCancel = useCallback(() => {
    if (submitted || !onCancel || voiceSubmitRef.current) return;
    if (voiceRef.current.isBusy) void voiceRef.current.cancel();
    onCancel(requestId);
  }, [requestId, onCancel, submitted]);

  const syncTextareaHeight = useCallback((el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = 'auto';
    const computedLineHeight = Number.parseFloat(window.getComputedStyle(el).lineHeight);
    const rowHeight =
      Number.isFinite(computedLineHeight) && computedLineHeight > 0 ? computedLineHeight : 22;
    const maxHeight = 6 * rowHeight;
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
  }, []);

  const handleFeedbackInput = useCallback(
    (e: React.FormEvent<HTMLTextAreaElement>) => {
      syncTextareaHeight(e.currentTarget);
    },
    [syncTextareaHeight],
  );

  useEffect(() => {
    if (isEditing) syncTextareaHeight(inputRef.current);
  }, [displayedFeedback, isEditing, syncTextareaHeight]);

  const handleFeedbackRowClick = useCallback(() => {
    if (submitted || voiceSubmitRef.current) return;
    setIsEditing(true);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [submitted]);

  const handleVoiceStart = useCallback((): boolean => {
    if (submitted || voiceSubmitRef.current) return false;
    if (!isEditing) {
      const started = voiceRef.current.start();
      if (!started) return false;
      pendingVoiceFocusRef.current = true;
      setIsEditing(true);
      return true;
    }
    return voiceRef.current.startFromButton();
  }, [isEditing, submitted]);

  useEffect(() => {
    if (!keyboardShortcutsEnabled) return;
    const handler = (e: KeyboardEvent) => {
      if (e.repeat || isEditing || submitted) return;
      if (e.key !== 'Enter' && e.key !== 'Escape') return;
      if (shouldCardShortcutYield(e, e.key === 'Escape' ? 'dismiss' : 'activate', cardRef.current)) return;
      if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        handleApprove();
      }
      if (e.key === 'Escape' && onCancel) {
        e.preventDefault();
        handleCancel();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [keyboardShortcutsEnabled, isEditing, submitted, handleApprove, handleCancel, onCancel]);

  const handleDeviceApprove = useCallback(() => {
    if (!isEditing) handleApprove();
  }, [isEditing, handleApprove]);
  const handleDeviceDecline = useCallback(() => {
    if (!isEditing) handleCancel();
  }, [isEditing, handleCancel]);
  useCardInputDeviceActions({
    enabled: inputDeviceActionsEnabled,
    cardRef,
    onApprove: handleDeviceApprove,
    onDecline: handleDeviceDecline,
  });

  const hasFeedbackText = displayedFeedback.trim().length > 0;

  return (
    <div
      ref={cardRef}
      className={cn(
        'flex w-full max-w-[914px] flex-col overflow-hidden rounded-xl border',
        'border-[var(--plan-card-border)] bg-[var(--plan-card-bg)]',
      )}
    >
      <button
        type="button"
        onClick={handleApprove}
        disabled={submitted || voiceLocked || approveBlocked}
        className={cn(
          'flex w-full items-center gap-2.5 border-b px-4 py-3.5 text-left',
          'border-[var(--plan-action-row-divider)]',
          'transition-colors hover:bg-[var(--plan-action-row-hover-bg)]',
          (submitted || voiceLocked || approveBlocked) && 'cursor-not-allowed opacity-60 hover:bg-transparent',
        )}
      >
        <span
          className="flex h-[20px] w-[20px] shrink-0 items-center justify-center rounded-full"
          style={{ backgroundColor: 'var(--plan-action-approve-icon-bg)' }}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="var(--plan-action-approve-icon-fg)"
            strokeWidth="3"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden
          >
            <polyline points="20 6 9 17 4 12" />
          </svg>
        </span>
        <span className="min-w-0 flex-1 text-14 font-normal text-[var(--plan-action-approve-text)]">
          {t('newChat.planReview.approve')}
        </span>
        {!isEditing && (
          <CornerDownLeft
            size={16}
            className="ml-auto shrink-0 translate-y-[0.5px] text-[var(--plan-action-approve-enter)]"
          />
        )}
      </button>

      <div className={isEditing ? 'p-3' : undefined}>
        <div
          data-testid={isEditing ? 'interaction-answer-composer' : undefined}
          className={cn(
            'flex w-full min-w-0',
            isEditing
              ? cn(
                  'gap-2 rounded-lg border border-[var(--plan-card-border)] bg-[var(--chat-input-bg)] focus-within:border-[var(--chat-input-border-focus)]',
                  composerExpanded ? 'flex-col p-3' : 'items-end py-2 pl-3 pr-2',
                )
              : 'items-center gap-2 pr-3',
          )}
        >
          {isEditing ? (
            <ListComposerTextarea
              ref={inputRef}
              value={displayedFeedback}
              readOnly={voiceLocked}
              onChange={(e) => {
                feedbackRef.current = e.target.value;
                setFeedback(e.target.value);
              }}
              onInput={handleFeedbackInput}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (!e.repeat) void handleSubmitFeedback();
                }
                if (e.key === 'Escape') {
                  if (e.repeat || voiceRef.current.isBusy || voiceSubmitRef.current) return;
                  e.preventDefault();
                  setIsEditing(false);
                  setFeedback('');
                }
              }}
              onBlur={() => {
                if (!feedbackRef.current && !voiceRef.current.isBusy) setIsEditing(false);
              }}
              placeholder={t('newChat.planReview.feedbackPlaceholder')}
              rows={1}
              disabled={submitted}
              className={cn(
                'min-h-[22px] min-w-0 resize-none bg-transparent text-14 outline-none',
                composerExpanded ? 'w-full' : 'my-[3px] flex-1',
                'text-[var(--plan-action-fb-text)]',
                'placeholder:text-[var(--plan-action-fb-placeholder)]',
                'leading-[1.571]',
                submitted && 'cursor-not-allowed opacity-60',
              )}
            />
          ) : (
            <button
              type="button"
              disabled={submitted}
              onClick={handleFeedbackRowClick}
              className={cn(
                'flex min-w-0 flex-1 items-center gap-2.5 px-4 py-3.5 text-left',
                'transition-colors hover:bg-[var(--plan-action-row-hover-bg)]',
                submitted && 'cursor-not-allowed opacity-60 hover:bg-transparent',
              )}
            >
              <Pencil size={16} className="shrink-0 text-[var(--plan-action-fb-icon)]" />
              <span className="flex-1 text-14 font-normal text-[var(--plan-action-fb-placeholder)]">
                {t('newChat.planReview.feedbackPlaceholder')}
              </span>
            </button>
          )}
          <div className={cn('flex items-center justify-end gap-2', isEditing && composerExpanded ? 'w-full' : 'shrink-0')}>
            <VoiceInputButton
              {...voice.buttonProps}
              onStart={handleVoiceStart}
              stopPropagation={!isEditing}
              testId="plan-feedback-voice"
              sendTargetRef={sendButtonRef}
              canReleaseToSend={isEditing && !submitted && !voiceSubmitting}
              releaseToSendActive={voiceReleaseToSendActive}
              onReleaseToSendChange={setVoiceReleaseToSendActive}
              onStopAndSend={handleSubmitFeedback}
            />
            {(isEditing || hasAnnotations) && (
              <Tip
                text={
                  voiceReleaseToSendActive
                    ? t('newChat.chatInput.voiceInput.releaseToSend')
                    : t('newChat.planReview.submitFeedbackAria')
                }
              >
                <SendButton
                  ref={sendButtonRef}
                  highlighted={voiceReleaseToSendActive}
                  onClick={() => void handleSubmitFeedback()}
                  disabled={
                    submitted ||
                    voiceSubmitting ||
                    (!voice.isBusy && !hasFeedbackText && !hasAnnotations)
                  }
                  ariaLabel={t('newChat.planReview.submitFeedbackAria')}
                />
              </Tip>
            )}
          </div>
        </div>
        {isEditing && (
          <FieldVoiceInputNotice
            {...voice.noticeProps}
            className="mt-2"
          />
        )}
      </div>
    </div>
  );
}
