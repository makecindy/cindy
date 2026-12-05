import { WorkGroupBlock } from '@/components/chat/WorkGroupBlock';
import { RunningSparkle } from '@/components/icons/RunningSparkle';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { useNavigate } from 'react-router-dom';
import { standardSessionRoute } from '@/lib/orcaSessionIdentity';
/** Group progress stays with the timeline. Each execution opens its original standard
 * task, locally or on its authenticated home computer; confirmations stay inline. */
import { useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { canMentionBotGroupMember } from '@cindy/maker-shared/botGroupPresentation';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useAgentIslandActivity } from '@/state/agentIslandActivity';
import { useRemoteSessionActivity } from '@/features/device-link/remoteSessionActivityStore';
import { readWorkingPhase } from '../../../shared/workingStatus';
import type { BotGroupWorkTarget } from './useBotGroupWorkTargets';
import { isBotGroupNoReplyText, type BotGroupMemberView, type BotGroupSpeakerActivity, type BotGroupSummary } from '../../../shared/botGroupChat';
import { BotAvatar } from './BotAvatar';
import { BotGenerationLabel } from './BotGenerationLabel';
import { formatBotGroupElapsed, useBotGroupNow } from './BotGroupElapsed';
import { BotGroupProcessNotes, BotGroupRemoteProcessNotes } from './BotGroupLivePreview';
import { BotGroupPendingInteraction } from './BotGroupPendingInteraction';
import type { BotGroupRunningStep } from './BotGroupTimelineModel';

export interface BotGroupLiveSpeaker {
  sourceMessageId?: string;
  threadRootId?: string | null;
  member: BotGroupMemberView;
  displayName: string;
  sessionId: string | null;
  activity: BotGroupSpeakerActivity;
  target?: BotGroupWorkTarget;
  timelineAt?: number;
  startedAt?: number;
  stopping?: boolean;
  executionId?: string;
  isSelfRequested?: boolean;
  executionStatus?: 'queued' | 'running' | 'needs_input' | 'stopping';
  /** The group's Cindy for the member who asked: where it runs (computer name, empty for this one) and with which model. */
  executor?: { deviceName: string; here?: boolean; model?: string };
}

function useSpeakerActivity(speaker: BotGroupLiveSpeaker | undefined) {
  const local = useAgentIslandActivity(speaker?.target ? '' : speaker?.sessionId ?? '');
  const remote = useRemoteSessionActivity(speaker?.sessionId ?? '', speaker?.target?.deviceId);
  if (speaker?.executionStatus === 'queued') return null;
  return speaker?.target ? remote ? {
    ...remote, workingPhase: readWorkingPhase(remote.workingPhase) ?? undefined,
    startedAtMs: speaker.startedAt ?? null, currentActionSummary: remote.compactDetail, gracefulStopState: 'none',
  } : null : local;
}

/** A speaker active this long earns the progress strip in plain discussion. */
export const BOT_GROUP_PROGRESS_STRIP_DELAY_MS = 3_000;

function pendingBot(speaker: BotGroupLiveSpeaker) {
  const { member } = speaker;
  return { id: member.botId, name: speaker.displayName, avatar: member.avatar, avatarColor: member.avatarColor };
}

