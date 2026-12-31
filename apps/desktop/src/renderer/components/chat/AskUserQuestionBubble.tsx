import { useContext, useEffect, useMemo, useState } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';
import { OwnedSharedTasksContext } from '@/features/device-link/ownedSharedTasks';
import { useTranslation } from 'react-i18next';
import { ArrowUpRight, Check } from 'lucide-react';
import {
  answerKey,
  askQuestionOptions,
  classifyAskUserCard,
  encodeMultiSelectAnswer,
  parseRecommendedOptionLabel,
  presentAskAnswerItem,
  type AskQuestionContextMessage,
  type AskQuestionContextTarget,
  type AskUserFollowUpEntry,
} from '@cindy/maker-shared/interaction';
import { parseToolResultPayload } from '@cindy/maker-shared';
import { hasSubagentParent } from '@cindy/maker-shared/message-render';
import { isSyntheticTriggerText } from '@cindy/maker-shared/synthetic-trigger';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { cn } from '@/lib/utils';
import { makerChatStore, type AskUserQuestionItem, type ChatMessage } from '@/lib/makerChatStore';
import { ChatImageView } from './ChatImageView';
import { AskOptionRecommendationBadge } from './AskOptionRecommendation';
import { repeatIndexes, structuredImageOccurrence } from './ImageGalleryContext';
import { useUnsentWork } from '@/lib/unsentWork';

export function toAskQuestionContextMessages(messages: readonly ChatMessage[]): AskQuestionContextMessage[] {
  const result: AskQuestionContextMessage[] = [];
  for (const msg of messages) {
    if (msg.syntheticPendingSnapshot === true || hasSubagentParent(msg)) continue;
    if (msg.role === 'tool_use' && (msg.toolName === 'AskUserQuestion' || msg.toolName === 'ExitPlanMode')) continue;
    if (msg.role === 'tool_result') {
      const payload = parseToolResultPayload(msg.content);
      const imageRefs: string[] = [];
      if (payload && payload._xdt_render_image !== false) {
        if (Array.isArray(payload.xdt_media_produced)) {
          for (const url of payload.xdt_media_produced) {
            if (typeof url === 'string' && url.trim()) imageRefs.push(url.trim());
          }
        }
        const processMedia = (payload as { cindy_process_media?: unknown }).cindy_process_media;
        if (Array.isArray(processMedia)) {
          for (const entry of processMedia) {
            if (!entry || typeof entry !== 'object') continue;
            const rec = entry as { kind?: unknown; url?: unknown };
            if (rec.kind === 'image' && typeof rec.url === 'string' && rec.url.trim()) {
              imageRefs.push(rec.url.trim());
            }
          }
        }
      }
      result.push({
        clientId: msg.clientId,
        id: msg.id,
        role: msg.role,
        toolUseId: msg.toolUseId,
        hasImage: imageRefs.length > 0,
        ...(imageRefs.length > 0 ? { imageRefs } : {}),
      });
      continue;
    }
    const imageRefs =
      msg.role === 'assistant' && msg.images?.length
        ? msg.images
            .map((image) => ('url' in image ? image.url || image.originalName : image.originalName || ''))
            .filter((ref) => ref.trim().length > 0)
        : [];
    const isHiddenSyntheticTrigger =
      msg.role === 'user'
      && !msg.systemCardType
      && (msg.isSyntheticTrigger === true || isSyntheticTriggerText(msg.content));
    result.push({
      clientId: msg.clientId,
      id: msg.id,
      role: msg.role,
      ...(msg.role === 'assistant' ? { text: msg.content } : {}),
      ...(msg.role === 'assistant' && msg.images?.length ? { hasImage: true } : {}),
      ...(imageRefs.length > 0 ? { imageRefs } : {}),
      ...(msg.toolUseId ? { toolUseId: msg.toolUseId } : {}),
      ...(msg.askUserRequestId ? { askUserRequestId: msg.askUserRequestId } : {}),
      ...(isHiddenSyntheticTrigger ? { isSyntheticTrigger: true } : {}),
    });
  }
  return result;
}

interface AskUserQuestionBubbleProps {
  message: ChatMessage;
  sessionId?: string;
  ownerDeviceId?: string | null;
  readOnly?: boolean;
  followUpEntry?: AskUserFollowUpEntry | null;
  sourceContextTarget?: AskQuestionContextTarget | null;
  onJumpToMessage?: (clientId: string) => void;
  autoOpenFollowUp?: boolean;
  restored?: boolean;
  onFollowUp?: (
    questions: AskUserQuestionItem[],
    answers: Record<string, string>,
  ) => Promise<boolean> | boolean | void;
}

