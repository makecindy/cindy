import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import { makerChatStore, type AskUserQuestionItem } from '@/lib/makerChatStore';
import { useRestoredQuestionCards, verifyRestoredQuestionIds, type RestoredQuestionCard } from '@/lib/restoredQuestionCards';
import { toast } from '@/lib/toast';
import { AskUserQuestionBubble } from './AskUserQuestionBubble';

export function RestoredQuestionsBar({ sessionId, liveQuestionActive }: { sessionId: string; liveQuestionActive: boolean }) {
  const { t, i18n } = useTranslation();
  const { restored, refresh } = useRestoredQuestionCards(sessionId);
  const [collapsed, setCollapsed] = useState<boolean | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  if (!restored) return null;
  const expanded = collapsed === null ? !liveQuestionActive : !collapsed;
  const total = restored.cards.length;
  const index = Math.max(0, restored.cards.findIndex((card) => card.clientId === selected));
  const current = restored.cards[index]!;
  const timeFormat = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium', timeStyle: 'short' });
  const step = (delta: number) => setSelected(restored.cards[(index + delta + total) % total]!.clientId);

  const submit = async (card: RestoredQuestionCard, questions: AskUserQuestionItem[], answers: Record<string, string>) => {
    let live: string[];
    try {
      live = await verifyRestoredQuestionIds(sessionId);
    } catch {
      toast.warning(t('chat.askUserQuestion.restoredVerifyFailed'));
      return false;
    }
    if (!live.includes(card.clientId)) {
      toast.info(t('chat.askUserQuestion.restoredStale'));
      void refresh();
      return false;
    }
    const next = restored.cards.slice(restored.cards.findIndex((item) => item.clientId === card.clientId) + 1)
      .find((item) => live.includes(item.clientId));
    const accepted = await makerChatStore.followUpExpiredAskUser(sessionId, { requestId: card.requestId, questions, answers, restored: true });
    if (accepted && next) setSelected(next.clientId);
    return accepted;
  };

  const close = async () => {
    setClosing(true);
    try {
      const dismissed = await window.electronAPI?.agentIsland?.dismissRestoredQuestions?.(sessionId, restored.batch);
      toast.info(t(dismissed ? 'chat.askUserQuestion.restoredDismissHint' : 'chat.askUserQuestion.restoredStale'));
      await refresh();
    } catch {
      toast.warning(t('newChat.permissionPrompt.submissionFailed'));
    } finally {
      setClosing(false);
    }
  };

  return (
    <div
      data-testid="restored-questions-bar"
      className="flex w-full min-w-0 flex-col rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]"
    >
      <div className="flex min-w-0 items-center gap-2 px-3 py-2">
        <button
          type="button"
          data-testid="restored-questions-toggle"
          aria-expanded={expanded}
          aria-label={t(expanded ? 'chat.askUserQuestion.restoredCollapse' : 'chat.askUserQuestion.restoredExpand')}
          onClick={() => setCollapsed(expanded)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-13 text-[var(--text-primary)]"
        >
          {expanded ? <ChevronUp size={14} strokeWidth={1.9} /> : <ChevronDown size={14} strokeWidth={1.9} />}
          <span className="truncate">{t('chat.askUserQuestion.restoredTitle', { count: total })}</span>
          <span
            data-testid="restored-questions-dot"
            className="size-2 shrink-0 rounded-full"
            style={{ backgroundColor: 'var(--card-status-awaiting)' }}
            aria-hidden
          />
        </button>
        <Tooltip.Root>
          <Tooltip.Trigger asChild>
            <Button
              type="button"
              variant="secondary"
              tone="quiet"
              size="xs"
              compact
              data-testid="restored-questions-close"
              disabled={closing}
              onClick={() => { void close(); }}
            >
              {t('chat.askUserQuestion.restoredDismiss')}
            </Button>
          </Tooltip.Trigger>
          <Tooltip.Content>{t('chat.askUserQuestion.restoredDismissHint')}</Tooltip.Content>
        </Tooltip.Root>
      </div>
      {expanded ? (
        <div className="flex max-h-[50vh] min-w-0 flex-col gap-2 overflow-y-auto border-t border-[var(--border-default)] px-3 py-2.5">
          <div className="flex min-w-0 items-center justify-between gap-2 text-12 text-[var(--text-secondary)]">
            <span className="min-w-0 flex-1">
              {current.askedAt === null ? null : t('chat.askUserQuestion.restoredAskedAt', { time: timeFormat.format(current.askedAt) })}
            </span>
            {total > 1 ? (
              <span className="flex shrink-0 items-center gap-1" data-testid="restored-questions-pager">
                <Button type="button" variant="secondary" tone="quiet" size="xs" compact
                  aria-label={t('chat.askUserQuestion.restoredPrevious')} onClick={() => step(-1)}>
                  <ChevronLeft size={14} strokeWidth={1.9} />
                </Button>
                <span className="tabular-nums">{t('chat.askUserQuestion.restoredPage', { index: index + 1, total })}</span>
                <Button type="button" variant="secondary" tone="quiet" size="xs" compact
                  aria-label={t('chat.askUserQuestion.restoredNext')} onClick={() => step(1)}>
                  <ChevronRight size={14} strokeWidth={1.9} />
                </Button>
              </span>
            ) : null}
          </div>
          <div data-testid="restored-question-card" className="min-w-0">
            {current.message ? (
              <AskUserQuestionBubble
                key={current.clientId}
                message={current.message}
                sessionId={sessionId}
                restored
                onFollowUp={(questions, answers) => submit(current, questions, answers)}
              />
            ) : (
              <div data-testid="restored-question-unavailable" className="flex min-w-0 flex-wrap items-center justify-between gap-2 text-13 text-[var(--text-secondary)]">
                <span className="min-w-0 flex-1">{t('chat.askUserQuestion.restoredLoadFailed')}</span>
                <Button type="button" variant="secondary" size="xs" onClick={() => { void refresh(); }}>
                  {t('chat.askUserQuestion.restoredRetry')}
                </Button>
              </div>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
