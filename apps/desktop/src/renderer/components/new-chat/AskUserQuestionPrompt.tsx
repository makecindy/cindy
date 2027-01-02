import {
  askAnswerError,
  askQuestionOptions,
  parseRecommendedOptionLabel,
  answerKey,
  type AskQuestionContextTarget,
} from "@cindy/maker-shared";
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { AskOptionRecommendationBadge } from '@/components/chat/AskOptionRecommendation';
import { Spinner } from '@/components/ui/spinner';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  type TextareaHTMLAttributes,
} from 'react';
import { useTranslation } from 'react-i18next';
import { withdrawnQuestionDraftText } from '@cindy/maker-shared/interaction';
import { ArrowUpRight, Check, ChevronLeft, ChevronRight, ImagePlus, Minus } from 'lucide-react';

import { InteractionPromptCardShell } from '@/components/interaction-portal';
import { ChatSessionFileProvider, useChatSessionFile, useChatSessionFileValue } from '@/components/chat/ChatSessionFileContext';
import { MarkdownRenderer, QuestionReferenceText } from '@/components/chat/MarkdownRenderer';
import { hasOpenLightboxLayer } from '@/lib/lightboxLayer';
import { Tip } from '@/components/ui/tooltip';
import { useAutoResize } from '@/hooks/useAutoResize';
import { getVoiceInputSettings, useVoiceInputSettings } from '@/hooks/useVoiceInputSettings';
import { shouldCardShortcutYield } from '@/lib/editableKeyboardTarget';
import { useSplitPaneFocus } from '@/features/cc-agent/splitPaneFocus';
import type { AttachedFile } from '@/lib/fileTypes';
import { cn } from '@/lib/utils';
import type { AskUserDraft, AskUserViewerState, PendingAskUser } from '@/lib/makerChatStore';
import { VoiceInputButton } from '@/voice-input/VoiceInputButton';
import { useVoiceMicrophonePermissionPrompt } from '@/voice-input/useVoiceMicrophonePermissionPrompt';
import { formatVoiceInputShortcut, isVoiceInputShortcutMatch } from '@/voice-input/shortcut';
import { createComposerLongPressVoiceGesture, isComposerLongPressVoiceReady } from '@/voice-input/composerLongPressGesture';
import { nextAskUserVoiceShortcutOrder, registerAskUserVoiceShortcutCard } from './askUserVoiceShortcutOwner';
import { AttachmentRejectionStrip, ThumbnailStrip } from './ComposerAttachments';
import { CreateAgentSendIcon } from './SendButton';
import { useAnswerComposerExpanded } from './useAnswerComposerExpanded';
import { useAskUserDictation } from './useAskUserDictation';
import { extractClipboardImageSources, useQuestionImageAttachments } from './useQuestionImageAttachments';
import { VoiceInputStatusNotice } from '@/voice-input/VoiceInputStatusNotice';
import { parseVoiceQuestionSelection, type VoiceQuestionBridge, type VoiceQuestionTarget } from './voiceQuestionSelection';

const ASK_USER_ANSWER_MAX_HEIGHT_PX = 148;
const askAnswerMaxHeight = () => ASK_USER_ANSWER_MAX_HEIGHT_PX;

function isImeComposingKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean {
  return event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
}

interface AutoGrowingAnswerTextareaProps extends Omit<
  TextareaHTMLAttributes<HTMLTextAreaElement>,
  'value'
> {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  voice?: ReturnType<typeof useAskUserDictation>;
}