export function AskUserQuestionBubble({
  message,
  sessionId,
  ownerDeviceId,
  readOnly = false,
  followUpEntry,
  sourceContextTarget,
  onJumpToMessage,
  autoOpenFollowUp = false,
  restored = false,
  onFollowUp,
}: AskUserQuestionBubbleProps) {
  const { t } = useTranslation();
  const owned = useContext(OwnedSharedTasksContext);
  const { askUserStatus: status } = message;
  const reopen = (autoOpenFollowUp || restored) && !readOnly;
  const [followUpOpen, setFollowUpOpen] = useState(reopen);
  useEffect(() => {
    if (reopen) setFollowUpOpen(true);
  }, [reopen]);
  const [submitting, setSubmitting] = useState(false);
  const [draftAnswers, setDraftAnswers] = useState<Record<string, string>>({});
  const [multiSelections, setMultiSelections] = useState<Record<string, string[]>>({});
  const [customTexts, setCustomTexts] = useState<Record<string, string>>({});

  const classification = useMemo(
    () =>
      classifyAskUserCard({
        status,
        questions: message.askUserQuestions,
        legacyQuestion: message.content,
        legacyReply: message.askUserReply,
        answers: message.askUserAnswers,
        skippedKeys: message.askUserSkippedKeys,
        withdrawalReason: message.askUserWithdrawalReason,
        answeredBy: message.askUserAnsweredBy,
      }),
    [
      status,
      message.askUserQuestions,
      message.content,
      message.askUserReply,
      message.askUserAnswers,
      message.askUserSkippedKeys,
      message.askUserWithdrawalReason,
      message.askUserAnsweredBy,
    ],
  );

  const canRender = (status === 'answered' || status === 'expired') && classification.items.length > 0;
  const allowFollowUp =
    !readOnly &&
    classification.canFollowUp &&
    (Boolean(onFollowUp) || Boolean(sessionId));

  const buildFollowUpAnswers = (): Record<string, string> => {
    const result: Record<string, string> = {};
    for (const q of classification.unansweredQuestions) {
      const k = answerKey(q);
      const opts = askQuestionOptions(q);
      if (q.multiSelect) {
        const selected = new Set(multiSelections[k] ?? []);
        const custom = (customTexts[k] ?? '').trim();
        if (selected.size > 0 || custom) {
          result[k] = encodeMultiSelectAnswer(opts, selected, custom);
        }
      } else {
        const custom = (customTexts[k] ?? '').trim();
        const chosen = draftAnswers[k] ?? '';
        const value = custom || chosen;
        if (value) result[k] = value;
      }
    }
    return result;
  };

  const hasAnyFollowUpDraft =
    canRender && followUpOpen && Object.keys(buildFollowUpAnswers()).length > 0;
  useUnsentWork('question', allowFollowUp && hasAnyFollowUpDraft);

  if (!canRender) return null;

  const answerImages = status === 'answered' ? (message.askUserImages ?? []) : [];

  const shared = isSharedTaskPeer(ownerDeviceId) || owned.some(task =>
    task.sessionId === sessionId && (task.local ? ownerDeviceId === null : task.hostDeviceId === ownerDeviceId),
  );
  const collaboratorLabel =
    classification.answeredCount > 0 && classification.answeredBy?.kind === 'shared_member'
      ? classification.answeredBy.displayName
        ? t('chat.askUserQuestion.answeredByCollaboratorNamed', {
            name: classification.answeredBy.displayName,
          })
        : t('chat.askUserQuestion.answeredByCollaborator')
      : shared && classification.answeredCount > 0 && classification.answeredBy?.kind === 'owner'
        ? t('chat.askUserQuestion.answeredByOwner')
        : null;

  const partialLabel =
    classification.kind === 'partial'
      ? t('chat.askUserQuestion.partiallyAnswered', {
          answered: classification.answeredCount,
          total: classification.items.length,
        })
      : null;

  const handleSubmitFollowUp = async () => {
    if (submitting) return;
    const finalAnswers = buildFollowUpAnswers();
    if (!Object.keys(finalAnswers).length) return;
    const answeredQuestions = classification.unansweredQuestions.filter((q) => {
      const k = answerKey(q);
      return Boolean(finalAnswers[k]?.trim());
    }) as AskUserQuestionItem[];
    if (!answeredQuestions.length) return;
    setSubmitting(true);
    try {
      const accepted = onFollowUp
        ? await onFollowUp(answeredQuestions, finalAnswers)
        : sessionId
          ? await makerChatStore.followUpExpiredAskUser(sessionId, {
              requestId: message.askUserRequestId,
              questions: answeredQuestions,
              answers: finalAnswers,
            })
          : false;
      if (accepted !== false) {
        setFollowUpOpen(false);
        setDraftAnswers({});
        setMultiSelections({});
        setCustomTexts({});
      }
    } finally {
      setSubmitting(false);
    }
  };

  const showSourceLink = Boolean(sourceContextTarget && sourceContextTarget.kind === 'image' && onJumpToMessage);

  const answerImageSrcs = answerImages.map((img) =>
    'url' in img ? img.url : `data:${img.mimeType};base64,${img.base64}`,
  );
  const answerImageRepeats = repeatIndexes(answerImageSrcs);

  const hasHeaderBadges = Boolean(collaboratorLabel || partialLabel || followUpEntry || showSourceLink);
  const inlineFirstFollowUp = !hasHeaderBadges && allowFollowUp && classification.items.length > 0;

  const followUpToggleButton = allowFollowUp && !restored ? (
    <Button
      type="button"
      variant="secondary"
      tone={followUpEntry ? 'quiet' : 'default'}
      size="xs"
      compact
      data-testid="ask-user-followup-toggle"
      className="shrink-0"
      onClick={() => setFollowUpOpen((open) => !open)}
    >
      {followUpOpen
        ? t('chat.askUserQuestion.cancelFollowUp')
        : followUpEntry
          ? t('chat.askUserQuestion.addFollowUp')
          : t('chat.askUserQuestion.answerAsFollowUp')}
    </Button>
  ) : null;

  return (
    <div
      data-testid="ask-user-history-bubble"
      className={cn(
        'flex w-full min-w-0 flex-col gap-2.5',
        !restored && 'rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] py-3.5 px-4',
        'select-text',
      )}
    >
      {!restored && (hasHeaderBadges || (allowFollowUp && !inlineFirstFollowUp)) && (
        <div
          className={cn(
            'flex flex-wrap items-center justify-between gap-2',
            classification.items.length > 0 && 'border-b border-[var(--border-default)] pb-2.5',
          )}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-12 text-[var(--text-tertiary)]">
            {partialLabel && (
              <span
                data-testid="ask-user-partial-badge"
                className="inline-flex items-center rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-11 font-medium text-[var(--text-secondary)]"
              >
                {partialLabel}
              </span>
            )}
            {collaboratorLabel && (
              <span data-testid="ask-user-collaborator-badge" className="text-12 text-[var(--text-secondary)]">
                {collaboratorLabel}
              </span>
            )}
            {followUpEntry && (
              followUpEntry.status === 'sent' && onJumpToMessage ? (
                <button
                  type="button"
                  data-testid="ask-user-followup-status-badge"
                  onClick={() => onJumpToMessage(followUpEntry.clientId)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-11 font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <span>{t('chat.askUserQuestion.followedUpBelow')}</span>
                  <ArrowUpRight size={11} aria-hidden="true" />
                </button>
              ) : (
                <span
                  data-testid="ask-user-followup-status-badge"
                  className="inline-flex items-center rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-11 font-medium text-[var(--text-secondary)]"
                >
                  {followUpEntry.status === 'sending'
                    ? t('chat.askUserQuestion.followUpSending')
                    : t('chat.askUserQuestion.followedUpBelow')}
                </span>
              )
            )}
            {showSourceLink && sourceContextTarget && onJumpToMessage && (
              <button
                type="button"
                data-testid="ask-user-history-source-jump"
                onClick={() => onJumpToMessage(sourceContextTarget.clientId)}
                className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[var(--border-default)] bg-transparent px-2 py-0.5 text-11 font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <span>{t('chat.askUserQuestion.jumpToSourceImages')}</span>
                <ArrowUpRight size={11} aria-hidden="true" />
              </button>
            )}
          </div>
          {followUpToggleButton}
        </div>
      )}

      {classification.items.map((item, index) => {
        const options = askQuestionOptions(item.question);
        const showImages = answerImages.length > 0 && index === classification.items.length - 1;
        const effectiveStatus = showImages && item.status !== 'withdrawn' ? 'answered' : item.status;
        const showInlineToggleOnQuestion = inlineFirstFollowUp && index === 0 && Boolean(item.question.question);
        const showInlineToggleOnAnswer = inlineFirstFollowUp && index === 0 && !item.question.question;
        return (
          <div
            key={`${item.key}:${index}`}
            data-testid={`ask-user-history-item-${index}`}
            data-question-status={effectiveStatus}
            className={cn(
              'flex min-w-0 flex-col gap-2',
              index > 0 && 'border-t border-[var(--border-default)] pt-2.5',
            )}
          >
            {item.question.question && (
              <div className="flex min-w-0 items-start justify-between gap-3">
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <span className="mt-0.5 w-[14px] shrink-0 select-none text-11 font-medium leading-[1.4] text-[var(--text-tertiary)]">
                    Q
                  </span>
                  <span className="min-w-0 flex-1 whitespace-pre-wrap text-13 font-normal leading-[1.45] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                    {item.question.question}
                  </span>
                </div>
                {showInlineToggleOnQuestion && followUpToggleButton}
              </div>
            )}

            {!(restored && effectiveStatus === 'unanswered') && <div className="flex min-w-0 items-start justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-start gap-2">
                <span
                  className={cn(
                    'mt-px w-[14px] shrink-0 select-none text-12 font-medium leading-[1.4]',
                    effectiveStatus === 'answered' ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]',
                  )}
                >
                  {effectiveStatus === 'answered' ? '✓' : '–'}
                </span>
                {effectiveStatus === 'withdrawn' ? (
                  <span className="min-w-0 flex-1 whitespace-pre-wrap text-13 leading-[1.45] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                    {classification.withdrawalReason
                      ? `${t('chat.askUserQuestion.withdrawn')} · ${classification.withdrawalReason}`
                      : t('chat.askUserQuestion.withdrawn')}
                  </span>
                ) : effectiveStatus === 'unanswered' ? (
                  <span className="min-w-0 flex-1 whitespace-pre-wrap text-13 leading-[1.45] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                    {t('chat.askUserQuestion.unanswered')}
                  </span>
                ) : effectiveStatus === 'skipped' ? (
                  <span className="min-w-0 flex-1 whitespace-pre-wrap text-13 font-medium italic leading-[1.45] text-[var(--text-tertiary)] [overflow-wrap:anywhere]">
                    {t('chat.askUserQuestion.skippedAnswer')}
                  </span>
                ) : (
                  <div className="flex min-w-0 flex-1 flex-col gap-2">
                    {item.answerItems.length > 0 && (
                      <div className="flex min-w-0 flex-col gap-0.5">
                        {item.answerItems.map((answer, ansIndex) => {
                          const { displayLabel, recommended } = presentAskAnswerItem(answer, options);
                          return (
                            <span key={ansIndex} className={cn(
                              'whitespace-pre-wrap text-13 font-medium leading-[1.45] text-[var(--text-primary)] [overflow-wrap:anywhere]',
                              recommended && 'flex items-start justify-between gap-2',
                            )}>
                              {recommended ? <span className="min-w-0">{displayLabel}</span> : displayLabel}
                              {recommended && <AskOptionRecommendationBadge />}
                            </span>
                          );
                        })}
                      </div>
                    )}
                    {showImages && (
                      <div className="flex flex-wrap items-start gap-2" data-testid="ask-user-answer-images">
                        {answerImages.map((img, imgIdx) => {
                          const isUrlMode = 'url' in img;
                          const src = answerImageSrcs[imgIdx]!;
                          const filename = img.originalName ?? `image-${imgIdx + 1}`;
                          return (
                            <ChatImageView
                              key={`ask-img-${imgIdx}`}
                              src={src}
                              filename={filename}
                              variant="user-attached"
                              sessionId={sessionId}
                              annotationSourceUrl={isUrlMode ? img.annotationSourceUrl : undefined}
                              annotationStrokes={isUrlMode ? img.annotationStrokes : undefined}
                              galleryOccurrence={structuredImageOccurrence(answerImageRepeats[imgIdx]!)}
                            />
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
              {showInlineToggleOnAnswer && followUpToggleButton}
            </div>}

            {followUpOpen && effectiveStatus === 'unanswered' && (
              <div
                data-testid={`ask-user-followup-editor-${index}`}
                className={cn('flex flex-col gap-2', !restored && 'mt-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface-chip)]/40 p-3')}
              >
                {options.length > 0 && (
                  <div className="flex flex-col gap-1.5">
                    {options.map((opt, optIdx) => {
                      const { displayLabel, recommended } = parseRecommendedOptionLabel(opt.label, opt.recommended);
                      const selected = item.question.multiSelect
                        ? (multiSelections[item.key] ?? []).includes(opt.label)
                        : draftAnswers[item.key] === opt.label && !(customTexts[item.key] ?? '').trim();
                      const optionFrameClass = cn(
                        'flex w-full min-w-0 items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors',
                        submitting ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
                        selected
                          ? 'border-[var(--border-strong)] bg-[var(--surface-elevated)]'
                          : 'border-[var(--border-default)] bg-transparent hover:bg-[var(--ask-option-hover)]',
                      );
                      const optionCopy = (
                        <div className="min-w-0 flex-1">
                          <div className="break-words text-13 font-medium text-[var(--text-primary)] [overflow-wrap:anywhere]">{displayLabel}</div>
                          {opt.description && <div className="mt-0.5 break-words text-12 text-[var(--text-secondary)] [overflow-wrap:anywhere]">{opt.description}</div>}
                        </div>
                      );
                      return item.question.multiSelect ? (
                        <label key={`${opt.label}:${optIdx}`} className={optionFrameClass}>
                          <Checkbox
                            checked={selected}
                            disabled={submitting}
                            onChange={() => {
                              setMultiSelections((prev) => {
                                const current = new Set(prev[item.key] ?? []);
                                if (current.has(opt.label)) current.delete(opt.label);
                                else current.add(opt.label);
                                return { ...prev, [item.key]: [...current] };
                              });
                            }}
                          />
                          {optionCopy}
                          {recommended && <AskOptionRecommendationBadge />}
                        </label>
                      ) : (
                        <button
                          key={`${opt.label}:${optIdx}`}
                          type="button"
                          disabled={submitting}
                          aria-pressed={selected}
                          onClick={() => {
                            setDraftAnswers((prev) => ({ ...prev, [item.key]: opt.label }));
                            setCustomTexts((prev) => ({ ...prev, [item.key]: '' }));
                          }}
                          className={cn(
                            optionFrameClass,
                            'justify-between focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                          )}
                        >
                          {optionCopy}
                          {selected && <Check size={14} aria-hidden="true" className="shrink-0 text-[var(--text-primary)]" />}
                          {recommended && <AskOptionRecommendationBadge />}
                        </button>
                      );
                    })}
                  </div>
                )}
                <input
                  type="text"
                  data-testid={`ask-user-followup-input-${index}`}
                  value={customTexts[item.key] ?? ''}
                  disabled={submitting}
                  onChange={(event) => {
                    const value = event.target.value;
                    setCustomTexts((prev) => ({ ...prev, [item.key]: value }));
                    if (!item.question.multiSelect && value.trim()) {
                      setDraftAnswers((prev) => {
                        const next = { ...prev };
                        delete next[item.key];
                        return next;
                      });
                    }
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      void handleSubmitFollowUp();
                    }
                  }}
                  placeholder={t('chat.askUserQuestion.answerPlaceholder')}
                  className="h-9 w-full rounded-lg border border-[var(--ask-input-border)] bg-[var(--ask-input-bg)] px-3 text-13 text-[var(--ask-input-text)] placeholder:text-[var(--ask-input-placeholder)] outline-none focus:border-[var(--chat-input-border-focus)]"
                />
              </div>
            )}
          </div>
        );
      })}

      {followUpOpen && allowFollowUp && (
        <div className="mt-1 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-default)] pt-2.5">
          <span className="min-w-[180px] flex-1 text-12 leading-[1.45] text-[var(--text-tertiary)]">
            {t(restored ? 'chat.askUserQuestion.restoredFollowUpDisclaimer' : 'chat.askUserQuestion.followUpDisclaimer')}
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {!restored && <Button
              type="button"
              variant="secondary"
              size="xs"
              compact
              disabled={submitting}
              onClick={() => setFollowUpOpen(false)}
            >
              {t('chat.askUserQuestion.cancelFollowUp')}
            </Button>}
            <Button
              type="button"
              variant="primary"
              size="xs"
              compact
              data-testid="ask-user-followup-submit"
              loading={submitting}
              disabled={submitting || !hasAnyFollowUpDraft}
              onClick={() => void handleSubmitFollowUp()}
            >
              {t('chat.askUserQuestion.sendFollowUp')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
