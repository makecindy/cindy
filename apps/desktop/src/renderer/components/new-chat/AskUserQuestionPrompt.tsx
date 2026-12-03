import {
  askAnswerError,
  askQuestionOptions,
  parseRecommendedOptionLabel,
  answerKey,
  type AskQuestionContextTarget,
} from "@cindy/maker-shared";
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { AskOptionRecommendationBadge, recommendedOptionHover, recommendedOptionSelected, recommendedOptionSurface } from '@/components/chat/AskOptionRecommendation';
import { Spinner } from '@/components/ui/spinner';
/**
 * AskUserQuestionPrompt
 * ---------------------------------------------------------------------------
 * Multi-step wizard that replaces ChatInput when the Agent asks questions.
 * Supports single-select (click to advance), multi-select (checkbox + Next),
 * random-access overview across pending questions and multi-question steps,
 * Back navigation, Skip, lightweight in-session context links, and slide animation.
 *
 *
 * Answer encoding (F7.5):
 *   - Single-select: label string (e.g. "Option A")
 *   - Multi-select: JSON array string (e.g. '["Option A","Option C"]')
 *   - Skip: empty string "" + explicit skippedKeys entry
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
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

interface AutoGrowingAnswerTextareaProps extends Omit<
  TextareaHTMLAttributes<HTMLTextAreaElement>,
  'value'
> {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  voice?: ReturnType<typeof useAskUserDictation>;
}

/**
 * Keeps AskUserQuestion answers readable in place while preserving the prompt
 * card's context. Six-ish lines stay visible; longer answers scroll internally
 * instead of growing over the question and option list.
 */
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
          try { field.setPointerCapture(pointerId); } catch { /* The pointer may have left the window. */ }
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
      // Native text dragging can swallow pointermove/up. Keep ordinary drags,
      // but cancel their pending hold; an active hold must retain its release.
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

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

interface AskUserQuestionPromptProps {
  /** Only the task owning hardware actions may consume window-level shortcuts. */
  keyboardShortcutsEnabled?: boolean;
  voiceBridge?: VoiceQuestionBridge;
  /**
   * The card belongs to an Orca lead. When no card holds focus, the voice
   * shortcut goes to a lead card before a worker card that appeared later.
   */
  voiceShortcutPreferred?: boolean;
  /**
   * The host view is actually on screen. A card can stay mounted inside a
   * collapsed or hidden panel with a CSS box, so geometry alone cannot tell.
   */
  hostVisible?: boolean;
  /** Enable image paste/drop/picker for local Desktop async questions only. */
  allowImageAttachments?: boolean;
  sessionId?: string;
  workingDir?: string;
  remoteHostId?: string | null;
  pending: PendingAskUser;
  pendingQuestions?: PendingAskUser[];
  onSelectQuestion?: (requestId: string) => void;
  /** Lightweight soft link back to the session's source image or question context message. */
  sourceContextTarget?: AskQuestionContextTarget | null;
  onJumpToMessage?: (clientId: string) => void;
  onAnswer: (
    requestId: string,
    answers: Record<string, string>,
    optionsOrAttachments?: AttachedFile[] | { dismissed?: boolean; skippedKeys?: string[]; attachments?: AttachedFile[] },
  ) => void;
  /**
   * F-AUQ-MIN-1: 'expanded' (default) renders the full Prompt card with the
   * Minimize button in its header. 'minimized' renders the 880×44 collapsed
   * bar in the same ChatInput slot — see the early return below. The component
   * intentionally stays mounted across both states so wizard state
   * (currentIndex / answers / selectedLabels / customInput) is preserved
   * verbatim across folds (F-AUQ-MIN-4).
   */
  viewerState: AskUserViewerState;
  /** F-AUQ-MIN-2/4: emit a viewer-state change (Minimize / Restore button). */
  onViewerStateChange: (next: AskUserViewerState) => void;
  /**
   * F-AUQ-DRAFT: Persisted in-progress wizard state from the per-session
   * store. Hydrated on mount when `draft.requestId === pending.requestId`.
   * Why we need this even though wizard state already lives in useState:
   * this component sits inside a `pendingAskUser ? <Prompt> : ...` branch in
   * the parent (CCAgentSessionView). Switching to another session — where
   * pendingAskUser is null — unmounts the component and wipes its useState.
   * Switching back would otherwise re-mount at currentIndex=0 with no
   * answers, forcing the user to redo every step they had already completed.
   */
  draft: AskUserDraft | null;
  /** F-AUQ-DRAFT: emit a draft update on every wizard state change. */
  onDraftChange: (next: AskUserDraft | null) => void;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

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
  // Match the store's content comparison, including option order and metadata.
  // Fixed field order avoids treating JSON property order as a new question;
  // absent and empty options are equivalent, as in the reducer.
  const questionsIdentity = props.pending.questions.map((question) => [
    question.id,
    question.question,
    question.header,
    question.multiSelect,
    question.answerConstraints,
    (question.options ?? []).map((option) => [option.label, option.description, option.preview]),
  ]);
  const formKey = JSON.stringify([sessionId, props.pending.requestId, questionsIdentity]);
  // Repeated snapshots keep this form mounted. A changed session, request or
  // question starts from its own draft (cleared by the store on content changes).
  return <ChatSessionFileProvider value={fileContext}>
    <AskUserQuestionForm key={formKey} sessionId={sessionId} {...props} />
  </ChatSessionFileProvider>;
}

