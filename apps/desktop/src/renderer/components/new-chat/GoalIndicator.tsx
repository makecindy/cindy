import type { TFunction } from 'i18next';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';

import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { Pause, Play, SquarePen, Target, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useGoalStatus } from '@/hooks/useGoalStatus';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { createLogger } from '@/lib/logger';
import { goalApiFor } from '@/lib/makerTransport';
import { resolveGoalIpcErrorMessage, type GoalActionChannel } from '@/lib/remoteCapabilityNotices';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import {
  GOAL_NETWORK_OUTAGE_LAST_REASON,
  GOAL_OVERLOAD_LAST_REASON,
  isGoalCapacityBackoff,
  isGoalNetworkWaiting,
} from '@/utils/overloadError';
import { GoalAdvancedLimits, type GoalLimitValues } from './GoalAdvancedLimits';
import { ListComposerTextarea } from './ListComposerTextarea';
import { FieldVoiceInputNotice } from '@/voice-input/FieldVoiceInputNotice';
import { useFieldVoiceInput } from '@/voice-input/useFieldVoiceInput';
import { VoiceInputButton } from '@/voice-input/VoiceInputButton';

const log = createLogger('GoalIndicator');

interface GoalIndicatorProps {
  sessionId: string | null | undefined;
}

function isAttentionStatus(status: GoalStatusPayload['status']): boolean {
  return status === 'blocked' || status === 'budgetLimited' || status === 'usageLimited';
}

function formatElapsed(ms: number, t?: TFunction): string {
  return formatSessionDuration(Math.floor(ms / 1000) * 1000, t, {
    minimumSeconds: 0,
    alwaysShowRemainder: true,
    padRemainder: true,
  });
}

function formatResetTime(resetAtMs: number | null): string {
  if (resetAtMs == null || !Number.isFinite(resetAtMs)) return '';
  const d = new Date(resetAtMs);
  const sameDay = new Date().toDateString() === d.toDateString();
  return sameDay
    ? d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
}

