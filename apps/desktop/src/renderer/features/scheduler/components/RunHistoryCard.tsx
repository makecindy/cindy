import { ChevronDown, ExternalLink, MoreHorizontal, RotateCw, Sparkles, Trash2 } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import * as sessionService from '@/lib/sessionService';
import { toast } from '@/lib/toast';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import {
  classifyScheduleFailure,
  classifyScheduleFailureReason,
  isMissedOnceRunId,
  isOneTimeModelRebuildFailure,
  isScheduleActionExpired,
  isScheduleModelAccessDenied,
  isScheduleModelOverloaded,
  localizeScheduleSubscriptionError,
  readPrecheckContext,
  readPrCheckDiagnosis,
  precheckDescription,
  scheduleFailureDetails,
  scheduleFailureMessageKey,
  scheduleFailureMessageParams,
  scheduleRunMissingPlugin,
} from '@cindy/maker-shared/schedule-model';
import { parseAgentErrorCode } from '@cindy/maker-shared/error-redaction';
import type { RunStatus, ScheduleAgentKind, ScheduleRun } from '@cindy/maker-scheduler';
import { readScheduleSleepCatchUpNote } from '@cindy/maker-scheduler/sleep-catch-up-note';
import type { SessionReference } from '../../../../shared/sessionReference';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

import { buildErrorDiagnosisPrompt, prefillErrorDiagnosisDraft } from '@/lib/errorDiagnosisPrompt';
import { buildSessionDeepLink } from '@/lib/deepLink';
import { confirmSessionOrigin } from '@/features/device-link/confirmSessionOrigin';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { openAutomationAiResolve } from '../lib/automationAiResolve';
import { AgentMark } from './AgentMark';
import { MissedOnceActions } from './MissedOnceActions';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { formatDuration, formatRunTimestamp, formatStartedAgo } from '../lib/formatters';
import { formatCompactTokens, formatTurnCostMoney } from '@/lib/usageFormat';
import { legacyUsdMoney } from '../../../../shared/regionalMoney';
import { isUnreadScheduleRun } from '../lib/runUnread';
import { markScheduleRunReadAndSync } from '../lib/scheduleRunReadSync';

const LEGACY_SESSION_RUN_ID_PREFIX = 'legacy-session:';

const AUTOMATION_HOST_REFUSAL_KEYS = new Map([
  ['HOST_NOT_SELECTED', 'scheduler.runs.automationHost.notSelected'],
  ['HOST_MISMATCH', 'scheduler.runs.automationHost.mismatch'],
  ['HOST_LEASE_DENIED', 'scheduler.runs.automationHost.leaseDenied'],
  ['HOST_UNAVAILABLE', 'scheduler.runs.automationHost.unavailable'],
  ['HOST_EXECUTION_TARGET_INVALID', 'scheduler.runs.automationHost.targetInvalid'],
  ['HOST_CONTEXT_CHANGED', 'scheduler.runs.automationHost.contextChanged'],
]);

const PLUGIN_ENGINE_RECOVERY_KEYS = new Map([
  ['SSH automation targets must keep their current Harness.', 'scheduler.runs.boundPluginEngineSshRecovery'],
  ['This plugin engine location cannot be used for scheduled tasks.', 'scheduler.runs.boundPluginEngineSelectionLocationRecovery'],
  ['This plugin engine task location cannot be used for scheduled tasks.', 'scheduler.runs.boundPluginEngineTaskLocationRecovery'],
  ["An automation linked to a plugin engine task uses the task's own model; remove the model choice from the automation.", 'scheduler.runs.boundPluginEngineModelRecovery'],
]);

function StatusChip({ status }: { status: RunStatus | 'missed' }) {
  const { t } = useTranslation();
  const label = t(`scheduler.runs.status.${status}`);
  const filled = status === 'success' || status === 'running';
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1',
        'text-12 font-medium leading-none whitespace-nowrap',
        filled
          ? 'bg-[var(--chat-input-chip-bg)] text-[var(--msg-assistant-text)]'
          : 'border border-[var(--cmd-palette-border)] bg-transparent text-[var(--cmd-palette-item-meta)]',
      )}
      aria-label={t('scheduler.runs.statusAria', { status: label })}
    >
      {status === 'running' && (
        <span
          className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--msg-assistant-text)]"
          aria-hidden
        />
      )}
      {label}
    </span>
  );
}