function AskUserQuestionForm({
  keyboardShortcutsEnabled: keyboardShortcutsRequested = true,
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
  // A companion split pane (e.g. a group chat) reports whether it owns the route;
  // callers that already pass task ownership are unaffected outside such panes.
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

  // ── Wizard state ──
  // F-AUQ-DRAFT: lazy-init from the per-session store so a remount caused by
  // session-switch (parent unmounts us when its other-session pendingAskUser
  // is null) restores the user's progress instead of resetting to step 1.
  // We only trust `draft` when its requestId matches the current pending
  // batch — a stale draft from a previous question batch must be ignored.
  // Note: `requestId` is captured in the lazy initializer closure on first
  // render; subsequent prop updates do NOT re-run the initializer (that is
  // useState's documented behavior). The public wrapper remounts this form
  // when the session, request or question content changes. For a new or changed
  // question batch the store clears `askUserDraft`, so the form starts fresh.
  const [currentIndex, setCurrentIndex] = useState<number>(() =>
    draft && draft.requestId === requestId ? Math.min(draft.currentIndex, Math.max(0, questions.length - 1)) : 0,
  );
  // answers[questionText] = reply string
  const [answers, setAnswers] = useState<Record<string, string>>(() =>
    draft && draft.requestId === requestId ? draft.answers : {},
  );
  const [skippedKeys, setSkippedKeys] = useState<Set<string>>(() =>
    new Set(draft && draft.requestId === requestId ? draft.skippedKeys ?? [] : []),
  );
  const [confirmedKeys, setConfirmedKeys] = useState<Set<string>>(() =>
    new Set(draft && draft.requestId === requestId ? draft.confirmedKeys ?? [] : []),
  );
  // Multi-select: set of selected labels for current question
  const [selectedLabels, setSelectedLabels] = useState<Set<string>>(() => new Set(draft?.selectedLabels ?? []));
  // Custom input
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
  const imageAttachmentsEnabled = Boolean(
    allowImageAttachments && pending.delivery === 'async' && !currentQ?.answerConstraints,
  );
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
      if (options.length > 0) setShowCustomInput(true);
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
    imageAttachmentsEnabled && !isMultiSelect && !isWithdrawn && options.length > 0 && (showCustomInput || hasAttachedImages);
  const selectedSingleOption = singleSelectDraftMode
    ? options.find((opt) => selectedLabels.has(opt.label))?.label ?? ''
    : '';
  const cardRef = useRef<HTMLElement | null>(null);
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
  // A shortcut press emits `start` then, on release, `tap`. The flag lives in a
  // ref because opening the free-text row re-creates the effect that owns the
  // listener — an effect-local flag would be lost and the tap would stop the
  // recording the same press just started.
  const voiceShortcutStartedPressRef = useRef(false);
  // This form remounts for every new session, request or question set, so the
  // mount order is the order in which cards appeared.
  const [voiceShortcutOrder] = useState(nextAskUserVoiceShortcutOrder);
  const { settings: voiceSettings } = useVoiceInputSettings();
  const answerValue = dictation.liveText ?? customInput;
  const composerExpanded = useAnswerComposerExpanded(inputRef, answerValue, askAnswerMaxHeight);
  const voiceShortcutLabel = formatVoiceInputShortcut(voiceSettings.shortcut);
  const voiceStarting = dictation.state === 'listening' && !dictation.captureReady;

  // ── Animation state ──
  const [slideDirection, setSlideDirection] = useState<'left' | 'right' | null>(null);
  const [isAnimating, setIsAnimating] = useState(false);
  // Snapshot of button-bar JSX taken before animation starts.
  // During animation, render this snapshot so buttons don't flash.
  const buttonsSnapshotRef = useRef<React.ReactNode>(null);

  // Check if this question was already answered (revisiting via Back)
  const existingAnswer = currentQ ? answers[answerKey(currentQ)] : undefined;
  const withdrawnDraftRef = useRef<string | null>(null);
  useEffect(() => {
    const key = `${requestId}:${currentIndex}`;
    if (!isWithdrawn || withdrawnDraftRef.current === key) return;
    withdrawnDraftRef.current = key;
    setCustomInput(withdrawnQuestionDraftText(customInput, selectedLabels, existingAnswer));
    setSelectedLabels(new Set());
    setShowCustomInput(true);
  }, [isWithdrawn, requestId, currentIndex, customInput, selectedLabels, existingAnswer]);


  // ── Helper: compute selectedLabels for a given question index ──
  // Used both by useEffect (current question) and by advance/handleBack
  // to pre-set state before the index changes, preventing flash.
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
          // Not JSON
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
          // Not JSON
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

  // ── Restore multi-select state when navigating back ──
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

  // Save the unfinished field as well as completed answers across unmounts.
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

  // Whether submitting the current question finishes the entire batch (no other unanswered questions remain).
  const isCompletingBatch = useMemo(() => {
    if (totalQuestions <= 1) return true;
    const addressed = new Set(confirmedKeys);
    if (currentQ) addressed.add(answerKey(currentQ));
    return findNextUnaddressedIndex(currentIndex, addressed, skippedKeys) === -1;
  }, [answers, confirmedKeys, currentIndex, currentQ, findNextUnaddressedIndex, skippedKeys, totalQuestions]);

  // ── Snapshot current buttons before animation starts ──
  const snapshotButtons = useCallback(() => {
    // Capture a static copy of the current button bar's DOM via a frozen JSX snapshot.
    // This uses the current values at call time, not reactive state.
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

  // ── Save or clear in-progress draft when leaving a question without confirming ──
  // Confirmed state only survives when the user leaves the question untouched.
  // Modifying or clearing a previously confirmed answer removes its confirmation
  // so submitting another question cannot silently send stale or unvalidated input.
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

  // ── Jump directly to any question in a multi-question batch ──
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

  // ── Advance to next unanswered question or submit all ──
  const advance = useCallback(
    (answer: string, submitAttachments?: AttachedFile[], isExplicitSkip = false) => {
      const hasImages = imageAttachmentsEnabled && (submitAttachments?.length ?? 0) > 0;
      const error = hasImages && !answer ? null : askAnswerError(currentQ, answer);
      if (error) {
        setValidationError(t(`chat.askUserQuestion.validation.${error.key}`, { count: error.count }));
        return;
      }
      setValidationError(null);
      // Invalidate ASR captured before a manual/voice answer immediately, including
      // the animation interval and the host's asynchronous submission receipt.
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
        // Every question in this batch now has an explicit answer or skip — submit all.
        emitAnswer(updated, nextSkipped, hasImages ? submitAttachments : undefined);
      } else {
        // Freeze buttons before animation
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

  // ── Single-select: click option -> advance (or select in supplement/image draft mode) ──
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

  // ── Multi-select: toggle checkbox ──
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

  // ── Multi-select: Next button → encode as JSON array string ──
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
      // Keep option order, followed by the finalized free-text answer.
      const parts = options.filter((o) => selectedLabels.has(o.label)).map((o) => o.label);
      if (trimmed) parts.push(trimmed);
      return parts.length > 0 ? JSON.stringify(parts) : '';
    });
  }, [attachedImagesRef, imageAttachmentsEnabled, options, selectedLabels, submitWithDictation]);

  // ── Back ──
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

  // ── Skip ──
  const handleSkip = useCallback(() => {
    if (voiceSubmitRef.current) return;
    if (isCompletingBatch) discardImageAttachments();
    advance('', undefined, true);
  }, [advance, discardImageAttachments, isCompletingBatch]);

  // ── Custom input toggle ──
  const handleCustomOptionClick = useCallback(() => {
    if (voiceSubmitRef.current || currentQ?.answerConstraints?.choices) return;
    setShowCustomInput(true);
    setTimeout(() => inputRef.current?.focus(), 0);
  }, [currentQ]);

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
      setShowCustomInput(true);
      return true;
    }
    inputRef.current?.focus();
    return session.start();
  }, [options.length, showCustomInput, voiceBridge, currentQ]);

  useEffect(() => {
    if (voiceBridge || !showCustomInput || !pendingVoiceStartRef.current) return;
    pendingVoiceStartRef.current = false;
    inputRef.current?.focus();
    dictationRef.current.start();
  }, [showCustomInput, voiceBridge]);

  // Companion voice mode owns microphone capture and question ASR while open.
  useEffect(() => {
    if (!voiceBridge) return;
    pendingVoiceStartRef.current = false;
    if (dictationRef.current.isBusy) void dictationRef.current.stop();
  }, [voiceBridge]);

  useEffect(() => {
    if (voiceBridge) return;
    // Every card hears each press; the owner check lets exactly one act. A
    // minimized card hides its microphone, so it may only stop a running take.
    const shortcutCard = registerAskUserVoiceShortcutCard(voiceShortcutOrder, {
      preferred: voiceShortcutPreferred,
      getElement: () => cardRef.current,
      isBusy: () => dictationRef.current.isBusy || pendingVoiceStartRef.current,
      canStart: () => viewerState !== 'minimized' && hostVisible,
    });
    const claim = (phase?: 'start' | 'tap' | 'end') => {
      const now = performance.now();
      if (now - voiceShortcutAtRef.current < 250) return;
      voiceShortcutAtRef.current = now;
      const session = dictationRef.current;
      if (session.state === 'submitting' || session.state === 'refining') return;
      // `tap` closes a quick press, `end` closes a held one; no phase means the
      // local keyboard handler (a plain modifier combo) pressed the shortcut.
      if (phase === 'tap') {
        // The tap of the press that just started dictation must not stop it.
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
      // No defaultPrevented check: an unfocused sibling composer swallows every
      // matching press to keep it out of other inputs, so that flag says nothing
      // about who should act. Ownership alone decides.
      if (!shortcutCard.owns(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      claim();
    };
    window.addEventListener('keydown', onKeyDown, true);
    const unsubscribe = window.electronAPI?.voiceInput?.onGlobalShortcutTrigger?.((payload) => {
      // Leaving a press unclaimed lets the composer or the global overlay take it.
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

  // ── Custom input submit (single-select mode) ──
  const handleCustomSubmit = useCallback(() => {
    if (isMultiSelect) {
      // In multi-select, custom text is part of the selection — click Next to submit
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
    // advance restores the next page when navigating. On the final page keep
    // this field retryable until the host confirms and removes the card.
  }, [attachedImagesRef, imageAttachmentsEnabled, isMultiSelect, options, selectedLabels, submitWithDictation]);

  // ── Direct free-text answer when no option rows render ──
  // Multi-select keeps the documented JSON-array encoding (`["text"]`), otherwise
  // the answer cannot be parsed back when the user returns to edit this question.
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

  // Card-level clipboard image paste: works even before the custom text field is
  // opened, while never intercepting pastes aimed at another editable control.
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
          handleSingleSelect(options[result.indices[0]].label);
        } else if (isMultiSelect) {
          markStarted();
          setSelectedLabels((previous) => new Set([...previous, ...result.indices.map((index) => options[index].label)]));
          // Consecutive spoken choices add to the visible draft. Explicit cancel
          // clears it; manual checkboxes still allow removing individual choices.
          setVoiceFeedback('confirm');
        } else {
          setVoiceFeedback('ambiguous');
        }
      } else if (!options.length && result.kind === 'unknown') {
        // Free text is previewed in the same draft and explicitly confirmed.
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
  // A companion call's question bridge shows this on the call bar instead.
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

  // ── Keyboard shortcuts ──
  useEffect(() => {
    if (!keyboardShortcutsEnabled) return;
    const handler = (e: KeyboardEvent) => {
      // File previews can keep focus on their question or option link. Their keys
      // must never select or skip an answer, including during the closing fade.
      if (referencePreviewOpen || hasOpenLightboxLayer()) return;
      // F-AUQ-MIN-5: minimized 时数字键 1-N / 回车 / N+1 全部透传，
      // 避免"无视觉反馈地选中选项"。Escape 仍保留——满足 F-AUQ-MIN-5 的取消语义。
      if (viewerState === 'minimized' && e.key !== 'Escape') return;
      // Numbers typed into the sidebar search, a terminal or a rename field,
      // and Escape that closed a menu, belong to that place — not to this
      // question. The answer inputs handle their own keys.
      if (shouldCardShortcutYield(e, e.key === 'Escape' ? 'dismiss' : 'character', cardRef.current)) return;

      // Dictation owns the answer field until it stops: switching questions
      // would write the rest of the transcript into a different answer.
      if (dictationRef.current.isBusy || voiceSubmitRef.current) return;

      if (isWithdrawn) {
        if (e.key === 'Escape') { e.preventDefault(); discardImageAttachments(); onAnswer(requestId, {}); }
        return;
      }

      // If custom input is focused in single-select mode, handle Escape only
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

      // If custom input is focused in multi-select mode, let text input handle events
      if (showCustomInput && isMultiSelect) {
        if (e.key === 'Escape') {
          if (hasAttachedImages) return;
          e.preventDefault();
          setShowCustomInput(false);
          setCustomInput('');
        }
        return;
      }

      // Number keys 1-N select/toggle options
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
        // N+1 for custom input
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

  // ── Animation classes ──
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

  // ── Free-text entry (pinned, always visible) ──
  // The model's own "other" option is filtered out of the option list and this
  // host entry stands in for it. It lives outside the card's scroll region so a
  // long option list can never push the user's only free-text escape out of
  // view (DESIGN.md §4: permanent entries pin below the scroll region).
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
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (isMultiSelect) handleNext();
                  else handleCustomSubmit();
                }
                if (e.key === 'Escape') {
                  // Closing the row mid-dictation would leave the rest of the
                  // transcript writing into a hidden field.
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
                // One line beside the 30px actions; centred on them by the margin.
                stackComposer ? 'w-full' : 'my-[3px] flex-1',
                'text-[var(--ask-input-text)] placeholder:text-[var(--ask-input-placeholder)]',
                'select-text',
              )}
            />
            {/* Image, voice and submit stay in one cluster: beside a single-line answer,
                then below the full-width text once it wraps or has thumbnails. */}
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
          // The number badge stays last so it lines up with the option badges
          // above; image and microphone sit just before it, matching the
          // expanded answer row.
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
                // Visual cue only, aligned with the option checkboxes above: the row
                // button opens the answer field, so this box takes no focus or clicks.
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
              {/* The visible badge moved out of the button; keep its number in the
                  button for screen readers, as the option rows do. */}
              <span className="sr-only">{options.length + 1}</span>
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
            {/* Pointer shortcut only: the row button above already carries the
                action and its number for keyboard and screen-reader users. */}
            <div
              aria-hidden="true"
              data-testid="ask-user-custom-badge"
              onClick={handleCustomOptionClick}
              className="flex h-[28px] w-[28px] shrink-0 cursor-pointer items-center justify-center rounded-lg bg-[var(--ask-badge-bg)] text-13 font-medium text-[var(--ask-badge-text)]"
            >
              {options.length + 1}
            </div>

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
      {/* Pending question overview across queued async questions: see all unanswered at a glance & jump directly */}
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

  // ── Render ──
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
      {/* Content area — participates in slide animation */}
      <div
        className={cn(
          'flex flex-col gap-4 transition-[opacity,transform] duration-[var(--motion-base)] ease-[var(--motion-ease-move)]',
          slideClass,
        )}
      >
        {/* Question Row (header chip / step pills moved to top header bar above) */}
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

        {/* Options Container */}
        {options.length > 0 && (
          <div className="overflow-hidden rounded-xl border border-[var(--ask-option-border)] bg-[var(--ask-option-list-bg)]">
            {options.map((opt, idx) => {
              const { displayLabel, recommended } = parseRecommendedOptionLabel(opt.label, opt.recommended);
              const selected = isMultiSelect || singleSelectDraftMode ? selectedLabels.has(opt.label) : existingAnswer === opt.label;
              const rowClassName = cn(
                'flex w-full items-center justify-between px-4 py-3.5 text-left',
                'transition-colors focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]',
                recommended && recommendedOptionSurface,
                recommended ? recommendedOptionHover : 'hover:bg-[var(--ask-option-hover)]',
                selected && (recommended ? recommendedOptionSelected : !isMultiSelect && 'bg-[var(--ask-option-hover)]'),
              );
              const optionText = (
                <div className="min-w-0 flex-1">
                  <div className="break-words text-14 font-medium text-[var(--ask-option-label)] [overflow-wrap:anywhere]">
                    {displayLabel}
                  </div>
                  {opt.description && (
                    <div className="mt-1 break-words text-13 text-[var(--ask-option-desc)] [overflow-wrap:anywhere]">
                      {opt.description}
                    </div>
                  )}
                </div>
              );
              const rowEnd = (
                <div className="ml-3 flex shrink-0 items-center gap-2 self-stretch">
                  {recommended && <AskOptionRecommendationBadge />}
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--ask-badge-bg)] text-13 font-medium tabular-nums text-[var(--ask-badge-text)]">
                    {idx + 1}
                  </div>
                </div>
              );
              const preview = opt.preview?.trim() ? opt.preview : undefined;
              return (
                <div key={opt.label}>
                  {idx > 0 && <div className="h-px bg-[var(--ask-option-divider)]" />}
                  {isMultiSelect ? (
                    // Multi-select rows are real checkboxes (shared Checkbox, DESIGN.md §4);
                    // the label keeps the whole row clickable.
                    <label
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
                      {rowEnd}
                    </label>
                  ) : (
                    <button
                      type="button"
                      disabled={voiceLocked}
                      aria-pressed={singleSelectDraftMode ? selectedLabels.has(opt.label) : undefined}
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
                      {rowEnd}
                    </button>
                  )}
                  {preview && (
                    // Rendered outside the option button/label so reading, scrolling,
                    // selecting text or opening links never triggers single-select submit.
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

        {/* Free-text input when no options */}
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
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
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
