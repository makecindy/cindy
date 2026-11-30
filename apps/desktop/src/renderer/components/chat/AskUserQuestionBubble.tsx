/**
 * AskUserQuestionBubble
 * ---------------------------------------------------------------------------
 * Surfaces answered AskUserQuestion calls back into the chat stream as Q/A
 * pairs, so the original prompt and the user's answer remain visible together
 * after the agent moves on.
 *
 * Pending questions live in the input overlay. Answered and expired questions
 * reach the stream, preserving the prompt and any explicit withdrawal reason
 * without inventing an answer or marking unanswered cards answered.
 *
 * Answer shapes covered:
 *   - single-select option       → plain label string
 *   - single-select custom input → plain typed string
 *   - multi-select               → JSON array string (multiple items)
 * Multiple selected items render as separate lines under the same A row.
 * Skipped/empty answers render a muted localized placeholder.
 *
 * Design reference: AskUserQuestion answered card — compact Q/A prefix style.
 */

import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import type { ChatMessage } from '@/lib/makerChatStore';
import { ChatImageView } from './ChatImageView';
import { repeatIndexes, structuredImageOccurrence } from './ImageGalleryContext';

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

interface AskUserQuestionBubbleProps {
  message: ChatMessage;
  sessionId?: string;
}

interface QuestionAnswerPair {
  question: string;
  answerItems: string[];
  skipped: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Decode one stored answer into its individual selected items. Multi-select is
 * persisted as a JSON array string (selected labels + optional custom text) →
 * one item each. Everything else (single label / custom text) is a single
 * plain-string item. Empty/whitespace entries are dropped.
 */
function parseAnswerItems(answer: string): string[] {
  const trimmed = answer.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.map((it) => String(it).trim()).filter((s) => s !== '');
    }
  } catch {
    // Not JSON — a plain label / custom string.
  }
  return [trimmed];
}

function buildQuestionAnswerPairs(message: ChatMessage, hasAnswerImages: boolean): QuestionAnswerPair[] {
  const {
    askUserQuestions: questions,
    askUserAnswers: answersMap,
    askUserReply: legacyReply,
  } = message;

  if (questions && questions.length > 0) {
    return questions.map((q, index) => {
      const rawAnswer = (q.id ? answersMap?.[q.id] : undefined) ?? answersMap?.[q.question] ?? '';
      const answerItems = parseAnswerItems(rawAnswer);
      const carriesImages = hasAnswerImages && index === questions.length - 1;
      return {
        question: q.question,
        answerItems,
        skipped: answerItems.length === 0 && !carriesImages,
      };
    });
  }

  if (legacyReply == null && !hasAnswerImages) return [];

  const answerItems = parseAnswerItems(legacyReply ?? '');
  return [
    {
      question: message.content.trim(),
      answerItems,
      skipped: answerItems.length === 0 && !hasAnswerImages,
    },
  ];
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function AskUserQuestionBubble({ message, sessionId }: AskUserQuestionBubbleProps) {
  const { t } = useTranslation();
  const { askUserStatus: status } = message;

  // Preserve unanswered history as well as answers and explicit withdrawals.
  if (status !== 'answered' && status !== 'expired') return null;

  const answerImages = status === 'answered' ? (message.askUserImages ?? []) : [];
  const pairs = buildQuestionAnswerPairs(message, answerImages.length > 0);

  if (pairs.length === 0) return null;

  const answerImageSrcs = answerImages.map((img) =>
    'url' in img ? img.url : `data:${img.mimeType};base64,${img.base64}`,
  );
  const answerImageRepeats = repeatIndexes(answerImageSrcs);

  return (
    <div
      className={cn(
        'flex w-full min-w-0 flex-col gap-2',
        'rounded-xl border border-[var(--border-default)]',
        'bg-[var(--surface-elevated)] py-3.5 px-4',
        'select-text',
      )}
    >
      {pairs.map((pair, index) => {
        const showImages = answerImages.length > 0 && index === pairs.length - 1;
        return (
        <div
          key={index}
          className={cn(
            'flex min-w-0 flex-col gap-2',
            index > 0 && 'border-t border-[var(--border-default)] pt-2',
          )}
        >
          {pair.question && (
            <div className="flex min-w-0 items-start gap-2">
              <span className="mt-0.5 w-[14px] shrink-0 select-none text-11 font-medium leading-[1.4] text-[var(--text-tertiary)]">
                Q
              </span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap text-13 font-normal leading-[1.45] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                {pair.question}
              </span>
            </div>
          )}

          <div className="flex min-w-0 items-start gap-2">
            <span className="mt-px w-[14px] shrink-0 select-none text-12 font-medium leading-[1.4] text-[var(--text-primary)]">
              {status === 'expired' ? '–' : '✓'}
            </span>
            {status === 'expired' ? (
              <span className="min-w-0 flex-1 whitespace-pre-wrap text-13 leading-[1.45] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                {message.askUserWithdrawalReason
                  ? `${t('chat.askUserQuestion.withdrawn')} · ${message.askUserWithdrawalReason}`
                  : t('chat.askUserQuestion.unanswered')}
              </span>
            ) : pair.skipped ? (
              <span className="min-w-0 flex-1 whitespace-pre-wrap text-13 font-medium italic leading-[1.45] text-[var(--text-tertiary)] [overflow-wrap:anywhere]">
                {t('chat.askUserQuestion.skippedAnswer')}
              </span>
            ) : (
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                {pair.answerItems.length > 0 && (
                  <div className="flex min-w-0 flex-col gap-0.5">
                    {pair.answerItems.map((item, itemIndex) => (
                      <span
                        key={itemIndex}
                        className="whitespace-pre-wrap text-13 font-medium leading-[1.45] text-[var(--text-primary)] [overflow-wrap:anywhere]"
                      >
                        {item}
                      </span>
                    ))}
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
        </div>
        );
      })}
    </div>
  );
}