function GoalEditor({
  sessionId,
  goal,
}: {
  sessionId: string;
  goal: GoalStatusPayload;
}): React.ReactElement {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [stoppingVoice, setStoppingVoice] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [objective, setObjective] = useState(goal.objective);
  const [limits, setLimits] = useState<GoalLimitValues>({
    maxTurns: goal.maxTurns,
    budgetTokens: goal.budgetTokens,
    noProgressLimit: goal.noProgressLimit,
  });
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const submittingRef = useRef(false);

  const voice = useFieldVoiceInput({
    draftKey: `edit-goal:${sessionId}:${open}`,
    inputRef: textareaRef,
    value: objective,
    onChange: (next) => setObjective(next),
    active: open,
    disabled: saving,
  });

  useEffect(() => {
    if (!open) {
      setObjective(goal.objective);
      setLimits({
        maxTurns: goal.maxTurns,
        budgetTokens: goal.budgetTokens,
        noProgressLimit: goal.noProgressLimit,
      });
      setError(null);
      setStoppingVoice(false);
      submittingRef.current = false;
    }
  }, [goal.budgetTokens, goal.maxTurns, goal.noProgressLimit, goal.objective, open]);

  const trimmedObjective = voice.displayText.trim();
  const isValid = trimmedObjective.length > 0;
  const busy = saving || stoppingVoice;
  const attention = isAttentionStatus(goal.status);

  const save = async () => {
    if (busy || submittingRef.current) return;
    if (!isValid) {
      setError(t('goal.editGoal.invalid'));
      return;
    }
    submittingRef.current = true;
    let nextObjective = objective;
    if (voice.isBusy) {
      setStoppingVoice(true);
      try {
        const stoppedObjective = await voice.stop();
        if (stoppedObjective === null) {
          submittingRef.current = false;
          return;
        }
        nextObjective = stoppedObjective;
      } finally {
        setStoppingVoice(false);
      }
    }
    const finalTrimmed = nextObjective.trim();
    if (!finalTrimmed) {
      submittingRef.current = false;
      setError(t('goal.editGoal.invalid'));
      return;
    }
    setSaving(true);
    setError(null);
    const remote = !!getStickySessionDeviceId(sessionId);
    try {
      await goalApiFor(sessionId).updateGoal(sessionId, {
        objective: finalTrimmed,
        maxTurns: limits.maxTurns,
        budgetTokens: limits.budgetTokens,
        noProgressLimit: limits.noProgressLimit,
      });
      setOpen(false);
    } catch (err) {
      log.warn('[goal editor] updateGoal failed', err);
      setError(
        resolveGoalIpcErrorMessage(err, {
          channel: 'maker:goal:update',
          fallbackKey: 'goal.editGoal.failed',
          remote,
          t,
          exists: (key) => i18n.exists(key),
        }),
      );
    } finally {
      submittingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        setOpen(next);
      }}
    >
      <AlertDialog.Trigger asChild>
        <button
          type="button"
          aria-label={t('goal.editGoal.trigger')}
          title={t('goal.editGoal.trigger')}
          className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[var(--surface-elevated)]"
          style={{ color: attention ? 'var(--error-fg)' : 'var(--text-tertiary)' }}
        >
          <SquarePen size={12} strokeWidth={2} />
        </button>
      </AlertDialog.Trigger>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <AlertDialog.Content
          className="modal-panel fixed left-1/2 top-1/2 z-modal-raised flex w-[min(460px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 p-4"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            textareaRef.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (busy || voice.isBusy) event.preventDefault();
          }}
        >
          <AlertDialog.Title
            className="text-15 font-medium"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('goal.editGoal.title')}
          </AlertDialog.Title>
          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="goal-objective"
              className="text-12 font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              {t('goal.editGoal.objectiveLabel')}
            </label>
            <div
              className="flex flex-col rounded-xl border"
              style={{
                backgroundColor: 'var(--settings-input-bg)',
                borderColor: 'var(--settings-input-border)',
              }}
            >
              <ListComposerTextarea
                id="goal-objective"
                ref={textareaRef}
                value={voice.displayText}
                readOnly={voice.isBusy}
                placeholder={t('goal.editGoal.objectivePlaceholder')}
                onChange={(event) => setObjective(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void save();
                  }
                }}
                className="min-h-[96px] w-full resize-none bg-transparent px-2.5 pt-2.5 pb-1 text-13 leading-5 outline-none placeholder:text-[var(--text-placeholder)]"
                style={{ color: 'var(--settings-input-text)' }}
              />
              <div className="flex items-center justify-end px-2 pb-2 pt-1">
                <VoiceInputButton {...voice.buttonProps} testId="edit-goal-voice" tipSide="top" />
              </div>
            </div>
            <FieldVoiceInputNotice {...voice.noticeProps} />
          </div>
          <GoalAdvancedLimits value={limits} onChange={setLimits} />
          {error && (
            <div className="text-12" style={{ color: 'var(--error-fg)' }}>
              {error}
            </div>
          )}
          <div className="flex justify-end gap-2">
            <AlertDialog.Cancel asChild>
              <Button variant="secondary" size="md" compact type="button" disabled={busy}>
                {t('goal.editGoal.cancel')}
              </Button>
            </AlertDialog.Cancel>
            <Button
              variant="cta"
              size="md"
              compact
              loading={busy}
              type="button"
              disabled={busy || !isValid}
              onClick={() => {
                void save();
              }}
            >
              {t('goal.editGoal.save')}
            </Button>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

type IndicatorActionChannel = Extract<GoalActionChannel, 'maker:goal:pause' | 'maker:goal:resume' | 'maker:goal:clear'>;

function createGoalActionErrorReporter(
  sessionId: string,
  channel: IndicatorActionChannel,
  t: TFunction,
  exists: (key: string) => boolean,
) {
  const remote = !!getStickySessionDeviceId(sessionId);
  return (error: unknown) => {
    log.warn(`[goal indicator] ${channel} failed`, error);
    toast.error(resolveGoalIpcErrorMessage(error, { channel, fallbackKey: 'ipcError.INTERNAL', remote, t, exists }));
  };
}