/** Planning status in the timeline. */
export function BotGroupSpeakingLine({
  speaker,
  showStatus = true,
  assistantEnabled,
  readOnly,
  onMentionMember,
  onMemberContextMenu,
}: {
  speaker: BotGroupLiveSpeaker;
  showStatus?: boolean;
  assistantEnabled?: boolean;
  readOnly?: boolean;
  onMentionMember?: (memberId: string) => void;
  onMemberContextMenu?: (member: BotGroupMemberView, x: number, y: number, origin: HTMLElement) => void;
}) {
  const { t } = useTranslation();
  const { member, sessionId, activity: speakerActivity } = speaker;
  const navigate = useNavigate();
  const live = useSpeakerActivity(speaker);
  const queued = speaker.executionStatus === 'queued';
  const waiting = live?.phase === 'needs-interaction' || speaker.executionStatus === 'needs_input';
  const [mountedAt] = useState(() => Date.now());
  const now = useBotGroupNow(true);
  const since = live?.startedAtMs ?? speaker.startedAt ?? mountedAt;
  if (speakerActivity !== 'planning' && (waiting || now - since >= BOT_GROUP_PROGRESS_STRIP_DELAY_MS)) {
    return <BotGroupSpeakerInteraction speaker={speaker} />;
  }
  const canMention = Boolean(onMentionMember) && canMentionBotGroupMember(member, { assistantEnabled, readOnly });
  const canMenu = Boolean(onMemberContextMenu && member.isSelf !== true);
  const mention = canMention ? () => onMentionMember!(member.botId) : undefined;
  const keepComposerFocus = mention ? (event: ReactMouseEvent<HTMLElement>) => {
    if (event.button === 0) event.preventDefault();
  } : undefined;
  const handleContextMenu = canMenu ? (event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    onMemberContextMenu!(member, event.clientX, event.clientY, event.currentTarget);
  } : undefined;
  const handleKeyDown = canMenu ? (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    onMemberContextMenu!(member, rect.left + 10, rect.bottom, event.currentTarget);
  } : undefined;
  const mentionLabel = t('bots.groupChat.mention.memberAction', { name: speaker.displayName });
  return (
    <article data-testid="bot-group-speaking" data-activity={speakerActivity} className="mt-3.5 flex min-w-0 items-start gap-2.5">
      <div className="flex h-7 w-7 shrink-0 items-center justify-end">
        {mention ? (
          <button
            type="button"
            aria-label={mentionLabel}
            aria-haspopup={canMenu ? 'menu' : undefined}
            onMouseDown={keepComposerFocus}
            onClick={mention}
            onContextMenu={handleContextMenu}
            onKeyDown={handleKeyDown}
            className="inline-flex shrink-0 cursor-pointer rounded-full outline-none transition-opacity duration-[var(--motion-fast)] hover:opacity-85 focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          >
            <BotAvatar bot={member} size="sm" />
          </button>
        ) : handleContextMenu ? (
          <span onContextMenu={handleContextMenu} className="inline-flex shrink-0">
            <BotAvatar bot={member} size="sm" />
          </span>
        ) : (
          <BotAvatar bot={member} size="sm" />
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {showStatus ? (
          <p role="status" aria-live="polite" className="flex min-w-0 items-center gap-1.5 text-13 leading-5">
            {mention ? (
              <button
                type="button"
                aria-label={mentionLabel}
                aria-haspopup={canMenu ? 'menu' : undefined}
                onMouseDown={keepComposerFocus}
                onClick={mention}
                onContextMenu={handleContextMenu}
                onKeyDown={handleKeyDown}
                className="shrink-0 cursor-pointer rounded-lg font-medium text-[var(--text-primary)] outline-none hover:underline focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                {speaker.displayName}
              </button>
            ) : (
              <span onContextMenu={handleContextMenu} className="shrink-0 font-medium text-[var(--text-primary)]">{speaker.displayName}</span>
            )}
            {queued ? <span className="text-[var(--text-secondary)]">{t('bots.groupChat.progress.queued')}</span> : !waiting ? (
              <span className="flex min-w-0 items-center gap-1 text-[var(--text-secondary)]">
                {/* 呼吸只挂在 HTML 包装层上(DESIGN §7:常驻动画 compositor-only)。 */}
                <span aria-hidden className="session-status-breathing inline-flex shrink-0">
                  <RunningSparkle size={12} />
                </span>
                <span className="min-w-0 truncate">
                  {speakerActivity === 'planning' ? (
                    // The organizer's decision runs outside any Session, so there is no live phase to show.
                    t('bots.groupChat.speaking.planning')
                  ) : (
                    <BotGenerationLabel
                      sessionId={sessionId ?? undefined}
                      remote={speaker.target ? { deviceId: speaker.target.deviceId, botId: speaker.target.botId } : undefined}
                      phase={live?.workingPhase ?? 'processing'}
                      startedAt={live?.startedAtMs ?? null}
                    />
                  )}
                </span>
              </span>
            ) : null}
          </p>
        ) : null}
        {sessionId && speaker.isSelfRequested !== false ? <Button type="button" variant="secondary" tone="quiet" size="sm" compact className="self-start" onClick={() => navigate(standardSessionRoute(sessionId, speaker.target?.deviceId))}>
          {t('bots.groupChat.progress.viewProcess')}
        </Button> : null}
        {sessionId && !speaker.target && speaker.isSelfRequested !== false ? <BotGroupPendingInteraction sessionId={sessionId} bot={pendingBot(speaker)} /> : null}
      </div>
    </article>
  );
}

/** A speaker's pending confirmation beside its timeline execution. */
export function BotGroupSpeakerInteraction({ speaker }: { speaker: BotGroupLiveSpeaker }) {
  if (!speaker.sessionId || speaker.target || speaker.isSelfRequested === false) return null;
  return (
    <div className="mt-3 pl-[38px]">
      <BotGroupPendingInteraction sessionId={speaker.sessionId} bot={pendingBot(speaker)} />
    </div>
  );
}

/**
 * Several of my teammates at once: only the newest run I can read opens by itself; the others
 * stay one line until clicked (bot-group-chat.md「群里显示什么」第 3 条). Each run sits at its
 * own place in the timeline, so callers pass every live speaker and compare against the result.
 */
export function botGroupAutoOpenSpeaker<T extends Pick<BotGroupLiveSpeaker, 'activity' | 'sessionId' | 'executionStatus' | 'startedAt'>>(
  speakers: readonly T[],
): T | undefined {
  // A run with a readable process (my teammate's Session), whoever asked for it.
  return speakers.filter(speaker => speaker.activity !== 'planning' && speaker.sessionId && speaker.executionStatus !== 'queued')
    .reduce<T | undefined>((newest, speaker) => !newest || (speaker.startedAt ?? 0) >= (newest.startedAt ?? 0) ? speaker : newest, undefined);
}

/**
 * Execution progress at its original position in the message timeline.
 */
export function BotGroupProgressStrip(props: BotGroupProgressStripProps) {
  const active = props.speakers.filter(speaker => speaker.activity !== 'planning');
  // The control belongs to the whole group, even though it is rendered once on
  // the last row. A different execution may still be stoppable while that row
  // is waiting for its cancel receipt, so the last speaker's state cannot be
  // used as the button's disabled/loading state.
  const hasStoppableExecution = active.some(speaker => !speaker.stopping && speaker.executionStatus !== 'stopping');
  const stopPending = props.stopPending ?? (props.stopping || !hasStoppableExecution);
  if (active.length <= 1) return <BotGroupSingleProgressStrip {...props} />;
  const openOnItsOwn = botGroupAutoOpenSpeaker(active);
  return <>{active.map((speaker, index) => <BotGroupSingleProgressStrip
    key={speaker.executionId ?? `${speaker.member.botId}:${speaker.activity}`}
    {...props} step={props.step?.step.botId === speaker.member.botId && speaker.activity === 'step' ? props.step : null} speakers={[speaker]} showStop={!!props.onStop && index === active.length - 1} stopPending={stopPending}
    autoExpand={props.autoExpand !== false && speaker === openOnItsOwn}
  />)}</>;
}

interface BotGroupProgressStripProps {
  showStop?: boolean;
  stopPending?: boolean;
  /** Whether this run may open by itself; see `botGroupAutoOpenSpeaker`. */
  autoExpand?: boolean;
  step: (BotGroupRunningStep & { member: BotGroupMemberView | undefined; displayName: string }) | null;
  speakers: readonly BotGroupLiveSpeaker[];
  onStop?: (scope?: 'all') => void;
  onViewSession?: (sessionId: string, deviceId?: string) => void;
  canStop?: boolean;
  stopping: boolean;
  assistantEnabled?: boolean;
  readOnly?: boolean;
  onMentionMember?: (memberId: string) => void;
  onMemberContextMenu?: (member: BotGroupMemberView, x: number, y: number, origin: HTMLElement) => void;
}

function BotGroupSingleProgressStrip({
  step,
  speakers,
  onStop,
  onViewSession,
  canStop = true,
  stopping,
  showStop = !!onStop,
  stopPending,
  autoExpand = true,
  assistantEnabled,
  readOnly,
  onMentionMember,
  onMemberContextMenu,
}: BotGroupProgressStripProps & { showStop?: boolean; stopPending?: boolean }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const stepSpeaker = step
    ? speakers.find((speaker) => speaker.activity === 'step' && speaker.member.botId === step.step.botId)
      ?? speakers.find((speaker) => speaker.member.botId === step.step.botId)
    : undefined;
  // Deciding about a split is 「正在安排」 in the header and timeline, not speaking: it never
  // pins the strip, so an organizer still deciding after a few seconds is not shown as talking.
  const lead = step ? stepSpeaker : speakers.find((speaker) => speaker.activity !== 'planning');
  const sessionId = lead?.sessionId ?? null;
  const live = useSpeakerActivity(lead);
  const queued = lead?.executionStatus === 'queued';
  // Server startedAt may be request creation time, not elapsed work's origin.
  const startedAt = queued ? null : lead?.executionId
    ? !lead.target && (live?.phase === 'running' || live?.phase === 'needs-interaction') ? live.startedAtMs : null
    : live?.startedAtMs ?? lead?.startedAt;
  const since = typeof startedAt === 'number' && Number.isFinite(startedAt) && startedAt > 0 ? startedAt : undefined;
  // A request timestamp can bound process notes without becoming work elapsed.
  const processSince = queued ? undefined : [live?.startedAtMs, lead?.startedAt].find(
    (value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0,
  );
  const isStopping = stopping || lead?.stopping === true || (!!live?.gracefulStopState && live.gracefulStopState !== 'none');
  const buttonPending = stopPending ?? isStopping;
  const now = useBotGroupNow(true);
  const waiting = live?.phase === 'needs-interaction' || lead?.executionStatus === 'needs_input';
  if (!step && !lead) return null;
  const member = step ? step.member : lead?.member;
  const name = lead?.displayName ?? step?.displayName ?? '';
  // A queue turn is someone speaking, not a numbered step of work.
  const workStep = step && step.plan.kind !== 'talk' ? step : null;
  // The Session's compact detail may still be the previous turn's silence marker (NO_REPLY);
  // that is not an action anyone should read.
  const rawAction = live?.currentActionSummary?.trim() || live?.compactDetail?.trim() || '';
  const action = queued || isBotGroupNoReplyText(rawAction) ? '' : rawAction;
  const canView = !!sessionId && lead?.isSelfRequested !== false;
  const title = <span className="inline-flex min-w-0 flex-wrap items-baseline gap-x-2">
    <span className="font-medium text-[var(--text-primary)]">{name}</span>
    <span>{isStopping ? t('bots.groupChat.progress.stopping')
      : lead?.executionStatus === 'queued' ? t('bots.groupChat.progress.queued')
      : waiting ? t('bots.groupChat.waitingConfirm', { name: '' })
      : since !== undefined ? t('chat.teammateProcess.elapsed', { duration: formatBotGroupElapsed(Math.max(0, now - since), t) })
      : t('chat.teammateProcess.processing')}</span>
    {lead?.executor ? <span data-testid="bot-group-executor" className="min-w-0 text-[var(--text-secondary)]">
      {[lead.executor.here ? t('bots.groupChat.progress.onThisComputer') : lead.executor.deviceName
        ? t('bots.groupChat.progress.onDevice', { device: lead.executor.deviceName }) : t('bots.groupChat.progress.onOtherComputer'),
      lead.executor.model].filter(Boolean).join(' · ')}
    </span> : null}
  </span>;
  const canMention = Boolean(onMentionMember) && canMentionBotGroupMember(member, { assistantEnabled, readOnly });
  const canMenu = Boolean(onMemberContextMenu && member && member.isSelf !== true);
  const mention = canMention && member ? () => onMentionMember!(member.botId) : undefined;
  const keepComposerFocus = mention ? (event: ReactMouseEvent<HTMLElement>) => {
    if (event.button === 0) event.preventDefault();
  } : undefined;
  const handleContextMenu = canMenu && member ? (event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    onMemberContextMenu!(member, event.clientX, event.clientY, event.currentTarget);
  } : undefined;
  const handleKeyDown = canMenu && member ? (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    onMemberContextMenu!(member, rect.left + 10, rect.bottom, event.currentTarget);
  } : undefined;
  return <div data-testid="bot-group-work" className="mt-3 flex min-w-0 items-start gap-2.5">
    {member ? (
      <div className="flex h-8 w-7 shrink-0 items-center">
        {mention ? (
          <button
            type="button"
            aria-label={t('bots.groupChat.mention.memberAction', { name })}
            aria-haspopup={canMenu ? 'menu' : undefined}
            onMouseDown={keepComposerFocus}
            onClick={mention}
            onContextMenu={handleContextMenu}
            onKeyDown={handleKeyDown}
            className="inline-flex shrink-0 cursor-pointer rounded-full outline-none transition-opacity duration-[var(--motion-fast)] hover:opacity-85 focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          >
            <BotAvatar bot={member} size="sm" />
          </button>
        ) : handleContextMenu ? (
          <span onContextMenu={handleContextMenu} className="inline-flex shrink-0">
            <BotAvatar bot={member} size="sm" />
          </span>
        ) : (
          <BotAvatar bot={member} size="sm" />
        )}
      </div>
    ) : null}
    <div data-testid="bot-group-progress" className="min-w-0 flex-1">
      {/* Another member's teammate has nothing to open here: one status line (bot-group-chat.md「群里显示什么」第 3 条). */}
      <WorkGroupBlock pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} journal isStreaming blockId={`group-process:${lead?.executionId ?? sessionId ?? name}`}
        autoExpand={autoExpand} expandable={!!workStep || (!!sessionId && processSince !== undefined) || !!action}
        journalTitle={title} childItems={[{ kind: 'rendered', key: 'notes', renderNode: () => <>
          {workStep ? <p className="text-13 text-[var(--text-secondary)]">{t('bots.groupChat.progress.step', { step: workStep.index, total: workStep.total })} · {workStep.step.task}</p> : null}
          {sessionId && processSince !== undefined ? lead?.target ? <BotGroupRemoteProcessNotes sessionId={sessionId} executionId={lead?.executionId} deviceId={lead.target.deviceId} since={processSince} />
            : <BotGroupProcessNotes sessionId={sessionId} executionId={lead?.executionId} since={processSince} /> : action ? <p className="break-words text-13 text-[var(--text-secondary)]">{action}</p> : null}
        </> }]} />
          <span className="flex shrink-0 items-center gap-1">
            {canView ? (
              <Button type="button" variant="secondary" tone="quiet" size="sm" compact onClick={() => {
                if (!sessionId) return;
                const deviceId = lead?.target?.deviceId ?? undefined;
                if (onViewSession) onViewSession(sessionId, deviceId);
                else navigate(standardSessionRoute(sessionId, deviceId));
              }}>
                {t('bots.groupChat.progress.viewProcess')}
              </Button>
            ) : null}
            {!showStop || !canStop ? null : (
              <Button
                type="button"
                variant="secondary"
                tone="danger"
                size="sm"
                compact
                loading={buttonPending}
                onClick={() => onStop?.()}
                title={t('bots.groupChat.progress.stop')}
              >
                {t('bots.groupChat.progress.stop')}
              </Button>
            )}
          </span>
    </div>
  </div>;

}

/** Header status: who is doing which step, or who is speaking or planning. */
export function botGroupHeaderStatus(
  group: Pick<BotGroupSummary, 'speakingBotIds' | 'planningBotId' | 'openPlan' | 'members' | 'round'>,
  displayName: (member: BotGroupMemberView) => string,
  t: (key: string, options?: Record<string, unknown>) => string,
): string | null {
  const nameOf = (botId: string | null) => {
    const member = group.members.find((candidate) => candidate.botId === botId);
    return member ? displayName(member) : '';
  };
  const executions = group.round?.speakers.filter(speaker => speaker.activity !== 'planning');
  const queued = executions?.find(speaker => speaker.executionStatus === 'queued');
  const queuedStep = executions?.some(speaker => speaker.activity === 'step' && speaker.executionStatus === 'queued')
    && !executions?.some(speaker => speaker.activity === 'step' && speaker.executionStatus !== 'queued');
  if (queued && executions?.every(speaker => speaker.executionStatus === 'queued') && !group.planningBotId) {
    return t('bots.groupChat.header.queued', { name: nameOf(queued.botId) });
  }
  const plan = group.openPlan;
  if (!queuedStep && plan?.status === 'running' && plan.currentStep !== null && plan.currentStepStatus === 'running') {
    // A queue's turn is someone speaking, not a step of work.
    if (plan.kind === 'talk') return t('bots.groupChat.header.speaking', { name: plan.currentBotName?.trim() || '' });
    return t('bots.groupChat.header.stepRunning', { name: plan.currentBotName?.trim() || '', step: plan.currentStep + 1 });
  }
  if (group.planningBotId) return t('bots.groupChat.header.planning', { name: nameOf(group.planningBotId) });
  const speaker = executions?.find(speaker => speaker.executionStatus !== 'queued')?.botId ?? group.speakingBotIds[0];
  if (speaker) return t('bots.groupChat.header.speaking', { name: nameOf(speaker) });
  return null;
}

export function BotGroupHeaderStatusText({ text, className }: { text: string; className?: string }) {
  return (
    <span className={cn('flex min-w-0 items-center gap-1 text-[var(--status-bar-accent)]', className)}>
      <span aria-hidden className="session-status-breathing inline-flex shrink-0">
        <RunningSparkle size={11} />
      </span>
      <span className="min-w-0 truncate">{text}</span>
    </span>
  );
}