function AutoGrowingAnswerTextarea({
  textareaRef,
  value,
  className,
  voice,
  ...props
}: AutoGrowingAnswerTextareaProps) {
  useAutoResize(textareaRef, value, ASK_USER_ANSWER_MAX_HEIGHT_PX);
  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  useEffect(() => {
    const field = textareaRef.current;
    if (!field) return;
    let pointerId: number | null = null;
    const gesture = createComposerLongPressVoiceGesture({
      getState: () => voiceRef.current?.state ?? 'idle',
      start: () => voiceRef.current?.start() ?? false,
      stop: async () => { await voiceRef.current?.stop(); },
      onHoldStart: () => {
        if (pointerId !== null) {
          try { field.setPointerCapture(pointerId); } catch { }
        }
      },
      onHoldEnd: () => {
        if (pointerId !== null && field.hasPointerCapture?.(pointerId)) field.releasePointerCapture(pointerId);
        pointerId = null;
      },
    });
    const press = (event: PointerEvent) => {
      if (!voiceRef.current || field.readOnly || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      if (event.pointerType && event.pointerType !== 'mouse') return;
      if (getVoiceInputSettings().composerLongPressEnabled === false || !isComposerLongPressVoiceReady()) return;
      pointerId = event.pointerId;
      gesture.press({ x: event.clientX, y: event.clientY });
    };
    const move = (event: PointerEvent) => {
      if (event.pointerId === pointerId) gesture.move({ x: event.clientX, y: event.clientY });
    };
    const release = () => { gesture.release(); pointerId = null; };
    const dragStart = (event: DragEvent) => {
      if (gesture.isHolding()) event.preventDefault();
      else release();
    };
    field.addEventListener('pointerdown', press);
    field.addEventListener('dragstart', dragStart);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    window.addEventListener('blur', release);
    return () => {
      field.removeEventListener('pointerdown', press);
      field.removeEventListener('dragstart', dragStart);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
      window.removeEventListener('blur', release);
      gesture.dispose();
    };
  }, [textareaRef]);

  return (
    <textarea
      {...props}
      ref={textareaRef}
      rows={1}
      value={value}
      className={cn('resize-none', className)}
    />
  );
}

interface AskUserQuestionPromptProps {
  keyboardShortcutsEnabled?: boolean;
  showShortcutHints?: boolean;
  voiceBridge?: VoiceQuestionBridge;
  voiceShortcutPreferred?: boolean;
  hostVisible?: boolean;
  allowImageAttachments?: boolean;
  sessionId?: string;
  workingDir?: string;
  remoteHostId?: string | null;
  pending: PendingAskUser;
  pendingQuestions?: PendingAskUser[];
  onSelectQuestion?: (requestId: string) => void;
  sourceContextTarget?: AskQuestionContextTarget | null;
  onJumpToMessage?: (clientId: string) => void;
  onAnswer: (
    requestId: string,
    answers: Record<string, string>,
    optionsOrAttachments?: AttachedFile[] | { dismissed?: boolean; skippedKeys?: string[]; attachments?: AttachedFile[] },
  ) => void;
  viewerState: AskUserViewerState;
  onViewerStateChange: (next: AskUserViewerState) => void;
  draft: AskUserDraft | null;
  onDraftChange: (next: AskUserDraft | null) => void;
}

export function AskUserQuestionPrompt({
  sessionId,
  workingDir,
  remoteHostId,
  ...props
}: AskUserQuestionPromptProps) {
  const inheritedFileContext = useChatSessionFile();
  const ownFileContext = useChatSessionFileValue(sessionId, workingDir ?? '', remoteHostId);
  const fileContext = workingDir === undefined && inheritedFileContext.sessionId === sessionId
    ? inheritedFileContext : ownFileContext;
  const questionsIdentity = props.pending.questions.map((question) => [
    question.id,
    question.question,
    question.header,
    question.multiSelect,
    question.answerConstraints,
    (question.options ?? []).map((option) => [option.label, option.description, option.preview]),
  ]);
  const formKey = JSON.stringify([sessionId, props.pending.requestId, questionsIdentity]);
  return <ChatSessionFileProvider value={fileContext}>
    <AskUserQuestionForm key={formKey} sessionId={sessionId} {...props} />
  </ChatSessionFileProvider>;
}

function AskUserQuestionForm({
  keyboardShortcutsEnabled: keyboardShortcutsRequested = true,
  showShortcutHints = true,
  sessionId,
  allowImageAttachments = false,
  pending,
  pendingQuestions,
  onSelectQuestion,
  sourceContextTarget,
  onJumpToMessage,
  onAnswer,
  viewerState,
  onViewerStateChange,
  draft,
  onDraftChange,
  voiceBridge,
  voiceShortcutPreferred = false,
  hostVisible = true,
}: AskUserQuestionPromptProps) {
  const { t } = useTranslation();
  const paneFocused = useSplitPaneFocus();
  const keyboardShortcutsEnabled = keyboardShortcutsRequested && paneFocused;
  const fileContext = useChatSessionFile();
  const { requestId, questions } = pending;
  const totalQuestions = questions.length;
  const queueIndex = pendingQuestions?.findIndex((q) => q.requestId === requestId) ?? -1;
  const hasPendingQueue = Boolean(
    pending.delivery === 'async' && pendingQuestions && pendingQuestions.length > 1 && onSelectQuestion,
  );
  const queueRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const queue = queueRef.current;
    const chip = queue?.querySelector('[aria-selected="true"]');
    if (!queue || !chip || queue.scrollWidth <= queue.clientWidth) return;
    const rowBounds = queue.getBoundingClientRect();
    const chipBounds = chip.getBoundingClientRect();
    if (chipBounds.left < rowBounds.left) {
      queue.scrollLeft += chipBounds.left - rowBounds.left;
    } else if (chipBounds.right > rowBounds.right) {
      queue.scrollLeft += chipBounds.right - rowBounds.right;
    }
  }, [hasPendingQueue, queueIndex, requestId, viewerState]);
  const [openPreviewSources, setOpenPreviewSources] = useState<ReadonlySet<string>>(() => new Set());
  const referencePreviewOpen = openPreviewSources.size > 0;
  const setPreviewSourceOpen = useCallback((source: string, open: boolean) => {
    setOpenPreviewSources((prev) => {
      if (prev.has(source) === open) return prev;
      const next = new Set(prev);
      if (open) next.add(source);
      else next.delete(source);
      return next;
    });
  }, []);
  const handleQuestionPreviewOpenChange = useCallback(
    (open: boolean) => setPreviewSourceOpen('question', open),
    [setPreviewSourceOpen],
  );
  const [voiceFeedback, setVoiceFeedback] = useState<'hint' | 'confirm' | 'ambiguous' | 'unknown' | 'cancelled'>('hint');
  const voiceRevision = useRef(0);

  const [currentIndex, setCurrentIndex] = useState<number>(() =>
    draft && draft.requestId === requestId ? Math.min(draft.currentIndex, Math.max(0, questions.length - 1)) : 0,
  );
  const [answers, setAnswers] = useState<Record<string, string>>(() =>
    draft && draft.requestId === requestId ? draft.answers : {},
  );
  const [skippedKeys, setSkippedKeys] = useState<Set<string>>(() =>
    new Set(draft && draft.requestId === requestId ? draft.skippedKeys ?? [] : []),
  );
  const [confirmedKeys, setConfirmedKeys] = useState<Set<string>>(() =>
    new Set(draft && draft.requestId === requestId ? draft.confirmedKeys ?? [] : []),
  );
  const [selectedLabels, setSelectedLabels] = useState<Set<string>>(() => new Set(draft?.selectedLabels ?? []));
  const [customInput, setCustomInput] = useState(draft?.customInput ?? '');
  const [showCustomInput, setShowCustomInput] = useState(
    () => draft?.showCustomInput === true || (draft?.requestId === requestId && (draft.attachments?.length ?? 0) > 0),
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const startedRef = useRef(draft?.started === true);
  const currentQ = questions[currentIndex];
  const isWithdrawn = Boolean(pending.withdrawalReason);
  const isMultiSelect = !isWithdrawn && currentQ?.multiSelect === true;
  const options = isWithdrawn ? [] : askQuestionOptions(currentQ);
  const pageIndicator = totalQuestions > 1 ? `${currentIndex + 1}/${totalQuestions}` : undefined;
  const combinedAnswersEnabled = !currentQ?.answerConstraints;
  const imageAttachmentsEnabled = Boolean(allowImageAttachments && pending.delivery === 'async' && combinedAnswersEnabled);
  const existingAnswer = currentQ ? answers[answerKey(currentQ)] : undefined;
  const seedSingleSelectionFromExisting = useCallback(() => {
    if (
      combinedAnswersEnabled &&
      !isMultiSelect &&
      !isWithdrawn &&
      existingAnswer !== undefined &&
      options.some((opt) => opt.label === existingAnswer)
    ) {
      setSelectedLabels((prev) => (prev.size > 0 ? prev : new Set([existingAnswer])));
    }
  }, [combinedAnswersEnabled, existingAnswer, isMultiSelect, isWithdrawn, options]);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const dragCounterRef = useRef(0);
  const [isDragOver, setIsDragOver] = useState(false);

  const draftRef = useRef<AskUserDraft>({ requestId, currentIndex, answers });
  const markStarted = useCallback(() => {
    startedRef.current = true;
    onDraftChange({ ...draftRef.current, started: true });
  }, [onDraftChange]);
  const {
    attachments: attachedImages,
    attachmentsRef: attachedImagesRef,
    rejections: imageRejections,
    dismissRejection: dismissImageRejection,
    addImageFiles,
    addClipboardImage,
    removeAttachment: removeImageAttachment,
    updateAttachment: updateImageAttachment,
    discardAttachments: discardImageAttachments,
  } = useQuestionImageAttachments({
    sessionId,
    enabled: imageAttachmentsEnabled,
    initialAttachments: draft && draft.requestId === requestId ? draft.attachments : undefined,
    onAttachmentsAdded: () => {
      markStarted();
      if (options.length > 0) {
        seedSingleSelectionFromExisting();
        setShowCustomInput(true);
      }
    },
  });
  draftRef.current = {
    requestId,
    currentIndex,
    answers,
    ...(skippedKeys.size > 0 ? { skippedKeys: [...skippedKeys] } : {}),
    ...(confirmedKeys.size > 0 ? { confirmedKeys: [...confirmedKeys] } : {}),
    customInput,
    showCustomInput,
    selectedLabels: [...selectedLabels],
    started: startedRef.current,
    ...(attachedImages.length > 0 ? { attachments: attachedImages } : {}),
  };
  const hasAttachedImages = imageAttachmentsEnabled && attachedImages.length > 0;
  const singleSelectDraftMode =
    combinedAnswersEnabled && !isMultiSelect && !isWithdrawn && options.length > 0 && (showCustomInput || hasAttachedImages);
  const selectedSingleOption = singleSelectDraftMode
    ? options.find((opt) => selectedLabels.has(opt.label))?.label ?? ''
    : '';
  const cardRef = useRef<HTMLElement | null>(null);
  const optionPress = useRef<{ x: number; y: number } | null>(null);
  const optionSelectionHandlers = {
    onMouseDown(event: React.MouseEvent<HTMLElement>) {
      optionPress.current = event.target instanceof HTMLInputElement
        ? null
        : { x: event.clientX, y: event.clientY };
    },
    onClickCapture(event: React.MouseEvent<HTMLElement>) {
      const start = optionPress.current;
      optionPress.current = null;
      if (!start || !event.detail || (start.x === event.clientX && start.y === event.clientY)) return;
      const row = event.currentTarget;
      const selection = row.ownerDocument.getSelection();
      if (selection && !selection.isCollapsed && row.contains(selection.anchorNode)) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
  };
  const setCardNode = useCallback((node: HTMLElement | null) => {
    cardRef.current = node;
  }, []);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const sendButtonRef = useRef<HTMLButtonElement>(null);
  const [voiceReleaseToSendActive, setVoiceReleaseToSendActive] = useState(false);
  const answerTextRef = useRef(customInput);
  answerTextRef.current = customInput;
  const handleVoicePermissionRequired = useVoiceMicrophonePermissionPrompt();
  const setAnswerText = useCallback((value: string) => {
    answerTextRef.current = value;
    markStarted();
    setCustomInput(value);
  }, [markStarted]);
  const dictation = useAskUserDictation({
    getText: () => answerTextRef.current,
    setText: setAnswerText,
    getSelection: () => {
      const el = inputRef.current;
      const length = answerTextRef.current.length;
      if (!el) return { start: length, end: length };
      return {
        start: el.selectionStart ?? length,
        end: el.selectionEnd ?? length,
      };
    },
    focus: () => inputRef.current?.focus(),
  }, {
    onPermissionRequired: handleVoicePermissionRequired,
  });
  const dictationRef = useRef(dictation);
  dictationRef.current = dictation;
  const [voiceSubmitting, setVoiceSubmitting] = useState(false);
  const voiceSubmitRef = useRef(false);
  const voiceLocked = dictation.isBusy || voiceSubmitting;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const voiceSubmitLabel = t(dictation.state === 'refining'
    ? 'voiceInputOverlay.status.refining' : 'voiceInputOverlay.status.submitting');
  const pendingVoiceStartRef = useRef(false);
  const voiceShortcutAtRef = useRef(0);
  const voiceShortcutStartedPressRef = useRef(false);
  const [voiceShortcutOrder] = useState(nextAskUserVoiceShortcutOrder);
  const { settings: voiceSettings } = useVoiceInputSettings();
  const answerValue = dictation.liveText ?? customInput;
  const composerExpanded = useAnswerComposerExpanded(inputRef, answerValue, askAnswerMaxHeight);
  const voiceShortcutLabel = formatVoiceInputShortcut(voiceSettings.shortcut);
  const voiceStarting = dictation.state === 'listening' && !dictation.captureReady;

  const [slideDirection, setSlideDirection] = useState<'left' | 'right' | null>(null);
  const [isAnimating, setIsAnimating] = useState(false);
  const buttonsSnapshotRef = useRef<React.ReactNode>(null);

  const withdrawnDraftRef = useRef<string | null>(null);
  useEffect(() => {
    const key = `${requestId}:${currentIndex}`;
    if (!isWithdrawn || withdrawnDraftRef.current === key) return;
    withdrawnDraftRef.current = key;
    setCustomInput(withdrawnQuestionDraftText(customInput, selectedLabels, existingAnswer));
    setSelectedLabels(new Set());
    setShowCustomInput(true);
  }, [isWithdrawn, requestId, currentIndex, customInput, selectedLabels, existingAnswer]);


  const computeSelectionForIndex = useCallback(
    (idx: number, answersSnapshot: Record<string, string>) => {
      const q = questions[idx];
      if (!q) return { labels: new Set<string>(), custom: '', showCustom: false };

      const ans = answersSnapshot[answerKey(q)];
      const isMulti = q.multiSelect === true;
      const opts = askQuestionOptions(q);

      if (isMulti && ans) {
        try {
          const parsed = JSON.parse(ans);
          if (Array.isArray(parsed)) {
            const optionLabels = new Set(opts.map((o) => o.label));
            const customItem = (parsed as string[]).find((l) => !optionLabels.has(l));
            return {
              labels: new Set(parsed as string[]),
              custom: customItem ?? '',
              showCustom: !!customItem,
            };
          }
        } catch {
        }
        return { labels: new Set<string>(), custom: '', showCustom: false };
      } else if (!isMulti && ans) {
        const optionLabels = new Set(opts.map((o) => o.label));
        try {
          const parsed = JSON.parse(ans);
          if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
            const matchedOption = (parsed as string[]).find((item) => optionLabels.has(item));
            const customItem = (parsed as string[]).find((item) => !optionLabels.has(item));
            if (matchedOption || customItem) {
              return {
                labels: matchedOption ? new Set([matchedOption]) : new Set<string>(),
                custom: customItem ?? '',
                showCustom: true,
              };
            }
          }
        } catch {
        }
        if (!optionLabels.has(ans) && ans !== '') {
          return { labels: new Set<string>(), custom: ans, showCustom: true };
        }
        return { labels: new Set<string>(), custom: '', showCustom: false };
      }
      return { labels: new Set<string>(), custom: '', showCustom: false };
    },
    [questions],
  );

  const restoredIndexRef = useRef(currentIndex);
  useEffect(() => {
    if (
      (draft?.customInput !== undefined || (draft?.attachments?.length ?? 0) > 0) &&
      restoredIndexRef.current === currentIndex
    ) {
      return;
    }
    restoredIndexRef.current = currentIndex;
    const result = computeSelectionForIndex(currentIndex, answers);
    setSelectedLabels(result.labels);
    setCustomInput(result.custom);
    setShowCustomInput(result.showCustom);
  }, [currentIndex, computeSelectionForIndex, answers]);

  useEffect(() => {
    onDraftChange(draftRef.current);
  }, [requestId, currentIndex, answers, skippedKeys, confirmedKeys, customInput, selectedLabels, showCustomInput, attachedImages, onDraftChange]);

  const emitAnswer = useCallback(
    (
      finalAnswers: Record<string, string>,
      finalSkipped: ReadonlySet<string>,
      submitAttachments?: AttachedFile[],
    ) => {
      const hasImages = Boolean(submitAttachments && submitAttachments.length > 0);
      if (finalSkipped.size > 0 && hasImages) {
        onAnswer(requestId, finalAnswers, { skippedKeys: [...finalSkipped], attachments: submitAttachments });
      } else if (finalSkipped.size > 0) {
        onAnswer(requestId, finalAnswers, { skippedKeys: [...finalSkipped] });
      } else if (hasImages) {
        onAnswer(requestId, finalAnswers, submitAttachments);
      } else {
        onAnswer(requestId, finalAnswers);
      }
    },
    [onAnswer, requestId],
  );

  const findNextUnaddressedIndex = useCallback(
    (fromIdx: number, confirmedSnapshot: ReadonlySet<string>, skippedSnapshot: ReadonlySet<string>): number => {
      if (totalQuestions <= 1) return -1;
      const isAddressed = (idx: number) => {
        const q = questions[idx];
        if (!q) return true;
        const k = answerKey(q);
        return skippedSnapshot.has(k) || confirmedSnapshot.has(k);
      };
      for (let i = fromIdx + 1; i < totalQuestions; i += 1) {
        if (!isAddressed(i)) return i;
      }
      for (let i = 0; i < fromIdx; i += 1) {
        if (!isAddressed(i)) return i;
      }
      return -1;
    },
    [questions, totalQuestions],
  );

  const isCompletingBatch = useMemo(() => {
    if (totalQuestions <= 1) return true;
    const addressed = new Set(confirmedKeys);
    if (currentQ) addressed.add(answerKey(currentQ));
    return findNextUnaddressedIndex(currentIndex, addressed, skippedKeys) === -1;
  }, [answers, confirmedKeys, currentIndex, currentQ, findNextUnaddressedIndex, skippedKeys, totalQuestions]);

  const snapshotButtons = useCallback(() => {
    const btnClass = 'rounded-full px-5 py-2 text-13 font-medium pointer-events-none';
    const skipClass = cn(
      btnClass,
      'border border-[var(--confirm-btn-secondary-border)] bg-transparent text-[var(--confirm-btn-secondary-text)]',
    );
    const showNext =
      isMultiSelect || (!isCompletingBatch && existingAnswer !== undefined && !isMultiSelect);
    const nextDisabled = isMultiSelect
      ? selectedLabels.size === 0 && !customInput.trim()
      : existingAnswer === undefined;
    const nextClass = cn(
      btnClass,
      nextDisabled
        ? 'cursor-not-allowed border border-[var(--border-default)] bg-transparent text-[var(--text-disabled-tertiary)] opacity-50'
        : 'border border-[var(--confirm-btn-secondary-border)] bg-transparent text-[var(--confirm-btn-secondary-text)]',
    );

    buttonsSnapshotRef.current = (
      <>
        {currentIndex > 0 && (
          <div className={skipClass}>
            <span className="flex items-center gap-1.5">
              <span>&#8592;</span>
              <span>{t('chat.askUserQuestion.back')}</span>
            </span>
          </div>
        )}
        <div className={skipClass}>{t('chat.askUserQuestion.skip')}</div>
        {showNext && (
          <div className={nextClass}>
            {isCompletingBatch ? t(pending.withdrawalReason ? 'chat.askUserQuestion.sendSupplement' : pending.resumeOnSubmit ? 'chat.askUserQuestion.sendAndContinue' : 'chat.askUserQuestion.submit') : t('chat.askUserQuestion.next')}
          </div>
        )}
      </>
    );
  }, [currentIndex, isMultiSelect, isCompletingBatch, existingAnswer, selectedLabels, customInput, pending.resumeOnSubmit, pending.withdrawalReason, t]);

  const syncDraftBeforeLeave = useCallback((): Record<string, string> => {
    if (!currentQ) return answers;
    const k = answerKey(currentQ);
    let hasEditableState = false;
    let draftAnswer = '';
    if (isMultiSelect) {
      hasEditableState = true;
      const parts = options.filter((o) => selectedLabels.has(o.label)).map((o) => o.label);
      if (customInput.trim()) parts.push(customInput.trim());
      draftAnswer = parts.length > 0 ? JSON.stringify(parts) : '';
    } else if (options.length === 0) {
      hasEditableState = true;
      draftAnswer = customInput.trim();
    } else if (showCustomInput || singleSelectDraftMode) {
      const selectedOption = singleSelectDraftMode
        ? options.find((o) => selectedLabels.has(o.label))?.label ?? ''
        : '';
      const trimmed = customInput.trim();
      draftAnswer = selectedOption && trimmed
        ? JSON.stringify([selectedOption, trimmed])
        : selectedOption || trimmed;
      const existingIsOption = existingAnswer !== undefined && options.some((o) => o.label === existingAnswer);
      hasEditableState = draftAnswer !== '' || !existingIsOption || singleSelectDraftMode;
    }
    if (!hasEditableState) return answers;

    const prevAnswer = answers[k];
    const wasSkipped = skippedKeys.has(k);
    if (draftAnswer === '') {
      if (wasSkipped && (prevAnswer ?? '') === '') return answers;
      if (
        !Object.prototype.hasOwnProperty.call(answers, k) &&
        !confirmedKeys.has(k) &&
        !wasSkipped
      ) {
        return answers;
      }
      const nextAnswers = { ...answers };
      delete nextAnswers[k];
      setAnswers(nextAnswers);
      setConfirmedKeys((prev) => {
        if (!prev.has(k)) return prev;
        const next = new Set(prev);
        next.delete(k);
        return next;
      });
      setSkippedKeys((prev) => {
        if (!prev.has(k)) return prev;
        const next = new Set(prev);
        next.delete(k);
        return next;
      });
      return nextAnswers;
    }

    if (draftAnswer === prevAnswer && !wasSkipped) return answers;

    const nextAnswers = { ...answers, [k]: draftAnswer };
    setAnswers(nextAnswers);
    setConfirmedKeys((prev) => {
      if (!prev.has(k)) return prev;
      const next = new Set(prev);
      next.delete(k);
      return next;
    });
    setSkippedKeys((prev) => {
      if (!prev.has(k)) return prev;
      const next = new Set(prev);
      next.delete(k);
      return next;
    });
    return nextAnswers;
  }, [answers, confirmedKeys, currentQ, customInput, existingAnswer, isMultiSelect, options, selectedLabels, showCustomInput, singleSelectDraftMode, skippedKeys]);

  const jumpToQuestion = useCallback(
    (targetIdx: number) => {
      if (voiceSubmitRef.current || isAnimating || targetIdx === currentIndex || targetIdx < 0 || targetIdx >= totalQuestions) {
        return;
      }
      ++voiceRevision.current;
      setVoiceFeedback('hint');
      setValidationError(null);
      const updatedAnswers = syncDraftBeforeLeave();
      const nextState = computeSelectionForIndex(targetIdx, updatedAnswers);
      setSelectedLabels(nextState.labels);
      setCustomInput(nextState.custom);
      setShowCustomInput(nextState.showCustom);
      setCurrentIndex(targetIdx);
    },
    [computeSelectionForIndex, currentIndex, isAnimating, syncDraftBeforeLeave, totalQuestions],
  );

  const advance = useCallback(
    (answer: string, submitAttachments?: AttachedFile[], isExplicitSkip = false) => {
      const hasImages = imageAttachmentsEnabled && (submitAttachments?.length ?? 0) > 0;
      const error = hasImages && !answer ? null : askAnswerError(currentQ, answer);
      if (error) {
        setValidationError(t(`chat.askUserQuestion.validation.${error.key}`, { count: error.count }));
        return;
      }
      setValidationError(null);
      ++voiceRevision.current;
      setVoiceFeedback('hint');
      const key = answerKey(currentQ);
      const updated = { ...answers, [key]: answer };
      const nextSkipped = new Set(skippedKeys);
      const nextConfirmed = new Set(confirmedKeys);
      if (isExplicitSkip || (answer === '' && !hasImages)) {
        nextSkipped.add(key);
        nextConfirmed.delete(key);
      } else {
        nextSkipped.delete(key);
        nextConfirmed.add(key);
      }
      setAnswers(updated);
      setSkippedKeys(nextSkipped);
      setConfirmedKeys(nextConfirmed);

      const nextUnaddressed = findNextUnaddressedIndex(currentIndex, nextConfirmed, nextSkipped);
      const nextIdx = nextUnaddressed >= 0
        ? nextUnaddressed
        : currentIndex < totalQuestions - 1 && !isCompletingBatch
          ? currentIndex + 1
          : -1;

      if (nextIdx === -1) {
        if (!isWithdrawn) {
          for (let i = 0; i < totalQuestions; i += 1) {
            if (i === currentIndex) continue;
            const otherQ = questions[i];
            if (!otherQ) continue;
            const otherKey = answerKey(otherQ);
            if (nextSkipped.has(otherKey)) continue;
            const otherErr = askAnswerError(otherQ, updated[otherKey] ?? '');
            if (otherErr) {
              const targetState = computeSelectionForIndex(i, updated);
              setSelectedLabels(targetState.labels);
              setCustomInput(targetState.custom);
              setShowCustomInput(targetState.showCustom);
              setCurrentIndex(i);
              setValidationError(t(`chat.askUserQuestion.validation.${otherErr.key}`, { count: otherErr.count }));
              return;
            }
          }
        }
        emitAnswer(updated, nextSkipped, hasImages ? submitAttachments : undefined);
      } else {
        snapshotButtons();
        setSlideDirection(nextIdx > currentIndex ? 'left' : 'right');
        setIsAnimating(true);
        setTimeout(() => {
          const nextState = computeSelectionForIndex(nextIdx, updated);
          setSelectedLabels(nextState.labels);
          setCustomInput(nextState.custom);
          setShowCustomInput(nextState.showCustom);
          setCurrentIndex(nextIdx);
          requestAnimationFrame(() => {
            setIsAnimating(false);
            setSlideDirection(null);
          });
        }, 200);
      }
    },
    [
      answers,
      skippedKeys,
      confirmedKeys,
      currentIndex,
      currentQ,
      imageAttachmentsEnabled,
      isWithdrawn,
      questions,
      totalQuestions,
      isCompletingBatch,
      findNextUnaddressedIndex,
      emitAnswer,
      computeSelectionForIndex,
      snapshotButtons,
      t,
    ],
  );

  const handleSingleSelect = useCallback(
    (label: string) => {
      if (voiceSubmitRef.current) return;
      markStarted();
      if (singleSelectDraftMode) {
        setSelectedLabels((prev) => (prev.has(label) ? new Set<string>() : new Set([label])));
        return;
      }
      advance(label);
    },
    [advance, markStarted, singleSelectDraftMode],
  );

  const handleToggle = useCallback((label: string) => {
    if (voiceSubmitRef.current) return;
    markStarted();
    setSelectedLabels((prev) => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  }, [markStarted]);

  const submitWithDictation = useCallback(async (encode: (text: string) => string | null) => {
    if (voiceSubmitRef.current || isAnimating) return;
    const submitAttachments = imageAttachmentsEnabled ? attachedImagesRef.current : undefined;
    if (!dictationRef.current.isBusy) {
      const answer = encode(answerTextRef.current);
      if (answer !== null) advance(answer, submitAttachments);
      return;
    }
    voiceSubmitRef.current = true;
    setVoiceSubmitting(true);
    try {
      const ok = await dictationRef.current.stop();
      if (!ok || !mountedRef.current) return;
      const answer = encode(answerTextRef.current);
      if (answer !== null) advance(answer, imageAttachmentsEnabled ? attachedImagesRef.current : undefined);
    } finally {
      voiceSubmitRef.current = false;
      if (mountedRef.current) setVoiceSubmitting(false);
    }
  }, [advance, attachedImagesRef, imageAttachmentsEnabled, isAnimating]);

  const handleNext = useCallback(() => {
    void submitWithDictation((text) => {
      const trimmed = text.trim();
      const hasImages = imageAttachmentsEnabled && attachedImagesRef.current.length > 0;
      if (selectedLabels.size === 0 && !trimmed && !hasImages) return null;
      const parts = options.filter((o) => selectedLabels.has(o.label)).map((o) => o.label);
      if (trimmed) parts.push(trimmed);
      return parts.length > 0 ? JSON.stringify(parts) : '';
    });
  }, [attachedImagesRef, imageAttachmentsEnabled, options, selectedLabels, submitWithDictation]);

  const handleBack = useCallback(() => {
    if (voiceSubmitRef.current || isAnimating || currentIndex === 0) return;
    ++voiceRevision.current;
    setVoiceFeedback('hint');
    setValidationError(null);
    const updatedAnswers = syncDraftBeforeLeave();
    snapshotButtons();
    setSlideDirection('right');
    setIsAnimating(true);
    setTimeout(() => {
      const prevIdx = currentIndex - 1;
      const prevState = computeSelectionForIndex(prevIdx, updatedAnswers);
      setSelectedLabels(prevState.labels);
      setCustomInput(prevState.custom);
      setShowCustomInput(prevState.showCustom);
      setCurrentIndex(prevIdx);
      requestAnimationFrame(() => {
        setIsAnimating(false);
        setSlideDirection(null);
      });
    }, 200);
  }, [currentIndex, isAnimating, computeSelectionForIndex, snapshotButtons, syncDraftBeforeLeave]);

  const handleSkip = useCallback(() => {
    if (voiceSubmitRef.current) return;
    if (isCompletingBatch) discardImageAttachments();
    advance('', undefined, true);
  }, [advance, discardImageAttachments, isCompletingBatch]);

  const handleCustomOptionClick = useCallback(() => {
    if (voiceSubmitRef.current || currentQ?.answerConstraints?.choices) return;
    seedSingleSelectionFromExisting();
    setShowCustomInput(true);
    setTimeout(() => inputRef.current?.focus(), 0);
  }, [currentQ, seedSingleSelectionFromExisting]);

  const beginVoiceInput = useCallback((): boolean => {
    if (voiceBridge || currentQ?.answerConstraints?.choices) return false;
    if (voiceSubmitRef.current) return false;
    const session = dictationRef.current;
    if (session.isBusy) {
      void session.stop();
      return false;
    }
    if (options.length > 0 && !showCustomInput) {
      pendingVoiceStartRef.current = true;
      seedSingleSelectionFromExisting();
      setShowCustomInput(true);
      return true;
    }
    inputRef.current?.focus();
    return session.start();
  }, [options.length, seedSingleSelectionFromExisting, showCustomInput, voiceBridge, currentQ]);

  useEffect(() => {
    if (voiceBridge || !showCustomInput || !pendingVoiceStartRef.current) return;
    pendingVoiceStartRef.current = false;
    inputRef.current?.focus();
    dictationRef.current.start();
  }, [showCustomInput, voiceBridge]);

  useEffect(() => {
    if (!voiceBridge) return;
    pendingVoiceStartRef.current = false;
    if (dictationRef.current.isBusy) void dictationRef.current.stop();
  }, [voiceBridge]);

  useEffect(() => {
    if (voiceBridge) return;
    const shortcutCard = registerAskUserVoiceShortcutCard(voiceShortcutOrder, {
      preferred: voiceShortcutPreferred,
      getElement: () => cardRef.current,
      isBusy: () => dictationRef.current.isBusy || pendingVoiceStartRef.current,
      canStart: () => viewerState !== 'minimized' && hostVisible,
    });
    const claim = (phase?: 'start' | 'tap' | 'end' | 'cancel') => {
      if (phase === 'cancel') {
        const startedFromPress = voiceShortcutStartedPressRef.current;
        voiceShortcutStartedPressRef.current = false;
        if (!startedFromPress) return;
        const hadPendingStart = pendingVoiceStartRef.current;
        pendingVoiceStartRef.current = false;
        if (
          !hadPendingStart &&
          dictationRef.current.state !== 'submitting' &&
          dictationRef.current.state !== 'refining'
        ) {
          void dictationRef.current.cancel();
        }
        return;
      }
      const now = performance.now();
      if (now - voiceShortcutAtRef.current < 250) return;
      voiceShortcutAtRef.current = now;
      const session = dictationRef.current;
      if (session.state === 'submitting' || session.state === 'refining') return;
      if (phase === 'tap') {
        if (voiceShortcutStartedPressRef.current) {
          voiceShortcutStartedPressRef.current = false;
          return;
        }
        if (session.isBusy) void session.stop();
        return;
      }
      if (phase === 'end') {
        voiceShortcutStartedPressRef.current = false;
        if (session.isBusy) void session.stop();
        return;
      }
      voiceShortcutStartedPressRef.current = !session.isBusy;
      beginVoiceInput();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.isComposing) return;
      if (event.key === 'Escape' && (referencePreviewOpen || hasOpenLightboxLayer())) return;
      if (event.key === 'Escape' && dictationRef.current.isBusy && shortcutCard.owns(event.target)) {
        event.preventDefault();
        event.stopPropagation();
        pendingVoiceStartRef.current = false;
        void dictationRef.current.cancel();
        return;
      }
      const shortcut = getVoiceInputSettings().shortcut;
      if (!isVoiceInputShortcutMatch(event, shortcut)) return;
      if (!shortcutCard.owns(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      claim();
    };
    window.addEventListener('keydown', onKeyDown, true);
    const unsubscribe = window.electronAPI?.voiceInput?.onGlobalShortcutTrigger?.((payload) => {
      if (!shortcutCard.owns(document.activeElement)) return;
      if (payload?.id) window.electronAPI.voiceInput.claimGlobalShortcutTrigger(payload.id);
      claim(payload?.phase);
    });
    return () => {
      shortcutCard.dispose();
      window.removeEventListener('keydown', onKeyDown, true);
      unsubscribe?.();
    };
  }, [beginVoiceInput, hostVisible, referencePreviewOpen, viewerState, voiceBridge, voiceShortcutOrder, voiceShortcutPreferred]);

  const handleCustomSubmit = useCallback(() => {
    if (isMultiSelect) {
      return;
    }
    void submitWithDictation((text) => {
      const trimmed = text.trim();
      const selectedOption = options.find((o) => selectedLabels.has(o.label))?.label ?? '';
      const hasImages = imageAttachmentsEnabled && attachedImagesRef.current.length > 0;
      if (!selectedOption && !trimmed && !hasImages) return null;
      if (selectedOption && trimmed) return JSON.stringify([selectedOption, trimmed]);
      if (selectedOption) return selectedOption;
      if (trimmed) return trimmed;
      return '';
    });
  }, [attachedImagesRef, imageAttachmentsEnabled, isMultiSelect, options, selectedLabels, submitWithDictation]);

  const submitDirectAnswer = useCallback(() => {
    void submitWithDictation((text) => {
      const trimmed = text.trim();
      const hasImages = imageAttachmentsEnabled && attachedImagesRef.current.length > 0;
      if (!trimmed && !hasImages) return null;
      return trimmed ? (isMultiSelect ? JSON.stringify([trimmed]) : trimmed) : '';
    });
  }, [attachedImagesRef, imageAttachmentsEnabled, isMultiSelect, submitWithDictation]);

  const handlePasteImages = useCallback(
    (dataTransfer: DataTransfer | null): boolean => {
      if (!imageAttachmentsEnabled || voiceLocked) return false;
      const { filesWithPath, blobs } = extractClipboardImageSources(dataTransfer);
      if (filesWithPath.length === 0 && blobs.length === 0) return false;
      if (filesWithPath.length > 0) void addImageFiles(filesWithPath);
      for (const blob of blobs) void addClipboardImage(blob);
      return true;
    },
    [addClipboardImage, addImageFiles, imageAttachmentsEnabled, voiceLocked],
  );

  const handleTextareaPaste = useCallback(
    (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
      if (handlePasteImages(event.clipboardData)) {
        event.preventDefault();
      }
    },
    [handlePasteImages],
  );

  useEffect(() => {
    if (!imageAttachmentsEnabled || viewerState === 'minimized' || !hostVisible) return;
    const onWindowPaste = (event: ClipboardEvent) => {
      if (event.defaultPrevented || referencePreviewOpen || hasOpenLightboxLayer()) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        cardRef.current &&
        !cardRef.current.contains(target) &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (handlePasteImages(event.clipboardData)) {
        event.preventDefault();
      }
    };
    window.addEventListener('paste', onWindowPaste);
    return () => window.removeEventListener('paste', onWindowPaste);
  }, [handlePasteImages, hostVisible, imageAttachmentsEnabled, referencePreviewOpen, viewerState]);

  const openImagePicker = useCallback(() => {
    if (!imageAttachmentsEnabled || voiceLocked) return;
    imageInputRef.current?.click();
  }, [imageAttachmentsEnabled, voiceLocked]);

  const handleCardDragEnter = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!imageAttachmentsEnabled || viewerState === 'minimized') return;
      if (!Array.from(event.dataTransfer.types ?? []).includes('Files')) return;
      event.preventDefault();
      event.stopPropagation();
      dragCounterRef.current += 1;
      setIsDragOver(true);
    },
    [imageAttachmentsEnabled, viewerState],
  );

  const handleCardDragOver = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!imageAttachmentsEnabled || viewerState === 'minimized') return;
      if (!Array.from(event.dataTransfer.types ?? []).includes('Files')) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'copy';
    },
    [imageAttachmentsEnabled, viewerState],
  );

  const handleCardDragLeave = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!imageAttachmentsEnabled || viewerState === 'minimized') return;
      event.preventDefault();
      event.stopPropagation();
      dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
      if (dragCounterRef.current === 0) setIsDragOver(false);
    },
    [imageAttachmentsEnabled, viewerState],
  );

  const handleCardDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!imageAttachmentsEnabled || viewerState === 'minimized') return;
      if (!Array.from(event.dataTransfer.types ?? []).includes('Files')) return;
      event.preventDefault();
      event.stopPropagation();
      dragCounterRef.current = 0;
      setIsDragOver(false);
      if (voiceLocked) return;
      const files = Array.from(event.dataTransfer.files ?? []);
      if (files.length > 0) void addImageFiles(files);
    },
    [addImageFiles, imageAttachmentsEnabled, viewerState, voiceLocked],
  );

  const voiceHandler = useRef<(text: string) => void>(() => {});
  const voiceTarget = useMemo<VoiceQuestionTarget>(() => {
    const revision = voiceRevision.current;
    const target: VoiceQuestionTarget = { receive: (text) => {
      if (voiceBridge?.current === target && revision === voiceRevision.current) voiceHandler.current(text);
    } };
    return target;
  }, [voiceBridge, currentIndex, voiceRevision.current, selectedLabels, customInput, showCustomInput, voiceFeedback]);
  useLayoutEffect(() => {
    voiceHandler.current = (text) => {
      if (isAnimating || referencePreviewOpen || !currentQ || dictationRef.current.isBusy || voiceSubmitRef.current) return;
      onViewerStateChange('expanded');
      const result = parseVoiceQuestionSelection(text, options.map((option) => option.label));
      if (result.kind === 'cancel') {
        markStarted();
        setSelectedLabels(new Set());
        setCustomInput('');
        setShowCustomInput(false);
        setVoiceFeedback('cancelled');
      } else if (result.kind === 'confirm') {
        if (voiceFeedback !== 'confirm') {
          setVoiceFeedback('unknown');
          return;
        }
        if (isMultiSelect) handleNext();
        else if (!options.length) submitDirectAnswer();
      } else if (result.kind === 'select') {
        if (!isMultiSelect && result.indices.length === 1) {
          markStarted();
          const label = options[result.indices[0]].label;
          const trimmed = combinedAnswersEnabled ? answerTextRef.current.trim() : '';
          const submitAttachments = imageAttachmentsEnabled ? attachedImagesRef.current : undefined;
          advance(trimmed ? JSON.stringify([label, trimmed]) : label, submitAttachments);
        } else if (isMultiSelect) {
          markStarted();
          setSelectedLabels((previous) => new Set([...previous, ...result.indices.map((index) => options[index].label)]));
          setVoiceFeedback('confirm');
        } else {
          setVoiceFeedback('ambiguous');
        }
      } else if (!options.length && result.kind === 'unknown') {
        markStarted();
        setCustomInput(text.trim());
        setVoiceFeedback('confirm');
      } else {
        setVoiceFeedback(result.kind);
      }
    };
  });
  useLayoutEffect(() => {
    if (!voiceBridge || isAnimating || referencePreviewOpen || voiceLocked) return;
    voiceBridge.current = voiceTarget;
    return () => {
      if (voiceBridge.current === voiceTarget) voiceBridge.current = null;
    };
  }, [voiceBridge, voiceTarget, isAnimating, referencePreviewOpen, voiceLocked]);

  const voiceNotice = voiceBridge ? (
    <div className="flex flex-wrap items-center gap-2 text-13 leading-5 text-[var(--text-secondary)]">
      <p role="status" className="min-w-0 flex-1">
        {t(`chat.askUserQuestion.voice.${voiceFeedback === 'hint' && !options.length ? 'freeTextHint' : voiceFeedback}`)}
      </p>
    </div>
  ) : null;
  const speakerFilteredNotice = !voiceBridge && dictation.lastError && dictation.canRetryRecognition ? (
    <VoiceInputStatusNotice
      message={dictation.lastError}
      actionLabel={t('voiceInputOverlay.retryRecognition')}
      onAction={() => { dictationRef.current.retryRecognition(); }}
      actionDisabled={dictation.isBusy || voiceSubmitting}
      className="self-start"
    />
  ) : !voiceBridge && dictation.speakerFiltered ? (
    <p role="status" className="px-1 text-12 leading-5 text-[var(--text-secondary)]">
      {t('voiceInputOverlay.speakerFiltered')}
    </p>
  ) : null;

  useEffect(() => {
    if (!keyboardShortcutsEnabled) return;
    const handler = (e: KeyboardEvent) => {
      if (referencePreviewOpen || hasOpenLightboxLayer()) return;
      if (viewerState === 'minimized' && e.key !== 'Escape') return;
      if (shouldCardShortcutYield(e, e.key === 'Escape' ? 'dismiss' : 'character', cardRef.current)) return;

      if (dictationRef.current.isBusy || voiceSubmitRef.current) return;

      if (isWithdrawn) {
        if (e.key === 'Escape') { e.preventDefault(); discardImageAttachments(); onAnswer(requestId, {}); }
        return;
      }

      if (showCustomInput && !isMultiSelect) {
        if (e.key === 'Escape') {
          if (hasAttachedImages) return;
          e.preventDefault();
          setShowCustomInput(false);
          setCustomInput('');
          setSelectedLabels(new Set());
        }
        return;
      }

      if (showCustomInput && isMultiSelect) {
        if (e.key === 'Escape') {
          if (hasAttachedImages) return;
          e.preventDefault();
          setShowCustomInput(false);
          setCustomInput('');
        }
        return;
      }

      if (options.length > 0) {
        const num = parseInt(e.key, 10);
        if (num >= 1 && num <= options.length) {
          e.preventDefault();
          if (isMultiSelect) {
            handleToggle(options[num - 1].label);
          } else {
            handleSingleSelect(options[num - 1].label);
          }
          return;
        }
        if (num === options.length + 1) {
          e.preventDefault();
          handleCustomOptionClick();
          return;
        }
      }

      if (e.key === 'Escape') {
        e.preventDefault();
        handleSkip();
      }
    };

    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [
    keyboardShortcutsEnabled,
    referencePreviewOpen,
    viewerState,
    options,
    showCustomInput,
    isMultiSelect,
    handleSingleSelect,
    handleToggle,
    handleCustomOptionClick,
    handleSkip,
    hasAttachedImages,
    discardImageAttachments,
    isWithdrawn, onAnswer, requestId,
  ]);

  const slideClass = isAnimating
    ? slideDirection === 'left'
      ? 'translate-x-[-20px] opacity-0'
      : 'translate-x-[20px] opacity-0'
    : 'translate-x-0 opacity-100';

  const submitLabel = t(isCompletingBatch
    ? pending.withdrawalReason ? 'chat.askUserQuestion.sendSupplement' : pending.resumeOnSubmit ? 'chat.askUserQuestion.sendAndContinue' : 'chat.askUserQuestion.submit'
    : 'chat.askUserQuestion.next');

  const minimizedMeta = useMemo(() => {
    if (pendingQuestions && pendingQuestions.length > 1) {
      return `${queueIndex >= 0 ? queueIndex + 1 : 1} / ${pendingQuestions.length}`;
    }
    return totalQuestions > 1 ? `${currentIndex + 1} / ${totalQuestions}` : undefined;
  }, [currentIndex, pendingQuestions, queueIndex, totalQuestions]);

  const closeableAsyncQuestions = useMemo(() => {
    const queued = (pendingQuestions ?? []).filter((item) => item.delivery === 'async');
    if (pending.delivery === 'async' && !queued.some((item) => item.requestId === pending.requestId)) {
      return [pending, ...queued];
    }
    return queued;
  }, [pending, pendingQuestions]);

  const footerActions = (
    <div className="flex gap-2.5">
      {!isWithdrawn && currentQ?.answerConstraints && (
        <Button variant="secondary" palette="confirmation" size="lg" compact type="button" disabled={voiceLocked}
          onClick={() => onAnswer(requestId, {})}>{t('newChat.permissionPrompt.mcpCancel')}</Button>
      )}
      {(isWithdrawn || pending.delivery === 'async') && (
        <Button
          variant="secondary"
          palette="confirmation"
          size="lg"
          compact
          type="button"
          data-testid="ask-user-close"
          disabled={voiceLocked}
          onClick={() => { if (!voiceSubmitRef.current) { discardImageAttachments(); onAnswer(requestId, {}); } }}
        >
          {t('chat.askUserQuestion.close')}
        </Button>
      )}
      {!isWithdrawn && (isAnimating ? (
        buttonsSnapshotRef.current
      ) : (
        <>
          {currentIndex > 0 && (
            <Button
              variant="secondary"
              palette="confirmation"
              size="lg"
              compact
              type="button"
              disabled={voiceLocked}
              onClick={handleBack}
            >
              <span className="flex items-center gap-1.5">
                <span>&#8592;</span>
                <span>{t('chat.askUserQuestion.back')}</span>
              </span>
            </Button>
          )}

          <Button
            variant="secondary"
            palette="confirmation"
            size="lg"
            compact
            type="button"
            disabled={voiceLocked}
            onClick={handleSkip}
          >
            {t('chat.askUserQuestion.skip')}
          </Button>

          {(!showCustomInput && (isMultiSelect ||
            (!isCompletingBatch && existingAnswer !== undefined && !isMultiSelect))) && (
            <Button
              variant="secondary"
              palette="confirmation"
              size="lg"
              compact
              type="button"
              loading={voiceSubmitting}
              onClick={() => {
                if (voiceSubmitRef.current) return;
                if (isMultiSelect) {
                  handleNext();
                } else {
                  advance(existingAnswer ?? '');
                }
              }}
              disabled={
                voiceSubmitting ||
                (isMultiSelect
                  ? !dictation.isBusy && selectedLabels.size === 0 && !customInput.trim() && !hasAttachedImages
                  : dictation.isBusy || (existingAnswer === undefined && !hasAttachedImages))
              }
            >
              {isCompletingBatch ? t(pending.withdrawalReason ? 'chat.askUserQuestion.sendSupplement' : pending.resumeOnSubmit ? 'chat.askUserQuestion.sendAndContinue' : 'chat.askUserQuestion.submit') : t('chat.askUserQuestion.next')}
            </Button>
          )}
        </>
      ))}
    </div>
  );

  const stackComposer = composerExpanded || hasAttachedImages;
  const canSubmitCustom = Boolean(
    customInput.trim() ||
    dictation.isBusy ||
    (isMultiSelect && selectedLabels.size > 0) ||
    (!isMultiSelect && selectedSingleOption) ||
    hasAttachedImages,
  );
  const canSubmitDirect = Boolean(
    customInput.trim() ||
    dictation.isBusy ||
    (isMultiSelect && selectedLabels.size > 0) ||
    hasAttachedImages,
  );

  const addImageButton = imageAttachmentsEnabled ? (
    <Tip text={t('chat.askUserQuestion.addImage')}>
      <button
        type="button"
        disabled={voiceLocked}
        onClick={openImagePicker}
        data-testid="ask-user-add-image"
        aria-label={t('chat.askUserQuestion.addImage')}
        className={cn(
          'flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full',
          'text-[var(--text-secondary)] transition-colors',
          'hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          voiceLocked && 'cursor-not-allowed opacity-40 hover:bg-transparent',
        )}
      >
        <ImagePlus size={16} aria-hidden="true" />
      </button>
    </Tip>
  ) : null;

  const imageRejectionStrip = imageAttachmentsEnabled && imageRejections.length > 0 ? (
    <div className="mb-2 flex flex-col items-start gap-1.5" data-testid="ask-user-image-rejections">
      <AttachmentRejectionStrip
        rejections={imageRejections}
        onDismiss={dismissImageRejection}
      />
    </div>
  ) : null;

  const imageThumbnailStrip = hasAttachedImages ? (
    <div className="w-full" data-testid="ask-user-image-strip">
      <ThumbnailStrip
        attachments={attachedImages}
        onRemove={removeImageAttachment}
        onUpdate={updateImageAttachment}
      />
    </div>
  ) : null;

  const customAnswerEntry =
    options.length > 0 && !currentQ?.answerConstraints?.choices ? (
      <div className="flex flex-col">
        {imageRejectionStrip}
        <div className="overflow-hidden rounded-xl border border-[var(--ask-option-border)] bg-[var(--ask-option-list-bg)]">
        {showCustomInput ? (
          <div
            data-testid="interaction-answer-composer"
            className={cn(
              'flex w-full min-w-0 gap-2',
              stackComposer ? 'flex-col p-3' : 'items-end px-4 py-2',
            )}
          >
            {imageThumbnailStrip}
            <AutoGrowingAnswerTextarea
              textareaRef={inputRef}
              voice={voiceBridge ? undefined : dictation}
              value={answerValue}
              readOnly={voiceLocked}
              onCompositionStart={markStarted}
              onPaste={handleTextareaPaste}
              onChange={(e) => { markStarted(); setAnswerText(e.target.value); }}
              onKeyDown={(e) => {
                if (dictation.handleUndoKeyDown(e.nativeEvent)) {
                  e.preventDefault();
                  return;
                }
                if (isImeComposingKeyDown(e)) return;
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  if (isMultiSelect) handleNext();
                  else handleCustomSubmit();
                }
                if (e.key === 'Escape') {
                  if (voiceSubmitRef.current || dictation.isBusy || hasAttachedImages) return;
                  e.preventDefault();
                  setShowCustomInput(false);
                  setAnswerText('');
                  if (!isMultiSelect) setSelectedLabels(new Set());
                }
              }}
              placeholder={t('chat.askUserQuestion.answerPlaceholder')}
              className={cn(
                'min-h-[22px] min-w-0 bg-transparent text-14 font-normal leading-[1.571] outline-none',
                stackComposer ? 'w-full' : 'my-[3px] flex-1',
                'text-[var(--ask-input-text)] placeholder:text-[var(--ask-input-placeholder)]',
                'select-text',
              )}
            />
            <div className={cn('flex items-center justify-end gap-2', stackComposer ? 'w-full' : 'shrink-0')}>
              {addImageButton}
              {!voiceBridge && (
                <VoiceInputButton
                  testId="ask-user-voice"
                  samplesRef={dictation.samplesRef}
                  state={dictation.state}
                  starting={voiceStarting}
                  disabled={voiceSubmitting}
                  shortcutLabel={voiceShortcutLabel}
                  emptyComposer={!answerValue.trim()}
                  stopPropagation
                  onStart={beginVoiceInput}
                  onStop={() => { void dictationRef.current.stop(); }}
                  onStopAndSend={isMultiSelect ? handleNext : handleCustomSubmit}
                  sendTargetRef={sendButtonRef}
                  canReleaseToSend={!voiceSubmitting}
                  releaseToSendActive={voiceReleaseToSendActive}
                  onReleaseToSendChange={setVoiceReleaseToSendActive}
                />
              )}
              {(
                <Tip text={voiceSubmitting ? voiceSubmitLabel : voiceReleaseToSendActive ? t('newChat.chatInput.voiceInput.releaseToSend') : submitLabel}>
                  <button
                    ref={sendButtonRef}
                    type="button"
                    onClick={isMultiSelect ? handleNext : handleCustomSubmit}
                    disabled={voiceSubmitting || !canSubmitCustom}
                    aria-busy={voiceSubmitting}
                    data-testid={isCompletingBatch ? undefined : 'ask-user-custom-next'}
                    aria-label={submitLabel}
                    className={cn(
                      'relative flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full transition-[transform,background-color,color] duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
                      canSubmitCustom
                        ? 'bg-[var(--send-btn-bg)] text-[var(--send-btn-icon)] hover:bg-[var(--send-btn-hover-bg)] active:bg-[var(--send-btn-pressed-bg)]'
                        : 'bg-[var(--ask-send-disabled-bg)] text-[var(--ask-send-disabled-text)]',
                      voiceReleaseToSendActive && 'scale-[1.06] ring-[1.5px] ring-[var(--text-secondary)]',
                    )}
                  >
                    <span className={cn('inline-flex items-center justify-center', voiceSubmitting && 'opacity-0')}>
                      <CreateAgentSendIcon />
                    </span>
                    {voiceSubmitting && (
                      <span aria-hidden="true" className="absolute inset-0 flex items-center justify-center">
                        <Spinner size={14} />
                      </span>
                    )}
                  </button>
                </Tip>
              )}
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2 px-4 py-2">
            <button
              type="button"
              className={cn(
                'flex min-w-0 flex-1 items-center gap-3 py-1.5 text-left',
                'transition-colors hover:bg-[var(--ask-option-hover)]',
              )}
              disabled={voiceLocked}
              onClick={handleCustomOptionClick}
            >
              {isMultiSelect && (
                <Checkbox
                  checked={false}
                  readOnly
                  tabIndex={-1}
                  aria-hidden
                  className="pointer-events-none"
                />
              )}
              <span className="text-14 italic text-[var(--ask-option-custom)]">
                {t('chat.askUserQuestion.customAnswer')}
              </span>
              {showShortcutHints && <span className="sr-only">{options.length + 1}</span>}
            </button>
            {addImageButton}
            {!voiceBridge && (
              <VoiceInputButton
                testId="ask-user-voice"
                samplesRef={dictation.samplesRef}
                state={dictation.state}
                starting={voiceStarting}
                disabled={voiceSubmitting}
                shortcutLabel={voiceShortcutLabel}
                emptyComposer={!answerValue.trim()}
                stopPropagation
                onStart={beginVoiceInput}
                onStop={() => { void dictationRef.current.stop(); }}
              />
            )}
            {showShortcutHints && <div
              aria-hidden="true"
              data-testid="ask-user-custom-badge"
              onClick={handleCustomOptionClick}
              className="flex h-[28px] w-[28px] shrink-0 cursor-pointer items-center justify-center rounded-lg bg-[var(--ask-badge-bg)] text-13 font-medium text-[var(--ask-badge-text)]"
            >
              {options.length + 1}
            </div>}

          </div>
        )}
        </div>
      </div>
    ) : null;

  const showStepTabs = totalQuestions > 1 && !isWithdrawn;

  const headerChip = currentQ?.header ? (
    <Tip text={currentQ.header}>
      <span
        tabIndex={0}
        className="inline-block min-w-0 truncate rounded-full bg-[var(--ask-header-chip-bg)] px-2 py-0.5 text-12 font-medium text-[var(--ask-badge-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        {currentQ.header}
      </span>
    </Tip>
  ) : null;

  const stepTabs = showStepTabs ? (
    <div
      data-testid="ask-user-question-steps"
      className="flex flex-wrap items-center gap-1.5"
      role="tablist"
      aria-label={t('chat.askUserQuestion.questionStepsAria')}
    >
      {questions.map((q, idx) => {
        const k = answerKey(q);
        const hasAns = confirmedKeys.has(k);
        const isSkipped = skippedKeys.has(k);
        const active = idx === currentIndex;
        const headerLabel = q.header?.trim();
        return (
          <Tip key={`${k}:${idx}`} text={q.question}>
            <button
              type="button"
              role="tab"
              aria-selected={active}
              aria-label={`${idx + 1}. ${headerLabel || q.question}`}
              data-testid={`ask-user-step-${idx}`}
              disabled={voiceLocked || isAnimating}
              onClick={() => jumpToQuestion(idx)}
              className={cn(
                'inline-flex h-7 cursor-pointer items-center rounded-full border text-12 transition-colors',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                'disabled:cursor-not-allowed disabled:opacity-50',
                headerLabel ? 'max-w-[200px] gap-1.5 px-2.5' : 'w-7 justify-center px-0',
                active
                  ? 'border-[var(--border-strong)] bg-[var(--surface-chip)] font-medium text-[var(--text-primary)]'
                  : hasAns
                    ? 'border-[var(--border-default)] bg-[var(--surface-chip)]/50 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]'
                    : 'border-[var(--border-default)] bg-transparent text-[var(--text-secondary)] hover:bg-[var(--ask-option-hover)] hover:text-[var(--text-primary)]',
              )}
            >
              <span
                className={cn(
                  'inline-flex shrink-0 items-center justify-center text-12 leading-none tabular-nums',
                  active
                    ? 'text-[var(--text-primary)]'
                    : hasAns || !headerLabel
                      ? 'text-[var(--text-secondary)]'
                      : 'text-[var(--text-tertiary)]',
                )}
              >
                {hasAns ? <Check size={12} aria-hidden="true" /> : isSkipped ? <Minus size={12} aria-hidden="true" /> : `${idx + 1}`}
              </span>
              {headerLabel ? <span className="truncate">{headerLabel}</span> : null}
            </button>
          </Tip>
        );
      })}
    </div>
  ) : null;

  const headerLeading = hasPendingQueue && pendingQuestions && onSelectQuestion ? (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <span className="shrink-0 text-12 font-medium text-[var(--text-secondary)]">
        {t('chat.askUserQuestion.pendingOverviewTitle', { count: pendingQuestions.length })}
      </span>
      {queueIndex >= 0 && (
        <div className="flex shrink-0 items-center gap-0.5">
          <Button size="xs" tone="quiet" compact disabled={queueIndex === 0 || voiceLocked || isAnimating}
            aria-label={t('chat.askUserQuestion.back')}
            onClick={() => onSelectQuestion(pendingQuestions[queueIndex - 1].requestId)}><ChevronLeft size={16} /></Button>
          <span className="px-1 text-12 tabular-nums text-[var(--text-secondary)]">{queueIndex + 1} / {pendingQuestions.length}</span>
          <Button size="xs" tone="quiet" compact disabled={queueIndex === pendingQuestions.length - 1 || voiceLocked || isAnimating}
            aria-label={t('chat.askUserQuestion.next')}
            onClick={() => onSelectQuestion(pendingQuestions[queueIndex + 1].requestId)}><ChevronRight size={16} /></Button>
        </div>
      )}
      {!showStepTabs ? headerChip : null}
    </div>
  ) : showStepTabs ? (
    stepTabs
  ) : headerChip ? (
    <div className="flex min-w-0 items-center">{headerChip}</div>
  ) : (
    <span className="truncate text-12 font-medium text-[var(--text-tertiary)]">
      {t(pending.withdrawalReason ? 'chat.askUserQuestion.withdrawn' : 'chat.askUserQuestion.pendingTitle')}
    </span>
  );

  const headerSubContent = hasPendingQueue && pendingQuestions && onSelectQuestion ? (
    <div className="flex flex-col gap-2">
      <div
        data-testid="ask-user-pending-overview"
        className="flex items-start justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface-chip)]/50 px-2.5 py-2"
      >
        <div
          ref={queueRef}
          className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto overscroll-x-contain [scrollbar-color:var(--msg-scrollbar)_transparent] [scrollbar-width:thin]"
          role="tablist"
          aria-label={t('chat.askUserQuestion.pendingOverviewTitle', { count: pendingQuestions.length })}
        >
          {pendingQuestions.map((item, idx) => {
            const firstQ = item.questions[0];
            const shortLabel = firstQ?.header?.trim() || firstQ?.question?.split('\n')[0]?.trim() || `#${idx + 1}`;
            const isSelected = item.requestId === requestId;
            return (
              <Tip key={item.requestId} text={firstQ?.question ?? shortLabel}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  data-testid={`ask-user-queue-item-${idx}`}
                  disabled={voiceLocked || isAnimating}
                  onClick={() => onSelectQuestion(item.requestId)}
                  className={cn(
                    'inline-flex h-7 max-w-[min(220px,100%)] shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-12 transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
                    'disabled:cursor-not-allowed disabled:opacity-50',
                    isSelected
                      ? 'border-[var(--border-strong)] bg-[var(--surface-elevated)] font-medium text-[var(--text-primary)]'
                      : 'border-[var(--border-default)] bg-transparent text-[var(--text-secondary)] hover:bg-[var(--ask-option-hover)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <span
                    className={cn(
                      'shrink-0 text-11 tabular-nums',
                      isSelected ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]',
                    )}
                  >
                    {idx + 1}
                  </span>
                  <span className="truncate">{shortLabel}</span>
                </button>
              </Tip>
            );
          })}
        </div>
        {closeableAsyncQuestions.length > 1 && (
          <button
            type="button"
            data-testid="ask-user-close-all"
            disabled={voiceLocked || isAnimating}
            onClick={() => {
              if (voiceSubmitRef.current) return;
              discardImageAttachments();
              for (const item of closeableAsyncQuestions) {
                onAnswer(item.requestId, {});
              }
            }}
            className="inline-flex h-7 shrink-0 cursor-pointer items-center rounded-full px-2.5 text-12 font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--ask-option-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('chat.askUserQuestion.closeAll')}
          </button>
        )}
      </div>
      {stepTabs}
    </div>
  ) : null;

  return (
    <div
      className="relative w-full"
      onDragEnter={handleCardDragEnter}
      onDragOver={handleCardDragOver}
      onDragLeave={handleCardDragLeave}
      onDrop={handleCardDrop}
    >
      {imageAttachmentsEnabled && (
        <input
          ref={imageInputRef}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          multiple
          disabled={voiceLocked}
          className="hidden"
          data-testid="ask-user-image-input"
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = '';
            if (files.length > 0) void addImageFiles(files);
          }}
        />
      )}
      <InteractionPromptCardShell
      rootRef={setCardNode}
      viewerState={viewerState}
      onViewerStateChange={onViewerStateChange}
      minimizedTitle={t(pending.withdrawalReason ? 'chat.askUserQuestion.withdrawn' : 'chat.askUserQuestion.pendingTitle')}
      minimizedMeta={minimizedMeta}
      restoreAriaLabel={t('chat.askUserQuestion.restoreAriaLabel')}
      minimizeAriaLabel={t('chat.askUserQuestion.minimizeAriaLabel')}
      minimizeDisabled={isAnimating}
      pinnedContent={voiceBridge
        ? <div className="flex flex-col gap-3">{voiceNotice}{customAnswerEntry}</div>
        : customAnswerEntry && speakerFilteredNotice
          ? <div className="flex flex-col gap-2">{customAnswerEntry}{speakerFilteredNotice}</div>
          : customAnswerEntry}
      headerLeading={headerLeading}
      headerSubContent={headerSubContent}
      footer={footerActions}
    >
      {pending.withdrawalReason && (
        <p role="status" className="whitespace-pre-wrap break-words text-13 leading-[1.45] text-[var(--text-secondary)]">
          {t('chat.askUserQuestion.withdrawnDraft', { reason: pending.withdrawalReason })}
        </p>
      )}
      <div
        className={cn(
          'flex flex-col gap-4 transition-[opacity,transform] duration-[var(--motion-base)] ease-[var(--motion-ease-move)]',
          slideClass,
        )}
      >
        <div className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between gap-4">
            <span className="min-w-0 break-words whitespace-pre-wrap text-15 font-medium leading-[1.45] text-[var(--ask-header-text)]">
              <QuestionReferenceText text={currentQ?.question ?? ''} onPreviewOpenChange={handleQuestionPreviewOpenChange} />
            </span>
            {pageIndicator && (
              <span className="shrink-0 text-13 tabular-nums text-[var(--ask-page-text)]">
                {pageIndicator}
              </span>
            )}
          </div>
          {sourceContextTarget && onJumpToMessage && (
            <div>
              <button
                type="button"
                data-testid="ask-user-source-jump"
                onClick={() => onJumpToMessage(sourceContextTarget.clientId)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[var(--border-default)] bg-[var(--surface-chip)]/60 px-2.5 py-1 text-12 font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <span>
                  {sourceContextTarget.kind === 'image'
                    ? t('chat.askUserQuestion.jumpToSourceImages')
                    : t('chat.askUserQuestion.jumpToSourceContext')}
                </span>
                <ArrowUpRight size={12} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>

        {options.length > 0 && (
          <div className="overflow-hidden rounded-xl border border-[var(--ask-option-border)] bg-[var(--ask-option-list-bg)]">
            {options.map((opt, idx) => {
              const { displayLabel, recommended } = parseRecommendedOptionLabel(opt.label, opt.recommended);
              const selected = isMultiSelect || singleSelectDraftMode ? selectedLabels.has(opt.label) : existingAnswer === opt.label;
              const rowClassName = cn(
                'flex w-full items-center justify-between px-4 py-3.5 text-left',
                'transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
                'hover:bg-[var(--ask-option-hover)]',
                selected && !isMultiSelect && 'bg-[var(--ask-option-hover)]',
              );
              const optionText = (
                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 select-text break-words text-14 font-medium text-[var(--ask-option-label)] [overflow-wrap:anywhere]">
                      {displayLabel}
                    </div>
                    {recommended && <AskOptionRecommendationBadge />}
                  </div>
                  {opt.description && (
                    <div className="mt-1 select-text break-words text-13 text-[var(--ask-option-desc)] [overflow-wrap:anywhere]">
                      {opt.description}
                    </div>
                  )}
                </div>
              );
              const numberBadge = showShortcutHints && (
                <div className="ml-3 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--ask-badge-bg)] text-13 font-medium tabular-nums text-[var(--ask-badge-text)]">
                  {idx + 1}
                </div>
              );
              const preview = opt.preview?.trim() ? opt.preview : undefined;
              return (
                <div key={opt.label}>
                  {idx > 0 && <div className="h-px bg-[var(--ask-option-divider)]" />}
                  {isMultiSelect ? (
                    <label
                      {...optionSelectionHandlers}
                      className={cn(
                        rowClassName,
                        voiceLocked ? 'cursor-not-allowed' : 'cursor-pointer',
                      )}
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        <Checkbox
                          checked={selectedLabels.has(opt.label)}
                          disabled={voiceLocked}
                          onChange={() => handleToggle(opt.label)}
                          className="disabled:opacity-100"
                        />
                        {optionText}
                      </div>
                      {numberBadge}
                    </label>
                  ) : (
                    <button
                      type="button"
                      disabled={voiceLocked}
                      aria-pressed={singleSelectDraftMode ? selectedLabels.has(opt.label) : undefined}
                      {...optionSelectionHandlers}
                      className={cn(
                        rowClassName,
                        voiceLocked ? 'cursor-not-allowed' : 'cursor-pointer',
                      )}
                      onClick={() => handleSingleSelect(opt.label)}
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-3">
                        {singleSelectDraftMode && selectedLabels.has(opt.label) && (
                          <Check size={16} aria-hidden="true" className="shrink-0 text-[var(--text-primary)]" />
                        )}
                        {optionText}
                      </div>
                      {numberBadge}
                    </button>
                  )}
                  {preview && (
                    <div
                      data-testid={`ask-user-option-preview-${idx + 1}`}
                      className={cn(
                        'mx-4 mb-3.5 max-h-44 overflow-y-auto overscroll-contain rounded-lg',
                        'border border-[var(--border-default)] bg-[var(--surface)] px-3.5 py-2.5',
                        'select-text text-13 leading-[1.5] text-[var(--text-primary)]',
                      )}
                    >
                      <OptionPreviewMarkdown
                        sourceKey={`option-${idx}`}
                        workingDir={fileContext.workingDir}
                        sessionId={fileContext.sessionId}
                        content={preview}
                        onPreviewSourceOpenChange={setPreviewSourceOpen}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {validationError && <p role="alert" className="text-13 text-[var(--text-danger)]">{validationError}</p>}

        {options.length === 0 && (
          <div className="flex flex-col">
            {imageRejectionStrip}
            <div
              data-testid="interaction-answer-composer"
              className={cn(
                'flex w-full min-w-0 gap-2 rounded-lg border border-[var(--ask-input-border)] bg-[var(--ask-input-bg)] focus-within:border-[var(--chat-input-border-focus)]',
                stackComposer ? 'flex-col p-3' : 'items-end py-2 pl-3 pr-2',
              )}
            >
              {imageThumbnailStrip}
              <AutoGrowingAnswerTextarea
                textareaRef={inputRef}
                voice={voiceBridge ? undefined : dictation}
                value={answerValue}
                readOnly={voiceLocked}
                onCompositionStart={markStarted}
                onPaste={handleTextareaPaste}
                onChange={(e) => { markStarted(); setAnswerText(e.target.value); }}
                onKeyDown={(e) => {
                  if (dictation.handleUndoKeyDown(e.nativeEvent)) {
                    e.preventDefault();
                    return;
                  }
                  if (isImeComposingKeyDown(e)) return;
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    submitDirectAnswer();
                  }
                  if (e.key === 'Escape') {
                    if (voiceSubmitRef.current || dictation.isBusy) return;
                    e.preventDefault();
                    handleSkip();
                  }
                }}
                placeholder={t('chat.askUserQuestion.answerPlaceholder')}
                autoFocus
                className={cn(
                  'min-h-[22px] min-w-0 bg-transparent text-14 leading-[1.571] outline-none',
                  stackComposer ? 'w-full' : 'my-[3px] flex-1',
                  'text-[var(--ask-input-text)]',
                  'placeholder:text-[var(--ask-input-placeholder)]',
                )}
              />
              <div className={cn('flex items-center justify-end gap-2', stackComposer ? 'w-full' : 'shrink-0')}>
                {addImageButton}
                {!voiceBridge && (
                  <VoiceInputButton
                    testId="ask-user-voice"
                    samplesRef={dictation.samplesRef}
                    state={dictation.state}
                    starting={voiceStarting}
                    disabled={voiceSubmitting}
                    shortcutLabel={voiceShortcutLabel}
                    emptyComposer={!answerValue.trim()}
                    stopPropagation
                    onStart={beginVoiceInput}
                    onStop={() => { void dictationRef.current.stop(); }}
                    onStopAndSend={submitDirectAnswer}
                    sendTargetRef={sendButtonRef}
                    canReleaseToSend={!voiceSubmitting}
                    releaseToSendActive={voiceReleaseToSendActive}
                    onReleaseToSendChange={setVoiceReleaseToSendActive}
                  />
                )}
                <Tip text={voiceSubmitting ? voiceSubmitLabel : voiceReleaseToSendActive ? t('newChat.chatInput.voiceInput.releaseToSend') : submitLabel}>
                  <button
                    ref={sendButtonRef}
                    type="button"
                    onClick={submitDirectAnswer}
                    disabled={voiceSubmitting || !canSubmitDirect}
                    aria-busy={voiceSubmitting}
                    data-testid={isCompletingBatch ? undefined : 'ask-user-custom-next'}
                    aria-label={submitLabel}
                    className={cn(
                      'relative flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full transition-[transform,background-color,color] duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
                      canSubmitDirect
                        ? 'bg-[var(--send-btn-bg)] text-[var(--send-btn-icon)] hover:bg-[var(--send-btn-hover-bg)] active:bg-[var(--send-btn-pressed-bg)]'
                        : 'bg-[var(--ask-send-disabled-bg)] text-[var(--ask-send-disabled-text)]',
                      voiceReleaseToSendActive && 'scale-[1.06] ring-[1.5px] ring-[var(--text-secondary)]',
                    )}
                  >
                    <span className={cn('inline-flex items-center justify-center', voiceSubmitting && 'opacity-0')}>
                      <CreateAgentSendIcon />
                    </span>
                    {voiceSubmitting && (
                      <span aria-hidden="true" className="absolute inset-0 flex items-center justify-center">
                        <Spinner size={14} />
                      </span>
                    )}
                  </button>
                </Tip>
              </div>
            </div>
          </div>
        )}
        {options.length === 0 && speakerFilteredNotice}
      </div>
    </InteractionPromptCardShell>
      {imageAttachmentsEnabled && isDragOver && viewerState !== 'minimized' && (
        <div
          data-testid="ask-user-drop-overlay"
          className="pointer-events-none absolute inset-0 z-raised flex items-center justify-center rounded-xl border-2 border-dashed border-[var(--chat-input-border-focus)] bg-[var(--ask-card-bg)]/90"
        >
          <div className="flex items-center gap-2 text-14 font-medium text-[var(--text-primary)]">
            <ImagePlus size={18} aria-hidden="true" />
            <span>{t('chat.askUserQuestion.dropImagesHint')}</span>
          </div>
        </div>
      )}
    </div>
  );
}

function OptionPreviewMarkdown({
  sourceKey,
  workingDir,
  sessionId,
  content,
  onPreviewSourceOpenChange,
}: {
  sourceKey: string;
  workingDir: string;
  sessionId: string | undefined;
  content: string;
  onPreviewSourceOpenChange: (source: string, open: boolean) => void;
}) {
  const handlePreviewOpenChange = useCallback(
    (open: boolean) => onPreviewSourceOpenChange(sourceKey, open),
    [onPreviewSourceOpenChange, sourceKey],
  );
  return (
    <MarkdownRenderer
      workingDir={workingDir}
      currentSessionId={sessionId}
      content={content}
      onPreviewOpenChange={handlePreviewOpenChange}
    />
  );
}
