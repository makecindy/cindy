import { useCallback, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, Check } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  askQuestionOptions,
  parseRecommendedOptionLabel,
  permissionTitle,
} from '@cindy/maker-shared/interaction';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { errorReasonI18nKey } from '@/components/chat/errorReasonI18n';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { cn } from '@/lib/utils';
import { providerErrorExplanation } from '@/utils/streamInterruptError';
import {
  answerDecisionPermission,
  answerDecisionQuestion,
  readDecisionCondition,
  rememberDecisionCondition,
} from './companionDecisionActions';
import type { CompanionDecision, CompanionProblem, DecisionPanelItem, DecisionSubmission } from './companionDecisions';

type QuestionDecision = Extract<CompanionDecision, { kind: 'question' }>;
type PermissionDecision = Extract<CompanionDecision, { kind: 'permission' }>;

interface AnswerProps {
  busy: boolean;
  allowClick: () => boolean;
  onAnswered: () => void;
}

function QuestionAnswer({ decision, submission, busy, allowClick, onAnswered }: AnswerProps & {
  decision: QuestionDecision;
  submission?: DecisionSubmission;
}) {
  const { t } = useTranslation();
  const [condition, setCondition] = useState(() => readDecisionCondition(decision));
  const [picked, setPicked] = useState<string | null>(null);
  const options = askQuestionOptions(decision.question);
  const detailed = options.some((option) => option.description);
  const canAddCondition = !decision.question.answerConstraints?.choices;
  const send = (label: string) => {
    if (busy || !allowClick() || !answerDecisionQuestion(decision, label, canAddCondition ? condition : '')) return;
    setPicked(label);
    onAnswered();
  };
  return (
    <div className="flex flex-col gap-2">
      {options.length > 0 ? (
        <div className={cn('flex gap-2', detailed ? 'flex-col' : 'flex-wrap')}>
          {options.map((option) => {
            const { displayLabel, recommended } = parseRecommendedOptionLabel(option.label, option.recommended);
            return (
              <Button
                key={option.label}
                variant="secondary"
                compact
                disabled={busy}
                loading={submission?.status === 'submitting' && picked === option.label}
                onClick={() => send(option.label)}
                className={cn(
                  'h-auto min-h-8 max-w-full whitespace-normal rounded-xl py-1.5 text-left',
                  detailed && 'w-full justify-start',
                )}
              >
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="min-w-0 break-words">
                    {displayLabel}
                    {recommended ? <span className="ml-1.5 text-12 text-[var(--text-secondary)]">{t('bots.decisions.recommended')}</span> : null}
                  </span>
                  {option.description ? (
                    <span className="min-w-0 break-words text-12 font-normal text-[var(--text-secondary)]">{option.description}</span>
                  ) : null}
                </span>
              </Button>
            );
          })}
        </div>
      ) : null}
      {canAddCondition ? (
        <div className="flex min-w-0 items-center gap-2">
          <Input
            size="sm"
            className="min-w-0 flex-1"
            value={condition}
            disabled={busy}
            ariaLabel={t(options.length > 0 ? 'bots.decisions.condition' : 'bots.decisions.reply')}
            placeholder={t(options.length > 0 ? 'bots.decisions.condition' : 'bots.decisions.reply')}
            onChange={(value) => {
              setCondition(value);
              rememberDecisionCondition(decision, value);
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing || options.length > 0) return;
              event.preventDefault();
              send('');
            }}
          />
          {options.length === 0 ? (
            <Button
              size="md"
              compact
              disabled={busy || !condition.trim()}
              loading={submission?.status === 'submitting'}
              onClick={() => send('')}
            >
              {t('bots.decisions.send')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function PermissionAnswer({ decision, submission, busy, allowClick, onAnswered }: AnswerProps & {
  decision: PermissionDecision;
  submission?: DecisionSubmission;
}) {
  const { t } = useTranslation();
  const respond = (allow: boolean) => {
    if (busy || !allowClick() || !answerDecisionPermission(decision, allow)) return;
    onAnswered();
  };
  const sending = submission?.status === 'submitting' ? submission.answer.kind : null;
  return (
    <div className="flex flex-wrap gap-2">
      <Button variant="secondary" compact disabled={busy} loading={sending === 'deny'} onClick={() => respond(false)}>
        {t('bots.decisions.deny')}
      </Button>
      <Button compact disabled={busy} loading={sending === 'allow'} onClick={() => respond(true)}>
        {t('bots.decisions.allowOnce')}
      </Button>
    </div>
  );
}

function PermissionDetails({ decision }: { decision: PermissionDecision }) {
  const { t } = useTranslation();
  const devices = useDeviceLinkDeviceList();
  const { permission } = decision;
  const title = permissionTitle({ ...permission }, {
    resolveDeviceName: (deviceId) => devices?.find((device) => device.deviceId === deviceId)?.name,
    translate: (key, fallback, values) => key === 'interaction.presentation.permission.title'
      ? t('agentIsland.native.permissionPromptTitleWithTool', { toolName: values?.tool })
      : t(key.replace('interaction.presentation.permission.', 'newChat.permissionPrompt.'), { defaultValue: fallback, ...values }),
  });
  const notes = [
    permission.sourceDescription,
    permission.autoReviewUnavailable ? t('newChat.permissionPrompt.autoReviewUnavailable') : permission.description,
    permission.autoReviewUnavailable || !permission.autoReviewReason
      ? null : t('newChat.permissionPrompt.autoReviewReason', { reason: permission.autoReviewReason }),
  ].filter((note) => note !== null && note !== undefined && note !== '');
  return (
    <>
      <p className="break-words text-14 text-[var(--text-primary)]">{title}</p>
      {notes.map((note) => (
        <p key={note} className="whitespace-pre-wrap break-words text-12 text-[var(--text-secondary)]">{note}</p>
      ))}
      <pre className="whitespace-pre-wrap break-all rounded-lg bg-[var(--surface-chip)] px-3 py-2 font-mono text-12 text-[var(--text-primary)]">{decision.preview}</pre>
      <p className="text-12 text-[var(--text-secondary)]">
        {t('bots.decisions.runsOn', { device: decision.deviceName || t('bots.decisions.thisComputer') })}
      </p>
    </>
  );
}

const PROBLEM_TEXT_MAX_CHARACTERS = 200;

function problemText({ error, errorReason, cause }: CompanionProblem, t: ReturnType<typeof useTranslation>['t']): string {
  const message = error?.trim();
  if (message) {
    const key = errorReasonI18nKey(errorReason, message);
    if (key) return t(key);
    const text = providerErrorExplanation(message) ?? message;
    if (text.length <= PROBLEM_TEXT_MAX_CHARACTERS && !/^[[{<]|\n/.test(text)) return text;
  }
  return t(`bots.decisions.problem.${cause ?? 'interrupted'}`);
}

function settledText(
  item: DecisionPanelItem,
  submission: DecisionSubmission | undefined,
  offline: boolean,
  t: ReturnType<typeof useTranslation>['t'],
): string {
  if (offline) {
    return t(submission?.status === 'unconfirmed' ? 'bots.decisions.offlineUnconfirmed' : 'bots.decisions.offline');
  }
  if (item.decision.kind === 'problem') return t('bots.decisions.recovered');
  if (item.state === 'elsewhere') return t('bots.decisions.elsewhere');
  if (item.state === 'noLongerPending') return t('bots.decisions.noLongerPending');
  if (item.state === 'ended' || !submission) return t('bots.decisions.ended');
  if (submission.answer.kind === 'allow') return t('bots.decisions.allowed');
  if (submission.answer.kind === 'deny') return t('bots.decisions.denied');
  return t('bots.decisions.answered', { answer: submission.answer.text });
}

export function FailedDot() {
  return <span className="size-1.5 shrink-0 rounded-full bg-[var(--card-status-error)]" aria-hidden />;
}

export function CompanionDecisionCard({ item, submission, sourceOffline, useOriginalTopic, entering, inMainChat, allowClick, onAnswered, onOpenTopic }: {
  item: DecisionPanelItem;
  submission?: DecisionSubmission;
  sourceOffline: boolean;
  useOriginalTopic?: boolean;
  entering: boolean;
  inMainChat: boolean;
  allowClick: () => boolean;
  onAnswered: () => void;
  onOpenTopic: (decision: CompanionDecision) => void;
}) {
  const { t } = useTranslation();
  const { decision } = item;
  const node = useRef<HTMLElement | null>(null);
  const heldHeight = useRef(0);
  const holdHeight = useCallback(() => {
    heldHeight.current = node.current?.offsetHeight ?? 0;
    onAnswered();
  }, [onAnswered]);
  const pendingInTopic = item.state === 'pendingInTopic';
  const settled = (item.state !== 'waiting' && !pendingInTopic) || submission?.status === 'accepted';
  const unconfirmed = !settled && submission?.status === 'unconfirmed';
  const offline = item.state === 'offline' || (!settled && sourceOffline && decision.kind !== 'problem');
  const topicOnly = !offline && (pendingInTopic || (!settled && useOriginalTopic
    && (decision.kind === 'question' || decision.kind === 'permission')));
  const answer = { busy: submission?.status === 'submitting', allowClick, onAnswered: holdHeight };
  const problem = decision.kind === 'problem' ? decision : null;
  const place = [
    decision.title || t('bots.decisions.mainChat'),
    decision.deviceName ?? (problem?.onThisComputer ? t('bots.decisions.thisComputer') : null),
  ].filter(Boolean).join(' · ');

  let details: ReactNode;
  if (decision.kind === 'permission') details = <PermissionDetails decision={decision} />;
  else if (decision.kind === 'problem') {
    details = settled ? null : <p className="break-words text-14 text-[var(--text-primary)]">{problemText(decision, t)}</p>;
  }
  else {
    const text = decision.kind === 'question' ? decision.question.question : decision.text;
    const hint = decision.kind === 'visual' ? t('bots.decisions.visual')
      : decision.kind === 'open' ? t(`bots.decisions.open.${decision.reason}`) : null;
    details = (
      <>
        {text ? <p className={cn('whitespace-pre-wrap break-words text-14 text-[var(--text-primary)]', decision.kind === 'open' && 'line-clamp-4')}>{text}</p> : null}
        {hint ? <p className="text-12 text-[var(--text-secondary)]">{hint}</p> : null}
      </>
    );
  }

  return (
    <article
      ref={node}
      data-decision-card={item.id}
      data-decision-state={settled ? 'settled' : unconfirmed ? 'unconfirmed' : 'waiting'}
      style={submission ? { minHeight: heldHeight.current || undefined } : undefined}
      className={cn('flex min-w-0 flex-col gap-2 px-4 py-3', entering && 'animate-fade-in motion-reduce:animate-none')}
    >
      <div className="flex min-w-0 items-center gap-2 text-12 text-[var(--text-secondary)]">
        {problem && !settled ? <FailedDot /> : null}
        <span className="min-w-0 flex-1 truncate" title={place}>{place}</span>
        {problem ? null : <button
          type="button"
          onClick={() => onOpenTopic(decision)}
          className="inline-flex shrink-0 items-center gap-0.5 rounded text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          {t(decision.kind === 'visual' ? 'bots.decisions.openToChoose' : 'bots.decisions.openTopic')}
          <ArrowUpRight size={12} aria-hidden />
        </button>}
      </div>
      {details}
      {settled || offline || topicOnly ? (
        <p role="status" className="flex min-w-0 animate-fade-in items-start gap-1.5 text-13 text-[var(--text-secondary)] motion-reduce:animate-none">
          {item.state === 'answered' || submission?.status === 'accepted' ? <Check size={14} className="mt-0.5 shrink-0" aria-hidden /> : null}
          <span className="min-w-0 break-words">
            {topicOnly ? t('bots.decisions.open.complex') : settledText(item, submission, offline, t)}
          </span>
        </p>
      ) : unconfirmed ? (
        <p role="status" className="text-13 text-[var(--text-secondary)]">
          {t('bots.decisions.unconfirmed')}
        </p>
      ) : (
        <>
          {decision.kind === 'question' ? <QuestionAnswer decision={decision} submission={submission} {...answer} /> : null}
          {decision.kind === 'permission' ? <PermissionAnswer decision={decision} submission={submission} {...answer} /> : null}
          {problem && !inMainChat ? (
            <Button variant="secondary" compact className="self-start" onClick={() => { if (allowClick()) onOpenTopic(problem); }}>
              {t(problem.title ? 'bots.decisions.openTask' : 'bots.decisions.openMain')}
            </Button>
          ) : null}
          {submission?.status === 'retry' ? <p role="status" className="text-12 text-[var(--text-secondary)]">{t('bots.decisions.retry')}</p> : null}
        </>
      )}
    </article>
  );
}
