import { useState, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronUp, Circle, CircleAlert, CircleCheck, CircleDashed, CircleMinus, Minus } from 'lucide-react';
import { botGroupPlanStepState, botGroupQueueWindow, canSkipBotGroupPlanStep } from '@cindy/maker-shared/botGroupPresentation';
import { useTranslation } from 'react-i18next';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { FileTypeIcon } from '@/components/ui/file-type-icon';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { MENU_ITEM_CLASS } from '@/features/cc-agent/sidebar/menuStyles';
import { toast } from '@/lib/toast';
import { RunningSparkle } from '@/components/icons/RunningSparkle';
import { cn } from '@/lib/utils';
import { shouldShowOpenPathError } from '../../../shared/openPathResult';
import type {
  BotGroupMemberView,
  BotGroupPlanStepView,
  BotGroupPlanView,
} from '../../../shared/botGroupChat';
import { formatBotTimelineClock } from '@cindy/maker-shared/botTimeline';
import { BotAvatar } from './BotAvatar';
import { BotGroupElapsed } from './BotGroupElapsed';
import './BotGroupPlan.css';
import {
  botGroupPathBasename,
  botGroupPlanFilePath,
  isActiveBotGroupMember,
  type BotGroupPlanFollowUp,
} from './botGroupPresentation';

type AvatarIdentity = { name: string; avatar: string | null; avatarUrl?: string | null; avatarColor: string | null };

export type BotGroupPlanCardAction = 'start' | 'dismiss' | 'edit';

function stepIdentity(step: BotGroupPlanStepView, members: readonly BotGroupMemberView[]): AvatarIdentity {
  const member = members.find((candidate) => candidate.botId === step.botId);
  return {
    name: step.botName.trim() || member?.name || '',
    avatar: member?.avatar ?? null,
    avatarUrl: member?.avatarUrl ?? null,
    avatarColor: member?.avatarColor ?? null,
  };
}

export function BotGroupOrganizerTag() {
  const { t } = useTranslation();
  return (
    <Badge>
      {t('bots.groupChat.organizer')}
    </Badge>
  );
}

function StepLead({ plan, step, index }: { plan: BotGroupPlanView; step: BotGroupPlanStepView; index: number }) {
  const { t } = useTranslation();
  const state = botGroupPlanStepState(plan, step);
  if (plan.status === 'proposed' || plan.status === 'superseded' || plan.status === 'dismissed') {
    return <span className="text-12 tabular-nums text-[var(--text-tertiary)]">{index + 1}</span>;
  }
  if (state === 'skipped') return <CircleMinus size={16} aria-hidden className="text-[var(--text-tertiary)]" />;
  if (step.status === 'done') {
    return <CircleCheck size={16} aria-hidden className="text-[var(--text-secondary)]" />;
  }
  if (state === 'running') {
    return <RunningSparkle size={15} aria-hidden className="text-[var(--status-bar-accent)]" />;
  }
  if (step.status === 'failed') {
    return <CircleAlert size={16} aria-hidden className="text-[var(--error-fg)]" />;
  }
  return (
    <>
      <CircleDashed size={16} aria-hidden className="text-[var(--text-tertiary)]" />
      <span className="sr-only">{t(STEP_STATUS_KEYS[state] ?? 'bots.groupChat.plan.stepPending')}</span>
    </>
  );
}

const STEP_STATUS_KEYS: Partial<Record<ReturnType<typeof botGroupPlanStepState>, string>> = {
  queued: 'bots.groupChat.plan.stepQueued',
  skipped: 'bots.groupChat.plan.stepSkipped',
  stopped: 'bots.groupChat.plan.stopped',
  done: 'bots.groupChat.plan.stepDone',
  running: 'bots.groupChat.plan.stepRunning',
  failed: 'bots.groupChat.plan.stepFailed',
};
const TALK_STATUS_KEYS: Partial<Record<ReturnType<typeof botGroupPlanStepState>, string>> = {
  ...STEP_STATUS_KEYS,
  done: 'bots.groupChat.plan.stepSpoken',
  running: 'bots.groupChat.plan.stepExecuting',
};

export function botGroupStepTask(plan: BotGroupPlanView, step: BotGroupPlanStepView, t: (key: string) => string): string {
  return step.task || (plan.kind === 'talk' ? t('bots.groupChat.plan.talkTurn') : '');
}

interface StepTiming {
  runningSince: number | null;
  doneAt?: ReadonlyMap<number, number>;
  locale: string;
}