function PreRunHookResultDetails({ result }: { result: NonNullable<ScheduleRun['preRunHookResult']> }) {
  const { t } = useTranslation();
  const defaultOpen = result.status !== 'passed' && result.status !== 'skipped';
  const outputSections = [
    { key: 'stdout', value: result.stdout, truncated: result.stdoutTruncated },
    { key: 'stderr', value: result.stderr, truncated: result.stderrTruncated },
  ].filter((section) => section.value.trim());

  return (
    <details
      open={defaultOpen}
      className="group/precheck rounded-lg bg-[hsl(var(--content-area))] text-[var(--settings-section-desc)]"
    >
      <summary
        className={cn(
          'flex cursor-pointer list-none items-center justify-between gap-2 px-2 py-1.5',
          'text-11 [&::-webkit-details-marker]:hidden',
        )}
      >
        <span className="min-w-0 truncate">
          {t(`scheduler.runs.preRun.status.${result.status}`)} ·{' '}
          {t(`scheduler.runs.preRun.decision.${result.decision}`)} ·{' '}
          {t('scheduler.runs.preRun.duration', { ms: result.durationMs })}
        </span>
        <ChevronDown
          size={13}
          className="shrink-0 transition-transform group-open/precheck:rotate-180"
          aria-hidden
        />
      </summary>
      <div className="flex flex-col gap-2 border-t border-[var(--cmd-palette-border)] px-2 py-2 text-11">
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          <span>{t('scheduler.runs.preRun.exitCode', { code: result.exitCode ?? '—' })}</span>
          {result.error && <span className="break-words">{result.error}</span>}
        </div>
        {outputSections.length === 0 ? (
          <span>{t('scheduler.runs.preRun.noOutput')}</span>
        ) : (
          outputSections.map((section) => (
            <section key={section.key} className="flex flex-col gap-1">
              <span className="font-medium">
                {t(`scheduler.runs.preRun.${section.key}`)}
                {section.truncated ? ` · ${t('scheduler.runs.preRun.truncated')}` : ''}
              </span>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--cmd-palette-border)] p-2 font-mono text-11">
                {section.value}
              </pre>
            </section>
          ))
        )}
      </div>
    </details>
  );
}

interface Props {
  run: ScheduleRun;
  scheduleName?: string;
  agentKind: ScheduleAgentKind;
  deviceId?: string | null;
  deviceName?: string | null;
  deviceOnline?: boolean;
  onDelete?: (run: ScheduleRun) => void | Promise<void>;
  onRestart?: (run: ScheduleRun) => void | Promise<void>;
  sessionReference?: SessionReference;
  highlighted?: boolean;
}