function useOptimisticGoal(sessionId: string | null | undefined) {
  const confirmed = useGoalStatus(sessionId);
  const confirmedRef = useRef(confirmed);
  confirmedRef.current = confirmed;
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  const [shown, setShown] = useState<{
    sessionId: string; goal: GoalStatusPayload | null; confirmed?: GoalStatusPayload | null;
  } | null>(null);
  const pending = shown !== null && shown.sessionId === sessionId && shown.confirmed === undefined;
  const current = shown?.sessionId === sessionId && (pending || shown?.confirmed === confirmed);
  useEffect(() => () => { sessionRef.current = null; }, []);

  async function run(next: GoalStatusPayload | null, action: () => Promise<unknown>, onError: (error: unknown) => void) {
    if (!sessionId || pending) return;
    const before = confirmedRef.current;
    const started = { sessionId, goal: next };
    setShown(started);
    let failed = false;
    try {
      await action();
    } catch (error) {
      failed = true;
      if (sessionRef.current === sessionId) onError(error);
    }
    const latest = await goalApiFor(sessionId).getGoalStatus(sessionId).catch(() => undefined);
    const superseded = sessionRef.current !== sessionId || confirmedRef.current !== before;
    const goal = latest === undefined ? failed ? before : next : latest;
    setShown((entry) => entry !== started ? entry : superseded ? null : { sessionId, goal, confirmed: before });
  }

  return { goal: current ? shown!.goal : confirmed, pending, run };
}