function StepRowContent({
  plan,
  step,
  index,
  identity,
  muted,
  timing,
}: {
  plan: BotGroupPlanView;
  step: BotGroupPlanStepView;
  index: number;
  identity: AvatarIdentity;
  muted: boolean;
  timing: StepTiming;
}) {
  const { t } = useTranslation();
  const started = plan.status !== 'proposed' && plan.status !== 'superseded' && plan.status !== 'dismissed';
  const state = botGroupPlanStepState(plan, step);
  const statusKey = started ? (plan.kind === 'talk' ? TALK_STATUS_KEYS : STEP_STATUS_KEYS)[state] : undefined;
  const doneAt = step.status === 'done' ? timing.doneAt?.get(index + 1) : undefined;
  return (
    <>
      <span className="flex w-4 shrink-0 justify-center">
        <StepLead plan={plan} step={step} index={index} />
      </span>
      <BotAvatar bot={identity} size="xs" className={cn('h-6 w-6 text-12', muted && 'opacity-60')} />
      <span className="min-w-0 flex-1 break-words text-13 leading-normal">
        <span className={cn('font-medium', muted ? 'text-[var(--text-tertiary)]' : 'text-[var(--text-primary)]')}>
          {identity.name}
        </span>{' '}
        <span className={muted ? 'text-[var(--text-tertiary)]' : 'text-[var(--text-secondary)]'}>{botGroupStepTask(plan, step, t)}</span>
      </span>
      {statusKey ? (
        <span
          className={cn(
            'shrink-0 text-12 tabular-nums',
            state === 'running' ? 'text-[var(--status-bar-accent)]' : 'text-[var(--text-tertiary)]',
          )}
        >
          {t(statusKey)}
          {state === 'running' && plan.status === 'running' && timing.runningSince !== null ? (
            <>
              {' · '}
              <BotGroupElapsed since={timing.runningSince} />
            </>
          ) : null}
          {doneAt !== undefined ? ` · ${formatBotTimelineClock(doneAt, timing.locale)}` : null}
        </span>
      ) : null}
    </>
  );
}

const STEP_ROW_CLASS = 'flex w-full min-w-0 items-center gap-2.5 px-3.5 py-2 text-left';