export function RunHistoryCard({
  run,
  scheduleName,
  agentKind,
  deviceId = null,
  deviceName = null,
  deviceOnline = true,
  onDelete,
  onRestart,
  sessionReference,
  highlighted = false,
}: Props) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const errorDetail = run.errorMsg?.replace(/^scheduled task auto-resume failed: /, '');
  const errorCode = errorDetail ? parseAgentErrorCode(errorDetail)?.code : undefined;
  const boundPluginEngineRefusal = run.status === 'failed'
    ? /^Scheduled tasks is not available for tasks running on a plugin engine(?:\.|$)/.exec(errorDetail ?? '')
    : null;
  const pluginEngineRecoveryKey = boundPluginEngineRefusal && errorDetail
    ? PLUGIN_ENGINE_RECOVERY_KEYS.get(errorDetail.slice(boundPluginEngineRefusal[0].length).trim())
    : undefined;
  const missingPlugin = scheduleRunMissingPlugin(run);
  const prCheckDiagnosis = readPrCheckDiagnosis(run.preRunHookResult?.prCheckDiagnosis);
  const failureSnapshot = {
    runId: run.id,
    firedAt: run.firedAt,
    ...(typeof run.finishedAt === 'number' ? { finishedAt: run.finishedAt } : {}),
    scheduleId: run.scheduleId,
    scheduleName,
    precheckContext: readPrecheckContext(run.preRunHookResult?.precheckContext),
    failureKind: classifyScheduleFailure(run),
    ...(run.preRunHookResult?.decision === 'block' ? { preRunBlocked: true as const } : {}),
    ...(run.errorMsg ? { errorMsg: run.errorMsg } : {}),
    ...(missingPlugin ? { missingPlugin } : {}),
    ...(prCheckDiagnosis ? { prCheckDiagnosis } : {}),
  };
  const subscriptionMessage = run.status === 'failed'
    ? localizeScheduleSubscriptionError(failureSnapshot, t, locale)
    : null;
  const errorKey = boundPluginEngineRefusal
    ? pluginEngineRecoveryKey ?? 'scheduler.runs.boundPluginEngineRecovery'
    : run.status === 'failed' && isOneTimeModelRebuildFailure(run.errorMsg)
    ? 'chat.unreadFailedScheduleBanner.modelRebuildRetry'
    : isScheduleActionExpired(run.errorMsg)
    ? `chat.unreadFailedScheduleBanner.${run.failureRecovered ? 'actionRecovered' : 'actionExpired'}`
    : isScheduleModelAccessDenied(failureSnapshot) ? 'chat.errorBanner.modelAccessDenied'
    : errorCode ? `chat.remoteError.${errorCode}`
    : run.status === 'failed' && isScheduleModelOverloaded(run.errorMsg)
    ? 'chat.unreadFailedScheduleBanner.modelOverloaded'
    : undefined;
  const classifiedMessageKey = run.status === 'failed' ? scheduleFailureMessageKey(failureSnapshot) : 'text';
  const resolvedClassifiedKey = classifiedMessageKey === 'precheck' && failureSnapshot.preRunBlocked === true
    ? 'preRunBlocked'
    : classifiedMessageKey;
  const errorMessage = boundPluginEngineRefusal
    ? (errorKey && i18n.exists(errorKey) ? t(errorKey) : t('chat.unreadFailedScheduleBanner.text'))
    : subscriptionMessage
    ?? (errorKey && i18n.exists(errorKey)
      ? t(errorKey)
      : resolvedClassifiedKey !== 'text'
        ? t(`chat.unreadFailedScheduleBanner.${resolvedClassifiedKey}`, scheduleFailureMessageParams(failureSnapshot, locale))
        : t('chat.unreadFailedScheduleBanner.text'));
  const boundTask = pluginEngineRecoveryKey && run.sessionId
    ? (sessionReference?.sessionId === run.sessionId ? sessionReference.title?.trim() : undefined) || run.sessionId
    : undefined;
  const description = precheckDescription(failureSnapshot, failures => t('chat.unreadFailedScheduleBanner.checkStreak', { failures }));
  const failureMessage = boundTask
    ? `${errorMessage} ${t('scheduler.presentation.destination.boundSession', { id: boundTask })}`
    : errorMessage;
  const navigate = useNavigate();
  const isLegacySessionRun = run.id.startsWith(LEGACY_SESSION_RUN_ID_PREFIX);
  const host = run.status === 'skipped' && run.preRunHookResult?.automationHost?.hostOnly
    ? run.preRunHookResult.automationHost : undefined;
  const hostReasonKey = host && AUTOMATION_HOST_REFUSAL_KEYS.get(host.reason);
  const sleepCatchUp = readScheduleSleepCatchUpNote(run.resultText, run.firedAt);
  const resultText = sleepCatchUp?.result ?? run.resultText;
  const skippedResultText = host ? [
    hostReasonKey ? t(hostReasonKey) : resultText,
    host.selectedDeviceName && t('scheduler.runs.automationHost.selectedDevice', { name: host.selectedDeviceName }),
    host.attemptedDeviceId && t('scheduler.runs.automationHost.attemptedDevice', { id: host.attemptedDeviceId }),
  ].filter(Boolean).join(' · ') : resultText;
  const prStatusOnly = skippedResultText?.startsWith('[PR_HOOK_STATUS_ONLY] ') === true;
  const prStatusOnlyCheck =
    run.status === 'skipped' &&
    run.preRunHookResult?.checkSource === 'pr-status' &&
    run.preRunHookResult.status === 'skipped';
  const showError =
    (run.status === 'failed' || run.status === 'aborted' || run.status === 'interrupted') &&
    !!run.errorMsg;

  const missedOnce = isMissedOnceRunId(run.id);
  const metaText = missedOnce
    ? t('scheduler.runs.notRun')
    : run.status === 'running'
      ? formatStartedAgo(run.firedAt, Date.now(), t)
      : t('scheduler.runs.took', { duration: formatDuration(run.firedAt, run.finishedAt) });
  const costText = (() => {
    if (run.status === 'running' || missedOnce) return null;
    if (run.costAttribution === 'legacy') {
      return t('scheduler.runs.legacyCostUnavailable');
    }

    const costMoney = run.costMoney ?? legacyUsdMoney(run.costUsd ?? 0);
    if (
      run.status === 'skipped' &&
      costMoney.amount === 0 &&
      !(typeof run.totalTokens === 'number' && run.totalTokens > 0)
    ) {
      return null;
    }
    if (costMoney.amount > 0) {
      return t('scheduler.runs.runCost', { cost: formatTurnCostMoney(costMoney) });
    }
    if (typeof run.totalTokens === 'number' && run.totalTokens > 0) {
      return t('scheduler.runs.runTokens', {
        tokens: formatCompactTokens(run.totalTokens),
      });
    }
    if (run.costAttribution === 'zero') {
      return t('scheduler.runs.runCost', { cost: formatTurnCostMoney(costMoney) });
    }
    if (run.costAttribution) return t('scheduler.runs.costUnavailable');
    return null;
  })();

  const isUnread = isUnreadScheduleRun(run);
  const unreadTone =
    run.status === 'failed' || run.status === 'aborted' || run.status === 'interrupted'
      ? 'error'
      : 'done';

  const canMarkRead = isUnread && !isLegacySessionRun;
  const handleCardClick = (e: React.MouseEvent<HTMLElement>) => {
    if (!canMarkRead) return;
    if ((e.target as HTMLElement).closest('button, a, [role="menu"], [role="menuitem"]')) {
      return;
    }
    void markScheduleRunReadAndSync(run.id, deviceId);
  };

  const referenceUnavailable =
    sessionReference?.state === 'deleted' || sessionReference?.state === 'missing';
  const handleOpenSession = async () => {
    if (!run.sessionId) return;
    if (deviceId) {
      if (!deviceOnline) {
        toast.info(t('scheduler.devicePicker.offlineActionHint'));
        return;
      }
      try {
        const remoteSession = await confirmSessionOrigin(run.sessionId, deviceId, () => true);
        if (!isLegacySessionRun) {
          void markScheduleRunReadAndSync(run.id, deviceId);
        }
        const route = await resolveSessionRoute(run.sessionId, remoteSession, { remote: true });
        navigate(route, { state: { from: 'automations' } });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(
          msg.includes('[NOT_FOUND]')
            ? t('scheduler.runs.sessionDeleted')
            : t('scheduler.runs.sessionUnavailable'),
        );
      }
      return;
    }
    try {
      const [reference] = await sessionService.resolveReferences([run.sessionId]);
      if (reference?.state !== 'available') {
        toast.error(t('scheduler.runs.sessionDeleted'));
        return;
      }
    } catch {
      toast.error(t('scheduler.runs.sessionUnavailable'));
      return;
    }
    if (!isLegacySessionRun) {
      void markScheduleRunReadAndSync(run.id);
    }
    navigate(`/cc-agent/${run.sessionId}`, { state: { from: 'automations' } });
  };

  const canRestart =
    !!onRestart && !run.sessionId && (run.status === 'interrupted' || run.status === 'aborted');

  const handleResolveWithAi = () => {
    const reason = classifyScheduleFailureReason(failureSnapshot);
    openAutomationAiResolve({
      failures: [
        {
          deviceId: deviceId ?? null,
          ...(deviceId && deviceName ? { deviceName } : {}),
          scheduleId: run.scheduleId,
          ...(scheduleName ? { scheduleName } : {}),
          runId: run.id,
          firedAt: run.firedAt,
          finishedAt: run.finishedAt,
          sessionId: run.sessionId,
          failureKind: failureSnapshot.failureKind,
          preRunBlocked: failureSnapshot.preRunBlocked,
          precheckContext: failureSnapshot.precheckContext,
          errorMsg: run.errorMsg,
          missingPlugin,
          prCheckDiagnosis,
          reasonCategory: reason.category,
          ...(reason.resetAtMs !== undefined ? { resetAtMs: reason.resetAtMs } : {}),
        },
      ],
      t,
      locale,
      navigate,
    });
  };

  const isCompactSkipped = run.status === 'skipped';

  return (
    <article
      data-run-id={run.id}
      onClick={handleCardClick}
      title={canMarkRead ? t('scheduler.runs.markReadTitle') : undefined}
      className={cn(
        'group flex flex-col rounded-xl border transition-colors',
        isCompactSkipped ? 'gap-1.5 px-3.5 py-2.5' : 'gap-2 px-4 py-3.5',
        highlighted
          ? 'border-[var(--msg-assistant-text)] bg-[var(--cmd-palette-bg)] ring-2 ring-[var(--focus-ring-soft)]'
          : 'border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)]',
        canMarkRead && 'cursor-pointer',
      )}
    >
      <header className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="relative inline-flex shrink-0 items-center justify-center">
            <AgentMark
              agentKind={agentKind}
              size={16}
              className={cn(
                run.status === 'running'
                  ? 'text-[var(--status-bar-accent)] session-status-breathing'
                  : 'text-[var(--cmd-palette-item-meta)]',
              )}
            />
            {isUnread && (
              <AttentionDot size={6} tone={unreadTone} className="absolute -top-0.5 -right-0.5" />
            )}
          </span>
          <span className="truncate text-14 font-medium text-[var(--msg-assistant-text)]">
            {formatRunTimestamp(run.firedAt, Date.now(), t)}
            {run.triggerSource === 'pr-status' && <> · {t('scheduler.prTrigger.any')}</>}
            {run.triggerSource === 'pr-check' && <> · {t('scheduler.editor.trigger.timed')}</>}
          </span>
        </div>
        <StatusChip status={missedOnce ? 'missed' : run.status} />
      </header>

      <div className="flex items-center justify-between gap-2 text-12 text-[var(--cmd-palette-item-meta)]">
        <div className="flex min-w-0 items-center gap-1.5">
          <span>{metaText}</span>
          {run.sessionId && referenceUnavailable ? (
            <>
              <span aria-hidden>·</span>
              <span>{t('scheduler.runs.sessionDeleted')}</span>
            </>
          ) : run.sessionId ? (
            <>
              <span aria-hidden>·</span>
              <button
                type="button"
                onClick={() => void handleOpenSession()}
                className={cn(
                  'inline-flex items-center gap-1 text-12',
                  'text-[var(--settings-section-desc)] hover:underline',
                  'transition-colors',
                )}
              >
                {t('scheduler.runs.openSession')}
                <ExternalLink size={12} strokeWidth={2.25} />
              </button>
            </>
          ) : canRestart ? (
            <>
              <span aria-hidden>·</span>
              <button
                type="button"
                onClick={() => void onRestart!(run)}
                className={cn(
                  'inline-flex items-center gap-1 text-12',
                  'text-[var(--settings-section-desc)] hover:underline',
                  'transition-colors',
                )}
              >
                {t('scheduler.runs.restart')}
                <RotateCw size={12} strokeWidth={2.25} />
              </button>
            </>
          ) : null}
        </div>
        {(costText || (onDelete && !isLegacySessionRun && run.status !== 'running')) && (
          <div className="flex shrink-0 items-center gap-1.5">
            {costText && (
              <span className="text-12 text-[var(--settings-section-desc)]">{costText}</span>
            )}
            {onDelete && !isLegacySessionRun && run.status !== 'running' && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={t('scheduler.runs.moreAria')}
                    className={cn(
                      'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg',
                      'text-[var(--cmd-palette-item-meta)] transition-opacity',
                      'opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100',
                      'hover:bg-[var(--chat-input-chip-bg)] hover:text-[var(--msg-assistant-text)]',
                      'focus:outline-none',
                    )}
                  >
                    <MoreHorizontal size={14} strokeWidth={2} />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  sideOffset={4}
                  className="min-w-[140px]"
                >
                  <DropdownMenuItem
                    onSelect={() => void onDelete(run)}
                    variant="danger"
                  >
                    <Trash2 size={13} strokeWidth={2} className="mr-2" />
                    {t('scheduler.runs.delete')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        )}
      </div>

      {sleepCatchUp && (
        <p className="text-11 text-muted-foreground">
          {t('scheduler.runs.sleepCatchUp', { time: formatRunTimestamp(sleepCatchUp.plannedAt, Date.now(), t) })}
        </p>
      )}

      {showError && (missedOnce ? (
        <ErrorNotice
          tone="warning"
          message={failureMessage}
          actions={(
            <MissedOnceActions
              scheduleId={run.scheduleId}
              runId={run.id}
              plannedAt={run.firedAt}
              deviceId={deviceId}
            />
          )}
        />
      ) : run.status === 'failed' ? (
        <ErrorNotice
          message={failureMessage}
          description={description && <span className="whitespace-pre-line break-words">{description}</span>}
          details={run.errorMsg!}
          actions={(
            <Button
              size="sm"
              compact
              type="button"
              onClick={handleResolveWithAi}
            >
              <Sparkles size={12} aria-hidden />
              {t('ccAgent.sidebar.inbox.health.actions.resolveWithAi')}
            </Button>
          )}
          onDiagnose={() => {
            const state = prefillErrorDiagnosisDraft(
              buildErrorDiagnosisPrompt(
                t,
                run.sessionId
                  ? buildSessionDeepLink(run.sessionId, deviceId ? { deviceId } : undefined)
                  : null,
                {
                  message: errorMessage,
                  details: scheduleFailureDetails(failureSnapshot),
                },
              ),
              {
                deviceId: deviceId ?? null,
                ...(deviceId && deviceName ? { deviceName } : {}),
              },
            );
            navigate('/cc-agent/new', { state });
          }}
        />
      ) : errorKey && i18n.exists(errorKey) ? (
        <ErrorNotice message={t(errorKey)} details={run.errorMsg!} />
      ) : (
        <p
          className={cn(
            'rounded-lg border px-2 py-1.5 font-mono text-11 break-words',
            'border-[var(--cmd-palette-border)] bg-[hsl(var(--content-area))] text-[var(--settings-section-desc)]',
          )}
        >
          {run.errorMsg}
        </p>
      ))}

      {run.preRunHookResult && !run.preRunHookResult.automationHost?.hostOnly && !prStatusOnlyCheck && (
        <PreRunHookResultDetails result={run.preRunHookResult} />
      )}

      {run.status === 'skipped' && (prStatusOnlyCheck || run.preRunHookResult?.status !== 'skipped' || host) && skippedResultText && (
        <p
          className={cn(
            'rounded-lg px-2 py-1.5 text-11 break-words',
            prStatusOnly ? 'font-sans' : 'font-mono',
            'bg-[hsl(var(--content-area))] text-[var(--cmd-palette-item-meta)]',
          )}
        >
          {skippedResultText.startsWith('[QUEUE_WAIT_TIMEOUT] ') && (
            <span className="mb-1 block font-sans">
              {t('scheduler.runs.queueWaitTimeoutRecovery', { action: t('scheduler.button.runNow') })}
            </span>
          )}
          {prStatusOnly ? t('scheduler.runs.prHookStatusOnlyRecovery') : skippedResultText}
        </p>
      )}
    </article>
  );
}