export function GoalIndicator({ sessionId }: GoalIndicatorProps): React.ReactElement | null {
  const { t, i18n } = useTranslation();
  const { goal, pending, run } = useOptimisticGoal(sessionId);
  const waiting = goal?.status === 'active' && goal?.waitingSince != null;
  const active = goal?.status === 'active' && !waiting;
  const [unsupportedWake, setUnsupportedWake] = useState<string>();
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);

  if (!goal || !sessionId) return null;

  const runGoalAction = (
    channel: IndicatorActionChannel,
    next: GoalStatusPayload | null,
    action: () => Promise<unknown>,
    onUnsupported?: () => void,
  ) => {
    const reportError = createGoalActionErrorReporter(sessionId, channel, t, (key) => i18n.exists(key));
    void run(next, action, (error) => {
      if (onUnsupported && extractIpcError(error)?.code === 'UNSUPPORTED_CAPABILITY') onUnsupported();
      else reportError(error);
    });
  };

  const resumeKey = JSON.stringify([sessionId, goal.status, goal.waitingSince]);
  const waitingOnHost = waiting && window.electronAPI?.hostClientMode && !getStickySessionDeviceId(sessionId);
  const wakeByMessage = waitingOnHost &&
    (typeof window.electronAPI.maker.resumeGoal !== 'function' || unsupportedWake === resumeKey);
  const attention = isAttentionStatus(goal.status);
  const isCapacityBackoff = isGoalCapacityBackoff(goal.status, goal.lastReason);
  const isNetworkWaiting = isGoalNetworkWaiting(goal.status, goal.lastReason);
  const statusLabel = waiting
    ? t('goal.status.waiting')
    : isCapacityBackoff
      ? t('goal.status.capacityLimited')
      : isNetworkWaiting
        ? t('goal.status.networkWaiting')
        : t(`goal.status.${goal.status}`);
  const resetTimeText = formatResetTime(goal.usageResetAt);
  const elapsedMs = waiting
    ? Math.max(0, (goal.waitingSince ?? goal.startedAt) - goal.startedAt)
    : active
      ? Math.max(0, nowMs - goal.startedAt)
      : 0;
  const reason = goal.lastReason?.trim();
  const unknownReason =
    !reason ||
    reason === 'agent reported blocked' ||
    reason === 'turn failed: unknown error' ||
    reason === 'unknown error';
  const failedTurn =
    reason?.startsWith('turn failed:') || reason?.startsWith('turn dispatch failed:');
  const blockedMessage = unknownReason
    ? t('goal.blockedReasonUnknown')
    : reason === 'tool_use_loop_detected'
      ? t('logic.errors.toolUseLoopDetected')
      : reason === GOAL_OVERLOAD_LAST_REASON
        ? t('goal.status.capacityLimited')
        : reason === GOAL_NETWORK_OUTAGE_LAST_REASON
          ? t('goal.status.networkWaiting')
          : failedTurn
          ? t('goal.blockedTurnFailed')
          : redactSensitiveText(reason);

  return (
    <div className="mx-auto mb-1.5 max-w-full min-w-0">
      <div
        className="flex max-w-full select-none items-center gap-2 rounded-lg px-2.5 py-1.5 text-12"
        style={{
          backgroundColor: 'var(--surface-chip)',
          border: `1px solid ${attention ? 'var(--error-border)' : 'var(--border-default)'}`,
        }}
      >
        <Target
          size={13}
          strokeWidth={2}
          aria-hidden
          className="shrink-0"
          style={{ color: attention ? 'var(--error-fg)' : 'var(--text-secondary)' }}
        />
        <span
          className="shrink-0 font-medium"
          style={{ color: attention ? 'var(--error-fg)' : 'var(--text-secondary)' }}
        >
          {statusLabel}
        </span>
        {goal.status === 'usageLimited' && resetTimeText && (
          <span className="shrink-0" style={{ color: 'var(--error-fg)' }}>
            {t(
              isCapacityBackoff || isNetworkWaiting
                ? 'goal.capacityRetryAt'
                : 'goal.usageLimitedUntil',
              {
                time: resetTimeText,
              },
            )}
          </span>
        )}
        <span
          className="min-w-0 flex-1 truncate"
          style={{ color: 'var(--text-primary)' }}
          title={goal.objective}
        >
          {goal.objective}
        </span>
        <span className="shrink-0 tabular-nums" style={{ color: 'var(--text-tertiary)' }}>
          {goal.maxTurns == null
            ? t('goal.turns', { used: goal.turnsUsed })
            : t('goal.turnsWithMax', { used: goal.turnsUsed, max: goal.maxTurns })}
        </span>
        {(active || waiting) && (
          <span
            className="shrink-0 tabular-nums"
            style={{ color: 'var(--text-tertiary)' }}
            title={t('goal.elapsedTooltip')}
          >
            {formatElapsed(elapsedMs, t)}
          </span>
        )}
        {!wakeByMessage && (
          <>
            <GoalEditor sessionId={sessionId} goal={goal} />
            {goal.status === 'active' && (
              <button
                type="button"
                aria-label={t('goal.pause')}
                title={t('goal.pause')}
                disabled={pending}
                className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[var(--surface-elevated)]"
                style={{ color: 'var(--text-tertiary)' }}
                onClick={() => {
                  runGoalAction('maker:goal:pause', { ...goal, status: 'paused', waitingSince: null },
                    () => goalApiFor(sessionId).pauseGoal(sessionId));
                }}
              >
                <Pause size={12} strokeWidth={2} />
              </button>
            )}
            {(goal.status === 'paused' ||
              goal.status === 'blocked' ||
              goal.status === 'usageLimited' ||
              waiting) && (
              <button
                type="button"
                aria-label={t(waiting ? 'goal.wake' : 'goal.resume')}
                title={t(waiting ? 'goal.wake' : 'goal.resume')}
                disabled={pending}
                className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full transition-colors hover:opacity-80"
                style={{ color: 'var(--accent-cta-bg)' }}
                onClick={() => {
                  runGoalAction('maker:goal:resume', { ...goal, status: 'active', waitingSince: null, usageResetAt: null }, async () => {
                    const result = await goalApiFor(sessionId).resumeGoal(sessionId);
                    if (!result?.ok) throw new Error('Goal resume was not accepted');
                  }, waitingOnHost ? () => setUnsupportedWake(resumeKey) : undefined);
                }}
              >
                <Play size={12} strokeWidth={2.5} />
              </button>
            )}
            <button
              type="button"
              aria-label={t('goal.clear')}
              title={t('goal.clear')}
              disabled={pending}
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[var(--surface-elevated)]"
              style={{ color: 'var(--text-tertiary)' }}
              onClick={() => {
                runGoalAction('maker:goal:clear', null, () => goalApiFor(sessionId).clearGoal(sessionId));
              }}
            >
              <Trash2 size={12} strokeWidth={2} />
            </button>
          </>
        )}
      </div>
      {wakeByMessage && (
        <div
          role="status"
          data-goal-wake-hint
          className="mt-1 px-2.5 text-12"
          style={{ color: 'var(--text-secondary)' }}
        >
          {t('goal.wakeByMessage')}
        </div>
      )}
      {goal.status === 'blocked' && (
        <ErrorNotice
          key={sessionId}
          className="mt-1.5"
          message={
            <div className="max-h-32 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
              {blockedMessage}
            </div>
          }
          description={t('goal.blockedNextStep', { action: t('goal.resume') })}
          details={!unknownReason && failedTurn ? reason : undefined}
        />
      )}
    </div>
  );
}