function EditableStepRow({
  plan,
  step,
  index,
  identity,
  members,
  disabled,
  allowRemove,
  onEdit,
  timing,
}: {
  plan: BotGroupPlanView;
  step: BotGroupPlanStepView;
  index: number;
  identity: AvatarIdentity;
  members: readonly BotGroupMemberView[];
  disabled: boolean;
  allowRemove: boolean;
  onEdit: (step: BotGroupPlanStepView, action: 'reassign' | 'remove' | 'skip', botId?: string) => void;
  timing: StepTiming;
}) {
  const { t } = useTranslation();
  const candidates = members.filter(member => isActiveBotGroupMember(member) && (!member.actorKind || member.actorKind === 'bot'));
  const lastStep = plan.steps.length <= 1;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <button
          type="button"
          data-testid="bot-group-plan-step"
          className={cn(
            STEP_ROW_CLASS,
            'outline-none transition-colors enabled:hover:bg-[var(--model-item-hover)] focus-visible:bg-[var(--model-item-hover)] data-[state=open]:bg-[var(--model-item-hover)] disabled:opacity-60',
          )}
        >
          <StepRowContent plan={plan} step={step} index={index} identity={identity} muted={false} timing={timing} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuLabel>
          {t('bots.groupChat.plan.stepMenuTitle')}
        </DropdownMenuLabel>
        {candidates.map((member) => {
          const current = member.botId === step.botId;
          return (
            <DropdownMenuItem
              key={member.botId}
              className={cn(MENU_ITEM_CLASS, current && 'font-medium')}
              onSelect={() => {
                if (!current) onEdit(step, 'reassign', member.botId);
              }}
            >
              <BotAvatar bot={member} size="xs" className="h-6 w-6 text-12" />
              <span className="min-w-0 flex-1 truncate">{member.name}</span>
              {current ? <Check size={14} aria-hidden className="shrink-0 text-[var(--text-secondary)]" /> : null}
            </DropdownMenuItem>
          );
        })}
        {allowRemove ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={lastStep}
              variant="danger"
              className={MENU_ITEM_CLASS}
              onSelect={() => onEdit(step, 'remove')}
            >
              <span className="min-w-0 flex-1 truncate">{t('bots.groupChat.plan.removeStep')}</span>
              {lastStep ? (
                <span className="shrink-0 text-12 leading-[1.33] text-[var(--cmd-palette-item-meta)]">
                  {t('bots.groupChat.plan.keepOneStep')}
                </span>
              ) : null}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const FINAL_NOTE_KEYS: Partial<Record<BotGroupPlanView['status'], string>> = {
  superseded: 'bots.groupChat.plan.superseded',
  dismissed: 'bots.groupChat.plan.dismissed',
  stopped: 'bots.groupChat.plan.stopped',
};

export { botGroupQueueWindow } from '@cindy/maker-shared/botGroupPresentation';

export function BotGroupPlanCard({
  plan,
  members,
  actionable,
  reassignable = false,
  readOnly = false,
  inset = true,
  pending,
  runningSince = null,
  doneAt,
  locale = 'en',
  onStart,
  onDismiss,
  onEditStep,
  onAutoContinueChange,
}: {
  plan: BotGroupPlanView | undefined;
  members: readonly BotGroupMemberView[];
  actionable: boolean;
  reassignable?: boolean;
  readOnly?: boolean;
  inset?: boolean;
  pending: BotGroupPlanCardAction | null;
  runningSince?: number | null;
  doneAt?: ReadonlyMap<number, number>;
  locale?: string;
  onStart: () => void;
  onDismiss: () => void;
  onEditStep: (step: BotGroupPlanStepView, action: 'reassign' | 'remove' | 'skip', botId?: string) => void;
  onAutoContinueChange?: (on: boolean) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  if (!plan) {
    return <p className="text-12 text-[var(--text-tertiary)]">{t('bots.groupChat.plan.missing')}</p>;
  }
  const muted = plan.status === 'superseded' || plan.status === 'dismissed';
  const autoContinue = plan.autoContinue;
  const finalNote = FINAL_NOTE_KEYS[plan.status];
  const busy = pending !== null;
  const timing: StepTiming = { runningSince, doneAt, locale };
  const canReassign = reassignable && plan.steps.some((step) => step.status === 'pending' || step.status === 'failed');
  const underWay = plan.status === 'running' || plan.status === 'waiting';
  if (plan.kind === 'talk') {
    const turns = botGroupQueueWindow(plan);
    const folded = !expanded && turns.end - turns.start < plan.steps.length;
    const shown = folded ? plan.steps.slice(turns.start, turns.end) : plan.steps;
    const current = plan.steps.find(step => step.position === plan.currentStep);
    const progress = finalNote ? t(finalNote)
      : plan.status === 'done' ? t('bots.groupChat.plan.queueEnded')
      : plan.status === 'waiting' ? t(current?.status === 'failed' ? 'bots.groupChat.plan.stepFailed' : 'bots.groupChat.plan.queueWaiting')
      : current ? `${t(TALK_STATUS_KEYS[botGroupPlanStepState(plan, current)] ?? 'bots.groupChat.plan.talkPending')} · ${current.position + 1} / ${plan.steps.length}` : '';
    return <div data-testid="bot-group-plan" data-plan-status={plan.status} data-plan-kind="talk"
      className="bot-group-talk-card w-full max-w-[720px] min-w-0 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3.5 py-2.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Circle size={16} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
        <span className="flex-1 text-15 font-medium leading-6 text-[var(--text-primary)]">{t('bots.groupChat.plan.talkTitle')}</span>
        <span className="text-12 leading-6 tabular-nums text-[var(--text-tertiary)]">{progress}</span>
      </div>
      <ol className="mt-2 flex flex-col">
        {shown.map(step => {
          const identity = stepIdentity(step, members);
          const state = botGroupPlanStepState(plan, step);
          return <li key={step.position} data-testid="bot-group-plan-step"
            className="bot-group-talk-step grid min-h-10 min-w-0 grid-cols-[20px_minmax(0,1fr)] items-start gap-x-2.5 gap-y-0.5 py-1.5">
            <BotAvatar bot={identity} size="xs" className="h-5 w-5 shrink-0 text-11" />
            <span className="min-w-0 flex-1 break-words text-13 font-medium leading-5 text-[var(--text-primary)] [overflow-wrap:anywhere]">{identity.name}</span>
            <span className="bot-group-talk-tail col-start-2 flex min-w-0 items-center justify-between gap-2.5">
              <span className="inline-flex items-center gap-1 text-12 leading-5 text-[var(--text-tertiary)]">
                {state === 'done' ? <Check size={14} aria-hidden className="text-[var(--card-status-done)]" />
                  : state === 'running' ? <RunningSparkle size={14} aria-hidden className="text-[var(--status-bar-accent)]" />
                  : state === 'skipped' || state === 'stopped' ? <Minus size={14} aria-hidden />
                  : state === 'failed' ? <CircleAlert size={14} aria-hidden className="text-[var(--error-fg)]" /> : null}
                {t(TALK_STATUS_KEYS[state] ?? 'bots.groupChat.plan.talkPending')}
              </span>
              {!readOnly && canSkipBotGroupPlanStep(plan, step) ? <Button variant="secondary" size="sm" compact
                aria-label={t('bots.groupChat.plan.skipTurnLabel', { name: identity.name })}
                disabled={busy} loading={busy} onClick={() => onEditStep(step, 'skip')}>
                {t('bots.groupChat.plan.skipTurn')}
              </Button> : null}
            </span>
          </li>;
        })}
      </ol>
      {turns.end - turns.start < plan.steps.length ? <Button variant="secondary" tone="quiet" size="sm" compact
        className="mt-1" data-testid="bot-group-plan-fold" aria-expanded={expanded} onClick={() => setExpanded(open => !open)}>
        {expanded ? t('bots.groupChat.plan.foldTurns') : t('bots.groupChat.plan.allTurns', { count: plan.steps.length })}
        {expanded ? <ChevronUp size={12} aria-hidden /> : <ChevronDown size={12} aria-hidden />}
      </Button> : null}
    </div>;
  }
  return (
    <div data-testid="bot-group-plan" data-plan-status={plan.status} data-plan-kind={plan.kind} className="flex min-w-0 flex-col">
      <p className="min-w-0 text-15 font-normal leading-[1.6] text-[var(--msg-assistant-text)]">
          {t('bots.groupChat.plan.intro', { count: plan.steps.length })}
      </p>
      <div
        data-testid="bot-group-plan-steps"
        className={cn(
          'mt-2 w-fit min-w-0 max-w-full overflow-hidden',
          inset
            ? 'rounded-lg bg-[var(--surface)]'
            : 'rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]',
        )}
      >
        <ol className="flex flex-col py-1.5">
          {plan.steps.map((step, index) => {
            const identity = stepIdentity(step, members);
            const editable =
              actionable || (reassignable && (step.status === 'pending' || step.status === 'failed'));
            return (
              <li key={step.position} className="min-w-0">
                {editable ? (
                  <EditableStepRow
                    plan={plan}
                    step={step}
                    index={index}
                    identity={identity}
                    members={members}
                    disabled={busy}
                    allowRemove={actionable}
                    onEdit={onEditStep}
                    timing={timing}
                  />
                ) : (
                  <div data-testid="bot-group-plan-step" className={STEP_ROW_CLASS}>
                    <StepRowContent plan={plan} step={step} index={index} identity={identity} muted={muted} timing={timing} />
                  </div>
                )}
              </li>
            );
          })}
        </ol>
        {actionable ? (
          <div className="flex flex-wrap items-center gap-2 px-3.5 pb-1 pt-1">
            <Button
              type="button"
              variant="cta"
              size="sm"
              compact
              loading={pending === 'start'}
              disabled={busy}
              onClick={onStart}
            >
              {t('bots.groupChat.plan.start')}
            </Button>
            <Button
              type="button"
              variant="secondary"
              tone="quiet"
              size="sm"
              compact
              loading={pending === 'dismiss'}
              disabled={busy}
              onClick={onDismiss}
            >
              {t('bots.groupChat.plan.dismiss')}
            </Button>
          </div>
        ) : null}
        {actionable || underWay ? (
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 border-t border-[var(--border-default)] px-3.5 py-1.5 text-11 leading-4 text-[var(--text-tertiary)]">
            {onAutoContinueChange ? (
              <label className="flex min-w-0 cursor-pointer items-center gap-2 text-12 leading-4 text-[var(--text-secondary)]">
                <Switch
                  data-testid="bot-group-plan-auto"
                  checked={autoContinue === true}
                  disabled={busy}
                  onCheckedChange={onAutoContinueChange}
                />
                <span className="min-w-0">{t('bots.groupChat.plan.autoContinue')}</span>
              </label>
            ) : (
              <span className="min-w-0">{t(autoContinue ? 'bots.groupChat.plan.autoNote' : 'bots.groupChat.plan.pauseNote')}</span>
            )}
            {actionable || canReassign ? (
              <span className="ml-auto min-w-0 truncate">{t('bots.groupChat.plan.editHint')}</span>
            ) : null}
          </div>
        ) : null}
      </div>
      {finalNote ? <p className="mt-1.5 text-12 text-[var(--text-tertiary)]">{t(finalNote)}</p> : null}
    </div>
  );
}

export function BotGroupHandoffFiles({ files, workDir }: { files: readonly string[]; workDir: string | null }) {
  if (files.length === 0) return null;
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {files.map((file) => (
        <BotGroupHandoffFileChip key={file} file={file} workDir={workDir} />
      ))}
    </div>
  );
}

function BotGroupHandoffFileChip({ file, workDir }: { file: string; workDir: string | null }) {
  const { t } = useTranslation();
  const name = botGroupPathBasename(file);
  const open = async () => {
    const absPath = botGroupPlanFilePath(workDir, file);
    if (!absPath) {
      toast.error(t('bots.groupChat.files.openFailed'));
      return;
    }
    try {
      const result = await window.electronAPI.openPath(absPath);
      if (shouldShowOpenPathError(result)) toast.error(t('bots.groupChat.files.openFailed'));
    } catch {
      toast.error(t('bots.groupChat.files.openFailed'));
    }
  };
  const chip = (
    <button
      type="button"
      onClick={() => void open()}
      className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] pl-2.5 pr-3 text-12 text-[var(--text-primary)] outline-none transition-colors hover:bg-[var(--button-secondary-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
    >
      <FileTypeIcon name={name} size={13} className="shrink-0 text-[var(--text-secondary)]" />
      <span className="min-w-0 truncate">{name}</span>
    </button>
  );
  return name === file ? chip : <Tip text={file}>{chip}</Tip>;
}

function DividerRow({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <div data-testid={testId} className="flex select-none items-center gap-3 text-12 leading-[1.667] text-[var(--text-tertiary)]">
      <span aria-hidden className="h-px min-w-6 flex-1 bg-[var(--border-default)]" />
      {children}
      <span aria-hidden className="h-px min-w-6 flex-1 bg-[var(--border-default)]" />
    </div>
  );
}

export function BotGroupPlanEndDivider({ stepCount }: { stepCount: number | null }) {
  const { t } = useTranslation();
  return (
    <DividerRow testId="bot-group-plan-end">
      <span>
        {stepCount
          ? t('bots.groupChat.timeline.planDone', { count: stepCount })
          : t('bots.groupChat.timeline.planDoneGeneric')}
      </span>
    </DividerRow>
  );
}

export type BotGroupFollowUpAction = 'continue' | 'retry' | 'dismiss';

export function BotGroupPlanFollowUpRow({
  talk = false,
  plan,
  followUp,
  members,
  pending,
  onContinue,
  onRetry,
  onEnd,
}: {
  talk?: boolean;
  plan?: BotGroupPlanView;
  followUp: BotGroupPlanFollowUp;
  members: readonly BotGroupMemberView[];
  pending: BotGroupFollowUpAction | null;
  onContinue: () => void;
  onRetry: () => void;
  onEnd: () => void;
}) {
  const { t } = useTranslation();
  const step = followUp.kind === 'continue' ? followUp.next : followUp.failed;
  const identity = stepIdentity(step, members);
  const busy = pending !== null;
  return (
    <DividerRow testId="bot-group-plan-follow-up">
      {followUp.kind === 'continue' ? (
        <span className="flex min-w-0 items-center gap-1.5 text-[var(--text-secondary)]">
          <span className="shrink-0">{t('bots.groupChat.timeline.nextStep')}</span>
          <BotAvatar bot={identity} size="xs" />
          <span className="shrink-0 font-medium text-[var(--text-primary)]">{identity.name}</span>
          <span className="min-w-0 truncate">{plan ? botGroupStepTask(plan, step, t) : step.task}</span>
        </span>
      ) : (
        <span className="min-w-0 truncate text-[var(--text-secondary)]">
          {t('bots.groupChat.timeline.stepFailed', { name: identity.name })}
        </span>
      )}
      <span className="flex shrink-0 items-center gap-1">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          compact
          loading={pending === (followUp.kind === 'continue' ? 'continue' : 'retry')}
          disabled={busy}
          onClick={followUp.kind === 'continue' ? onContinue : onRetry}
        >
          {t(followUp.kind === 'continue' ? 'bots.groupChat.timeline.continuePlan' : 'bots.groupChat.timeline.retryStep')}
        </Button>
        {(plan?.kind ? plan.canStop === true : plan?.canStop !== false) && (
        <Button
          type="button"
          variant="secondary"
          tone="quiet"
          size="sm"
          compact
          loading={pending === 'dismiss'}
          disabled={busy}
          onClick={onEnd}
        >
          {t(talk ? 'bots.groupChat.timeline.endTalk' : 'bots.groupChat.timeline.endPlan')}
        </Button>)}
      </span>
    </DividerRow>
  );
}
