import { GithubAppCard } from '@/features/cc-agent/GithubAppCard';
import { schedulePrTriggers, isGithubPrTriggerUrl } from '@cindy/maker-scheduler/pr-trigger';
import { Button } from '@/components/ui/button';
import { shouldShowOpenPathError } from '../../../../shared/openPathResult';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  Copy,
  History,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  SkipForward,
  Terminal,
  Trash2,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { isUnknownRunNowOutcome } from '../lib/runNowOutcome';
import type { Schedule, ScheduleAgentKind, ScheduleRun, SchedulerDeferredSchedule } from '@cindy/maker-scheduler';
import { usePluginEngineIdentity } from '@/hooks/usePluginEngines';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useCCSessions } from '@/hooks/useCCSessions';
import { clearSessionAttentionMany } from '@/lib/sessionAttentionStore';

import { useRuns } from '../hooks/useRuns';
import { useRemoteResidentExecutor, useResidentExecutor, remoteResidentStatus } from '../hooks/useResidentExecutor';
import { useSessionReferences } from '../hooks/useSessionReferences';
import { cronToConfig, formatIntervalDuration, summarizeConfig } from '../lib/cronCodexPreset';
import {
  describeDestination,
  formatDuration,
  formatNextRun,
  humanizeAgentKind,
} from '../lib/formatters';
import { useProjectLabel } from '../hooks/useProjectLabel';
import {
  foldConsecutiveSkippedEntries,
  groupRunsForHistory,
} from '../lib/runHistoryGrouping';
import { deferralReasonKey } from '../lib/deferralReason';
import { formatCompactTokens } from '@/lib/usageFormat';

import { RunHistoryCard } from './RunHistoryCard';
import { ResidentExecutorPanel } from './ResidentExecutorPanel';
import { ResidentRestartButton } from './ResidentRestartButton';
import { ScheduleDeadlineNotice } from './ScheduleDeadlineNotice';
import { WebhookTriggerPanel } from './WebhookTriggerPanel';
import { DeviceIcon } from '@/features/remote-device/DeviceIcon';
import {
  deleteScheduleRunOnDevice,
  runNowScheduleOnDevice,
  scheduleItemKey,
} from '../lib/schedulerTransport';
import appI18n from 'i18next';

const PERSISTENT_SESSION_PREVIEW_LIMIT = 3;
const HIGH_ROUND_WARNING_THRESHOLD = 10;
const SPARKBAR_RUN_LIMIT = 10;

type RunHistoryFilter = 'all' | 'actionable' | 'failed';

function isFailureRunStatus(status: ScheduleRun['status']): boolean {
  return status === 'failed' || status === 'aborted' || status === 'interrupted';
}

function formatShortTime(ts: number, locale: string): string {
  return new Date(ts).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

interface Props {
  schedule: Schedule;
  deviceId?: string | null;
  deviceName?: string | null;
  deviceOnline?: boolean;
  devicePlatform?: string | null;
  showDeviceInSubtitle?: boolean;
  onRunNow: (s: Schedule) => void | Promise<void>;
  onTogglePause: (s: Schedule) => void | Promise<void>;
  onEdit: (s: Schedule) => void;
  onDuplicate?: (s: Schedule) => void | Promise<void>;
  onDelete: (s: Schedule) => void | Promise<void>;
  runNowBusy?: boolean;
  connectionSetupVisible?: boolean;
  deferral?: SchedulerDeferredSchedule;
}

export function RunHistoryPane({
  schedule: s,
  deviceId = null,
  deviceName = null,
  deviceOnline = true,
  devicePlatform = null,
  showDeviceInSubtitle = false,
  onRunNow,
  onTogglePause,
  onEdit,
  onDuplicate,
  onDelete,
  runNowBusy = false,
  connectionSetupVisible = true,
  deferral,
}: Props) {
  const { t } = useTranslation();
  const isRemote = Boolean(deviceId);
  const actionsDisabledByOffline = isRemote && !deviceOnline;
  const resident = s.lifecycle === 'resident';
  const liveRemoteResident = useRemoteResidentExecutor(
    isRemote ? deviceId : null,
    s.id,
    resident && s.status === 'active' && !actionsDisabledByOffline,
  );
  const remoteResident = isRemote
    ? (liveRemoteResident.live ? liveRemoteResident.status : remoteResidentStatus(s))
    : null;
  const { status: localResidentStatus, restart: restartResident } = useResidentExecutor(
    s.id,
    resident && !isRemote,
    s.status === 'active' && !actionsDisabledByOffline && !isRemote,
  );
  const residentStatus = isRemote ? remoteResident : localResidentStatus;
  const pluginEngineIdentity = usePluginEngineIdentity(
    s.agentKind === 'acp' ? s.providerId : null,
    (s.modelAgentDeviceId || s.agentDeviceId || deviceId) || undefined,
  );
  const pluginEngineName = s.agentKind === 'acp' ? pluginEngineIdentity.name : undefined;
  const projectLabel = useProjectLabel();
  const currentItemKey = scheduleItemKey(deviceId, s.id);
  const { runs, runsDeviceId, runsItemKey, hasLoaded, error } = useRuns(
    actionsDisabledByOffline ? null : s.id,
    50,
    deviceId,
  );
  const isCurrent = runsItemKey === currentItemKey;
  const effectiveRunsDeviceId = isCurrent ? deviceId : runsDeviceId;
  const effectiveRunsDeviceName = isCurrent ? deviceName : null;
  const effectiveRunsDeviceOnline = isCurrent ? deviceOnline : false;
  const canMutateRenderedRuns = isCurrent && !actionsDisabledByOffline;
  const busyScheduleIdsRef = useRef<Set<string>>(new Set());
  const [busyScheduleIds, setBusyScheduleIds] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedSessionIds, setExpandedSessionIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [feishu, setFeishu] = useState<{ id: string; token?: string; name?: string; state: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const deliveryApi = window.electronAPI?.maker?.schedule?.feishuDelivery;
  const [cindyGroup, setCindyGroup] = useState<{
    id: string;
    token?: string;
    name?: string;
    senderName?: string;
    sender?: 'assistant' | 'bot';
    reason?: string;
    state: string;
  } | null>(null);
  const [groupDeliveryBusy, setGroupDeliveryBusy] = useState(false);
  const groupPreviewGeneration = useRef(0);
  const groupDeliveryApi = window.electronAPI?.maker?.schedule?.groupDelivery;
  const pendingGroupRun = isCurrent && !error
    ? runs.find(run => run.scheduleId === s.id && run.groupNeedsConfirmation)?.id : undefined;
  const [previewAttempt, retryGroupPreview] = useState(0);
  const localGroupPreview = !isRemote && cindyGroup?.id === s.id ? cindyGroup : null;
  useEffect(() => {
    if (isRemote || !s.targetSessionId || !deliveryApi) { setFeishu(null); return; }
    let generation = 0;
    const refresh = () => {
      const request = ++generation;
      void deliveryApi(s.id).then(view => { if (request === generation) setFeishu(view && { ...view, id: s.id }); })
        .catch(() => { if (request === generation) setFeishu(null); });
    };
    refresh();
    let lastBinding: string | undefined;
    const off = window.electronAPI.hookControl?.onStatusChanged?.(({ feishu: lane }) => {
      const binding = JSON.stringify([lane?.status, lane?.bindings, lane?.binding, lane?.companionBotId]);
      if (binding !== lastBinding) { lastBinding = binding; refresh(); }
    });
    return () => { generation++; off?.(); };
  }, [isRemote, s.id, s.targetSessionId, s.updatedAt, deliveryApi]);
  useEffect(() => {
    if (isRemote || (!s.targetSessionId && !s.groupDelivery && !pendingGroupRun) || !groupDeliveryApi) { setCindyGroup(null); return; }
    const generation = ++groupPreviewGeneration.current;
    setGroupDeliveryBusy(true);
    setCindyGroup(previous => previous?.id === s.id ? previous : null);
    void groupDeliveryApi(s.id).then(view => {
      if (generation === groupPreviewGeneration.current) setCindyGroup(view ? { ...view, id: s.id } : { id: s.id, state: 'no-preview' });
    }).catch(() => {
      if (generation === groupPreviewGeneration.current) setCindyGroup({ id: s.id, state: 'no-preview' });
    }).finally(() => {
      if (generation === groupPreviewGeneration.current) setGroupDeliveryBusy(false);
    });
    return () => { groupPreviewGeneration.current++; };
  }, [isRemote, s.id, s.targetSessionId, s.groupDelivery, s.updatedAt, groupDeliveryApi, pendingGroupRun, previewAttempt]);
  const grantButton = typeof deliveryApi === 'function' && feishu?.id === s.id && feishu.state === 'confirm' && feishu.name && feishu.token ? (
    <Button type="button" variant="secondary" size="sm" disabled={confirming} onClick={async () => {
      setConfirming(true);
      try {
        const updated = await deliveryApi(s.id, feishu.token);
        setFeishu(updated && { ...updated, id: s.id });
      } catch { toast.error(t('scheduler.feishuConfirmChanged')); }
      finally { setConfirming(false); }
    }}>{t('scheduler.feishuConfirm', { name: feishu.name })}</Button>
  ) : null;
  const groupGrantButton =
    typeof groupDeliveryApi === 'function' &&
    localGroupPreview?.state === 'confirm' &&
    localGroupPreview.name &&
    localGroupPreview.token ? (
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="h-auto max-w-full whitespace-normal py-1.5 text-left leading-snug"
        disabled={groupDeliveryBusy}
        onClick={async () => {
          const generation = groupPreviewGeneration.current;
          setGroupDeliveryBusy(true);
          try {
            const updated = await groupDeliveryApi(s.id, localGroupPreview.token);
            if (generation !== groupPreviewGeneration.current) return;
            setCindyGroup(updated ? { ...updated, id: s.id } : { id: s.id, state: 'no-preview' });
          } catch {
            if (generation !== groupPreviewGeneration.current) return;
            retryGroupPreview(attempt => attempt + 1);
            toast.error(t('scheduler.groupConfirmChanged'));
          } finally {
            if (generation === groupPreviewGeneration.current) setGroupDeliveryBusy(false);
          }
        }}
      >
        {t('scheduler.groupConfirm', { name: localGroupPreview.name })}
        {localGroupPreview.senderName && <span className="ml-1">· {localGroupPreview.senderName}</span>}
      </Button>
    ) : null;
  const { confirm } = useConfirmDialog();

  const { sessions: allSessions } = useCCSessions({ includeArchived: 'all' });
  const runSessionIds = useMemo(
    () => runs.flatMap((run) => (run.sessionId ? [run.sessionId] : [])),
    [runs],
  );
  const sessionReferences = useSessionReferences(runSessionIds, effectiveRunsDeviceId);
  const sessionAgentMap = useMemo(() => {
    const m = new Map<string, ScheduleAgentKind>();
    for (const sess of allSessions) {
      m.set(sess.id, sess.agentKind === 'cc' ? 'claude-code' : sess.agentKind === 'pi' ? 'pi'
        : (sess.agentKind as string) === 'acp' ? 'acp' : 'codex');
    }
    return m;
  }, [allSessions]);
  const resolveRunAgent = useCallback(
    (run: ScheduleRun): ScheduleAgentKind => {
      if (!run.sessionId) return s.agentKind;
      const referenceAgent = sessionReferences.get(run.sessionId)?.agentKind;
      return (
        sessionAgentMap.get(run.sessionId) ||
        (referenceAgent === 'cc' ? 'claude-code' : referenceAgent) ||
        s.agentKind
      );
    },
    [sessionAgentMap, sessionReferences, s.agentKind],
  );
  const [runFilter, setRunFilter] = useState<RunHistoryFilter>('all');
  const [briefOpen, setBriefOpen] = useState(false);
  const [expandedSkippedKeys, setExpandedSkippedKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [highlightedRunId, setHighlightedRunId] = useState<string | null>(null);
  const [sparkHoverTip, setSparkHoverTip] = useState<string>('');
  const runsScrollRef = useRef<HTMLDivElement>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setExpandedSessionIds(new Set());
    setRunFilter('all');
    setBriefOpen(false);
    setExpandedSkippedKeys(new Set());
    setHighlightedRunId(null);
    setSparkHoverTip('');
  }, [currentItemKey]);

  useEffect(
    () => () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    },
    [],
  );

  const actionableRunCount = useMemo(
    () => runs.filter((r) => r.status !== 'skipped').length,
    [runs],
  );
  const totalTokens = useMemo(
    () => runs.reduce((total, run) => total + (run.totalTokens && run.totalTokens > 0 ? run.totalTokens : 0), 0),
    [runs],
  );
  const runSummary: string[] = [];
  const skippedRunCount = runs.length - actionableRunCount;
  if (skippedRunCount > 0) {
    runSummary.push(t('scheduler.detail.runsBreakdown', { executed: actionableRunCount, skipped: skippedRunCount }));
  }
  if (totalTokens > 0) {
    runSummary.push(t('scheduler.detail.totalTokensSummary', { tokens: formatCompactTokens(totalTokens) }));
  }
  const failedRunCount = useMemo(
    () => runs.filter((r) => isFailureRunStatus(r.status)).length,
    [runs],
  );
  const filteredRuns = useMemo(() => {
    if (runFilter === 'actionable') return runs.filter((r) => r.status !== 'skipped');
    if (runFilter === 'failed') return runs.filter((r) => isFailureRunStatus(r.status));
    return runs;
  }, [runFilter, runs]);

  const rawDisplayEntries = useMemo(
    () =>
      groupRunsForHistory(
        filteredRuns,
        isCurrent && (s.persistentSession === true || Boolean(s.targetSessionId)),
      ),
    [filteredRuns, isCurrent, s.persistentSession, s.targetSessionId],
  );
  const displayEntries = useMemo(
    () => (runFilter === 'all' ? foldConsecutiveSkippedEntries(rawDisplayEntries) : rawDisplayEntries),
    [rawDisplayEntries, runFilter],
  );
  const currentPersistentSessionId = useMemo(
    () => rawDisplayEntries.find((entry) => entry.kind === 'session')?.sessionId,
    [rawDisplayEntries],
  );
  const sparkRuns = useMemo(
    () => runs.slice(0, SPARKBAR_RUN_LIMIT).reverse(),
    [runs],
  );

  const toggleSessionGroup = useCallback((sessionId: string) => {
    setExpandedSessionIds((current) => {
      const next = new Set(current);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  }, []);

  const toggleSkippedGroup = useCallback((groupKey: string) => {
    setExpandedSkippedKeys((current) => {
      const next = new Set(current);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  }, []);

  const jumpToRun = useCallback(
    (runId: string) => {
      if (!isCurrent) return;
      setRunFilter('all');
      const allGrouped =
        runFilter === 'all'
          ? displayEntries
          : foldConsecutiveSkippedEntries(
              groupRunsForHistory(
                runs,
                isCurrent && (s.persistentSession === true || Boolean(s.targetSessionId)),
              ),
            );
      for (const entry of allGrouped) {
        if (entry.kind === 'skipped-group' && entry.runs.some((r) => r.id === runId)) {
          setExpandedSkippedKeys((prev) => new Set(prev).add(entry.key));
        } else if (entry.kind === 'session' && entry.runs.some((r) => r.id === runId)) {
          setExpandedSessionIds((prev) => new Set(prev).add(entry.sessionId));
        }
      }
      setHighlightedRunId(runId);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => setHighlightedRunId(null), 2200);
      requestAnimationFrame(() => {
        const el = runsScrollRef.current?.querySelector(`[data-run-id="${CSS.escape(runId)}"]`);
        if (el instanceof HTMLElement) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    },
    [isCurrent, runs, s.persistentSession, s.targetSessionId],
  );
  useEffect(() => {
    if (!isCurrent) return;
    const sessionIds = runs
      .map((r) => r.sessionId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    if (sessionIds.length === 0) return;
    clearSessionAttentionMany(sessionIds);
  }, [isCurrent, runs]);

  const handleDeleteRun = useCallback(
    async (run: ScheduleRun) => {
      const ok = await confirm({
        title: t('scheduler.confirm.deleteRun.title'),
        description: t('scheduler.confirm.deleteRun.description'),
        confirmText: t('scheduler.confirm.deleteRun.confirm'),
        cancelText: t('scheduler.confirm.deleteRun.cancel'),
        confirmVariant: 'destructive',
      });
      if (!ok) return;
      try {
        await deleteScheduleRunOnDevice(deviceId, run.id);
        toast.success(t('scheduler.toast.runDeleted'));
      } catch (e) {
        toast.error(
          t('scheduler.toast.deleteFailed', { error: e instanceof Error ? e.message : String(e) }),
        );
      }
    },
    [confirm, deviceId, t],
  );

  const handleRestartRun = useCallback(
    (run: ScheduleRun) => {
      if (run.scheduleId !== s.id) return;
      if (runNowBusy || actionsDisabledByOffline) return;
      void wrap(run.scheduleId, async () => {
        try {
          await runNowScheduleOnDevice(deviceId, s.id);
          toast.success(t('scheduler.toast.restarted'));
        } catch (e) {
          if (isUnknownRunNowOutcome(e)) {
            toast.info(t('scheduler.toast.runOutcomeUnknown'));
          } else {
            toast.error(
              t('scheduler.toast.restartFailed', {
                error: e instanceof Error ? e.message : String(e),
              }),
            );
          }
        }
      });
    },
    [actionsDisabledByOffline, deviceId, s, t, runNowBusy],
  );

  const wrap = async (scheduleId: string, fn: () => void | Promise<void>) => {
    if (busyScheduleIdsRef.current.has(scheduleId)) return;
    busyScheduleIdsRef.current.add(scheduleId);
    setBusyScheduleIds(new Set(busyScheduleIdsRef.current));
    try {
      await fn();
    } finally {
      busyScheduleIdsRef.current.delete(scheduleId);
      setBusyScheduleIds(new Set(busyScheduleIdsRef.current));
    }
  };

  const busy = busyScheduleIds.has(s.id);
  const isPaused = s.status === 'paused';
  const isExpired = s.status === 'expired';
  const isProjectSchedule = s.source === 'project';
  const timingText = s.manual
    ? t('scheduler.detail.manualTrigger')
    : s.intervalMs ? formatIntervalDuration(s.intervalMs, appI18n.language) : summarizeConfig(cronToConfig(s.cronExpr), t);
  const rules = schedulePrTriggers(s);
  const prText = rules.map(rule => `${rule.url.replace(/^https:\/\/github\.com\//, '').replace('/pull/', '#')
    .replace(/^https:\/\/[^/]+\//, '').replace('/-/merge_requests/', '!')} · ${t(`scheduler.prTrigger.${rule.change}`)}`).join(', ');
  const eventTitle = t(s.webhookTrigger?.source?.preset === 'plugin' ? 'scheduler.webhook.pluginTitle' : 'scheduler.webhook.title');
  const localTimezone = useMemo(
    () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    [],
  );
  const timezoneSuffix =
    !s.manual && s.timezone && s.timezone !== localTimezone ? ` (${s.timezone})` : '';
  const cronTextBase = prText ? (s.manual ? prText : `${timingText} · ${prText}`) : s.webhookTrigger
    ? s.manual ? eventTitle : `${timingText} · ${eventTitle}`
    : timingText;
  const cronText = `${cronTextBase}${timezoneSuffix}`;
  const agentText = s.agentKind === 'acp'
    ? pluginEngineName ?? t('newChat.pluginEngines.genericName')
    : humanizeAgentKind(s.agentKind);
  const dest = describeDestination(s, t);
  const titleText = [
    isRemote && (deviceName || deviceId),
    cronText,
    agentText,
    `${dest.prefix}${dest.workingDir ?? ''}`,
  ]
    .filter(Boolean)
    .join(' · ');

  const handleOpenWorkingDir = useCallback(async () => {
    if (!dest.workingDir) return;
    if (isRemote) {
      try {
        await navigator.clipboard.writeText(dest.workingDir);
        toast.success(t('scheduler.detail.remotePathCopied'));
      } catch {
        toast.error(t('scheduler.detail.remotePathCopyFailed'));
      }
      return;
    }
    try {
      const result = await window.electronAPI.openPath(dest.workingDir);
      if (shouldShowOpenPathError(result)) toast.error(result.error || t('scheduler.detail.openWorkdirFailed'));
    } catch {
      toast.error(t('scheduler.detail.openWorkdirFailed'));
    }
  }, [dest.workingDir, isRemote, t]);

  const nextFireLabel =
    s.status === 'active' && !s.manual ? formatNextRun(s.nextFireAt, Date.now(), t) : null;
  const isScriptMode = s.executionMode === 'script';
  const briefContent = isScriptMode
    ? s.scriptConfig?.command?.trim() ?? ''
    : s.prompt?.trim() ?? '';
  const hasPreRunCheck = Boolean(s.preRunHook?.command?.trim() || s.preRunPlugin?.pluginId);
  const hasBrief = briefContent.length > 0 || hasPreRunCheck;

  const renderRunCard = (r: ScheduleRun) => (
    <RunHistoryCard
      run={r}
      scheduleName={s.name}
      agentKind={resolveRunAgent(r)}
      deviceId={effectiveRunsDeviceId}
      deviceName={effectiveRunsDeviceName}
      deviceOnline={effectiveRunsDeviceOnline}
      highlighted={highlightedRunId === r.id}
      sessionReference={r.sessionId ? sessionReferences.get(r.sessionId) : undefined}
      onDelete={canMutateRenderedRuns ? handleDeleteRun : undefined}
      onRestart={canMutateRenderedRuns ? handleRestartRun : undefined}
    />
  );

  return (
    <section className="flex min-w-0 flex-1 flex-col">
      <header className="flex shrink-0 flex-col gap-2.5 px-6 pt-5 pb-2">
        <div className="flex items-start justify-between gap-4">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex min-w-0 items-center gap-2">
              <h2 className="truncate text-lg font-medium text-[var(--msg-assistant-text)]">
                {s.name}
              </h2>
              {isPaused && (
                <span className="shrink-0 rounded-full bg-[var(--chat-input-chip-bg)] px-2 py-0.5 text-11 font-medium text-[var(--text-tertiary)]">
                  {t('scheduler.cell.subtitlePaused')}
                </span>
              )}
              {isExpired && (
                <span className="shrink-0 rounded-full bg-[var(--chat-input-chip-bg)] px-2 py-0.5 text-11 font-medium text-[var(--text-tertiary)]">
                  {t('scheduler.deadline.expired')}
                </span>
              )}
            </div>
            {localGroupPreview?.state === 'authorized' && localGroupPreview.name && (
              <p className="truncate text-xs text-[var(--text-secondary)]">
                {t('scheduler.groupDeliveryBadge', {
                  name: localGroupPreview.name,
                  sender: localGroupPreview.senderName || 'Cindy',
                })}
              </p>
            )}
            {s.expireAt != null && (
              <ScheduleDeadlineNotice expireAt={s.expireAt} expired={isExpired} />
            )}
            <p className="flex items-center gap-1 truncate text-xs text-[var(--cmd-palette-item-meta)]" title={titleText}>
              {showDeviceInSubtitle && isRemote && (
                <>
                  <span className="inline-flex shrink-0 items-center gap-1 text-[var(--text-secondary)]">
                    <DeviceIcon
                      deviceId={deviceId}
                      platform={devicePlatform}
                      name={deviceName}
                      size={12}
                    />
                    <span className="max-w-[140px] truncate">{deviceName || deviceId}</span>
                  </span>
                  <span aria-hidden>·</span>
                </>
              )}
              <span className="min-w-0 truncate tabular-nums">
                {cronText}
                {nextFireLabel ? ` · ${nextFireLabel}` : ''} · {agentText} ·{' '}
                {dest.workingDir ? (
                  <button
                    type="button"
                    onClick={() => void handleOpenWorkingDir()}
                    title={
                      isRemote
                        ? t('scheduler.detail.copyRemotePathTitle', { path: dest.workingDir })
                        : dest.workingDir
                    }
                    className={cn(
                      'rounded text-[var(--cmd-palette-item-meta)] underline-offset-2 transition-colors',
                      'hover:text-[var(--msg-assistant-text)] hover:underline',
                    )}
                  >
                    {dest.prefix}
                    {dest.workingDir ? projectLabel(dest.workingDir) : null}
                  </button>
                ) : (
                  dest.prefix
                )}
              </span>
            </p>
            {s.status === 'active' && deferral && deferral.count > 0 && (
              <p
                className="truncate text-xs text-[var(--text-secondary)]"
                title={
                  deferral.lastReason
                    ? `${new Date(deferral.firstAt).toLocaleString(appI18n.language)} · ${t(`scheduler.deferral.${deferralReasonKey(deferral.lastReason)}`)}`
                    : new Date(deferral.firstAt).toLocaleString(appI18n.language)
                }
              >
                {t('scheduler.detail.deferredBanner', {
                  count: deferral.count,
                  reason: t(`scheduler.deferral.${deferralReasonKey(deferral.lastReason)}`),
                  since: new Date(deferral.firstAt).toLocaleTimeString(appI18n.language, {
                    hour: '2-digit',
                    minute: '2-digit',
                  }),
                })}
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              compact
              onClick={() => void onRunNow(s)}
              disabled={busy || runNowBusy || actionsDisabledByOffline}
              title={
                actionsDisabledByOffline
                  ? t('scheduler.devicePicker.offlineActionHint')
                  : t('scheduler.button.runNow')
              }
              className="gap-1.5 rounded-full"
            >
              <Play size={12} strokeWidth={2.25} aria-hidden />
              <span>{t('scheduler.button.runNow')}</span>
            </Button>
            {resident && !isRemote && (
              <ResidentRestartButton
                status={residentStatus}
                automationStatus={s.status}
                busy={busy || actionsDisabledByOffline}
                onRestart={() => wrap(s.id, async () => {
                  try {
                    await restartResident();
                  } catch (err) {
                    toast.error(err instanceof Error ? err.message : String(err));
                  }
                })}
              />
            )}
            <button
              type="button"
              onClick={() => onEdit(s)}
              disabled={busy || actionsDisabledByOffline}
              title={
                actionsDisabledByOffline
                  ? t('scheduler.devicePicker.offlineActionHint')
                  : t('scheduler.button.edit')
              }
              className={cn(
                'inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-12 font-medium transition-colors',
                'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--msg-assistant-text)]',
                'disabled:pointer-events-none disabled:opacity-45',
              )}
            >
              <Pencil size={12} strokeWidth={2} aria-hidden />
              <span>{t('scheduler.button.edit')}</span>
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  disabled={busy}
                  aria-label={t('scheduler.detail.moreActionsAria')}
                  className={cn(
                    'inline-flex size-8 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors',
                    'hover:bg-[var(--surface-hover)] hover:text-[var(--msg-assistant-text)]',
                    'data-[state=open]:bg-[var(--surface-hover)] data-[state=open]:text-[var(--msg-assistant-text)]',
                    'disabled:pointer-events-none disabled:opacity-45',
                  )}
                >
                  <MoreHorizontal size={15} strokeWidth={2} aria-hidden />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" sideOffset={6} className="min-w-[180px]">
                <DropdownMenuItem
                  disabled={isExpired || actionsDisabledByOffline}
                  onSelect={() => void wrap(s.id, () => onTogglePause(s))}
                >
                  {isPaused ? (
                    <Play size={13} strokeWidth={2} className="mr-2" aria-hidden />
                  ) : (
                    <Pause size={13} strokeWidth={2} className="mr-2" aria-hidden />
                  )}
                  {isPaused ? t('scheduler.button.enable') : t('scheduler.button.disable')}
                </DropdownMenuItem>
                {onDuplicate && (
                  <DropdownMenuItem onSelect={() => void onDuplicate(s)}>
                    <Copy size={13} strokeWidth={2} className="mr-2" aria-hidden />
                    {t('scheduler.cell.menu.duplicate')}
                  </DropdownMenuItem>
                )}
                {!isProjectSchedule && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="danger"
                      disabled={actionsDisabledByOffline}
                      onSelect={() => void wrap(s.id, () => onDelete(s))}
                    >
                      <Trash2 size={13} strokeWidth={2} className="mr-2" aria-hidden />
                      {t('scheduler.button.delete')}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {hasBrief && (
          <div className="overflow-hidden rounded-lg bg-[var(--chat-input-chip-bg)]/60">
            <button
              type="button"
              aria-expanded={briefOpen}
              onClick={() => setBriefOpen((open) => !open)}
              className={cn(
                'flex w-full items-center gap-2 px-3 py-2 text-left transition-colors',
                'hover:bg-[var(--surface-hover)]',
              )}
            >
              <span className="shrink-0 text-11 font-medium text-[var(--text-tertiary)]">
                {isScriptMode
                  ? t('scheduler.detail.brief.scriptLabel')
                  : t('scheduler.detail.brief.promptLabel')}
              </span>
              {!briefOpen ? (
                <span
                  title={briefContent || undefined}
                  className="min-w-0 flex-1 truncate text-12 text-[var(--text-secondary)]"
                >
                  {briefContent || t('scheduler.detail.brief.precheckOnly')}
                </span>
              ) : (
                <span className="min-w-0 flex-1" aria-hidden />
              )}
              {hasPreRunCheck && (
                <span className="inline-flex shrink-0 items-center gap-1 text-11 text-[var(--text-tertiary)]">
                  <Terminal size={11} strokeWidth={2} aria-hidden />
                  <span>{t('scheduler.detail.brief.hasPrecheck')}</span>
                </span>
              )}
              <ChevronDown
                size={13}
                className={cn(
                  'shrink-0 text-[var(--text-tertiary)] transition-transform duration-[var(--motion-fast)]',
                  briefOpen && 'rotate-180',
                )}
                aria-hidden
              />
            </button>
            {briefOpen && (
              <div className="flex flex-col gap-2.5 border-t border-[var(--cmd-palette-border)] px-3 py-2.5 text-12">
                {briefContent && (
                  <p
                    className={cn(
                      'max-h-48 overflow-y-auto whitespace-pre-wrap break-words leading-relaxed text-[var(--msg-assistant-text)]',
                      isScriptMode && 'font-mono text-11',
                    )}
                  >
                    {briefContent}
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-dashed border-[var(--cmd-palette-border)] pt-2 text-11 text-[var(--text-tertiary)]">
                  {s.model && (
                    <span>
                      {t('scheduler.detail.brief.modelLabel')}{' '}
                      <span className="font-medium text-[var(--text-secondary)]">{s.model}</span>
                    </span>
                  )}
                  {s.preRunHook?.command?.trim() && (
                    <span className="inline-flex min-w-0 max-w-full items-center gap-1">
                      <span>{t('scheduler.detail.brief.precheckCommandLabel')}</span>
                      <code className="truncate rounded bg-[var(--surface-elevated)] px-1.5 py-0.5 font-mono text-[var(--text-secondary)]">
                        {s.preRunHook.command.trim()}
                      </code>
                    </span>
                  )}
                  {dest.workingDir && (
                    <span className="inline-flex min-w-0 max-w-full items-center gap-1">
                      <span>{t('scheduler.detail.brief.workdirLabel')}</span>
                      <code className="truncate rounded bg-[var(--surface-elevated)] px-1.5 py-0.5 font-mono text-[var(--text-secondary)]">
                        {dest.workingDir}
                      </code>
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {actionsDisabledByOffline && (
          <div className="rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-2 text-12 text-[var(--text-secondary)]">
            {t('scheduler.detail.deviceOfflineBanner', { device: deviceName || deviceId })}
          </div>
        )}
        {feishu?.id === s.id && feishu.state !== 'authorized' && (
          <div className="text-sm text-[var(--text-secondary)]">
            {grantButton ?? t('scheduler.feishuUnavailable')}
          </div>
        )}
        {localGroupPreview?.state !== 'authorized' && (pendingGroupRun || s.groupDelivery || localGroupPreview?.state === 'confirm' || localGroupPreview?.state === 'unavailable') && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-[var(--text-secondary)]">
            {pendingGroupRun && <span>{t('scheduler.groupRunHistory')}</span>}
            {isRemote
              ? <span>{t('scheduler.groupConfirmOnDevice', { device: deviceName || deviceId })}</span>
              : groupGrantButton ?? ((localGroupPreview || typeof groupDeliveryApi !== 'function') && <>
                <span>{localGroupPreview?.reason && t(`scheduler.groupDelivery.${localGroupPreview.reason}`)} {t('scheduler.groupUnavailable')}</span>
                {typeof groupDeliveryApi === 'function' && <Button type="button" variant="secondary" size="sm" disabled={groupDeliveryBusy} onClick={() => retryGroupPreview(attempt => attempt + 1)}>
                  {t('scheduler.devicePicker.retry')}
                </Button>}
              </>)}
          </div>
        )}
      </header>

      <div ref={runsScrollRef} className="min-h-0 flex-1 overflow-y-auto px-6 pb-6">
        {resident && (
          <ResidentExecutorPanel
            scheduleId={s.id}
            status={residentStatus}
            logsAvailable={!isRemote}
            refreshKey={residentStatus
              ? `${residentStatus.startedAt ?? ''}:${residentStatus.restartCount}`
              : ''}
          />
        )}
        {rules.some(rule => isGithubPrTriggerUrl(rule.url)) && connectionSetupVisible && <GithubAppCard automation timedPrCheck={!s.manual}
          repositories={rules.filter(rule => isGithubPrTriggerUrl(rule.url)).map(rule => rule.url.split('/').slice(3, 5).join('/'))} />}
        {s.webhookTrigger && (
          <WebhookTriggerPanel
            key={currentItemKey}
            schedule={s}
            deviceId={deviceId}
            deviceOnline={deviceOnline}
            connectionSetupVisible={connectionSetupVisible}
          />
        )}

        {hasLoaded && (
          <div className="flex flex-wrap items-center justify-between gap-3 pb-3 pt-4">
            <div className="flex min-w-0 items-center gap-3">
              <span className="shrink-0 text-13 font-medium tabular-nums text-[var(--text-primary)]">
                {t('scheduler.detail.recentRuns', { count: runs.length })}
              </span>
              {isCurrent && sparkRuns.length > 0 && (
                <div
                  className="flex items-center gap-[3px]"
                  role="group"
                  aria-label={t('scheduler.runs.sparkbarAria')}
                >
                  {sparkRuns.map((run) => {
                    const statusLabel = t(`scheduler.runs.status.${run.status}`);
                    const duration = formatDuration(run.firedAt, run.finishedAt);
                    const tip = `${formatShortTime(run.firedAt, appI18n.language)} · ${statusLabel} · ${duration}`;
                    const barColor =
                      run.status === 'success'
                        ? 'bg-[var(--card-status-done)]'
                        : isFailureRunStatus(run.status)
                          ? 'bg-[var(--card-status-error)]'
                          : run.status === 'running'
                            ? 'bg-[var(--status-bar-accent)]'
                            : 'bg-[var(--text-tertiary)]/35';
                    return (
                      <button
                        key={run.id}
                        type="button"
                        title={tip}
                        aria-label={tip}
                        onMouseEnter={() => setSparkHoverTip(tip)}
                        onMouseLeave={() => setSparkHoverTip('')}
                        onFocus={() => setSparkHoverTip(tip)}
                        onBlur={() => setSparkHoverTip('')}
                        onClick={() => jumpToRun(run.id)}
                        className={cn(
                          'h-3.5 w-[5px] rounded-full transition-opacity hover:opacity-75',
                          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                          barColor,
                        )}
                      />
                    );
                  })}
                  {sparkHoverTip && (
                    <span className="ml-1.5 truncate text-11 tabular-nums text-[var(--text-tertiary)]">
                      {sparkHoverTip}
                    </span>
                  )}
                </div>
              )}
            </div>
            {isCurrent && runs.length > 0 && (
              <div
                role="tablist"
                aria-label={t('scheduler.runs.filterAria')}
                className="flex shrink-0 items-center gap-3.5"
              >
                {(
                  [
                    { id: 'all', label: t('scheduler.runs.filter.all') },
                    {
                      id: 'actionable',
                      label:
                        actionableRunCount > 0
                          ? t('scheduler.runs.filter.actionableCount', {
                              count: actionableRunCount,
                            })
                          : t('scheduler.runs.filter.actionable'),
                    },
                    {
                      id: 'failed',
                      label:
                        failedRunCount > 0
                          ? t('scheduler.runs.filter.failedCount', { count: failedRunCount })
                          : t('scheduler.runs.filter.failed'),
                    },
                  ] as const
                ).map((tab) => {
                  const active = runFilter === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => setRunFilter(tab.id)}
                      className={cn(
                        'text-12 font-medium tabular-nums transition-colors',
                        active
                          ? 'text-[var(--msg-assistant-text)] underline decoration-[1.5px] underline-offset-[5px]'
                          : 'text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]',
                      )}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            )}
            {(runSummary.length > 0 || actionableRunCount >= HIGH_ROUND_WARNING_THRESHOLD) && (
              <div className="flex w-full flex-wrap items-baseline gap-x-2 text-11 tabular-nums text-[var(--text-secondary)]">
                {runSummary.length > 0 && <span>{runSummary.join(' · ')}</span>}
                {actionableRunCount >= HIGH_ROUND_WARNING_THRESHOLD && (
                  <span className="font-medium text-[var(--warning-fg)]">
                    {t('scheduler.detail.highRoundsNotice', { count: actionableRunCount })}
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        {hasLoaded &&
          (isCurrent && error ? (
            <p className="text-xs text-[var(--cmd-palette-item-meta)]">
              {t('scheduler.detail.runsLoadFailed', { error })}
            </p>
          ) : isCurrent && runs.length === 0 && s.webhookTrigger ? (
            <p className="pb-4 text-12 leading-relaxed text-[var(--text-secondary)]">{t('scheduler.webhook.noRunsHint')}</p>
          ) : isCurrent && runs.length === 0 ? (
            <div className="flex h-full items-center justify-center">
              <div className="flex flex-col items-center gap-2 py-12 text-center">
                <History
                  size={28}
                  strokeWidth={1.5}
                  className="text-[var(--settings-section-desc)]"
                />
                <p className="text-sm text-[var(--cmd-palette-item-meta)]">
                  {t('scheduler.detail.noRunsHeading')}
                </p>
                <p className="max-w-[260px] text-xs text-[var(--settings-section-desc)]">
                  {t('scheduler.detail.noRunsHint')}
                </p>
              </div>
            </div>
          ) : runs.length > 0 && displayEntries.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-10 text-center text-12 text-[var(--text-tertiary)]">
              <span>{t('scheduler.runs.filterEmpty')}</span>
              <button
                type="button"
                onClick={() => setRunFilter('all')}
                className="rounded px-2 py-0.5 text-11 text-[var(--text-secondary)] underline-offset-2 hover:text-[var(--msg-assistant-text)] hover:underline"
              >
                {t('scheduler.runs.filter.showAll')}
              </button>
            </div>
          ) : runs.length > 0 ? (
            <ul className="flex flex-col gap-2.5">
              {displayEntries.map((entry) => {
                if (entry.kind === 'run') {
                  return <li key={entry.key}>{renderRunCard(entry.run)}</li>;
                }

                if (entry.kind === 'skipped-group') {
                  const isExpanded = expandedSkippedKeys.has(entry.key);
                  const oldest = entry.runs[entry.runs.length - 1]!;
                  const newest = entry.runs[0]!;
                  const startStr = formatShortTime(oldest.firedAt, appI18n.language);
                  const endStr = formatShortTime(newest.firedAt, appI18n.language);
                  return (
                    <li key={entry.key}>
                      <section className="flex flex-col gap-2">
                        <button
                          type="button"
                          aria-expanded={isExpanded}
                          onClick={() => toggleSkippedGroup(entry.key)}
                          className={cn(
                            'flex w-full items-center justify-between gap-3 rounded-lg border border-dashed',
                            'border-[var(--border-default)] bg-[var(--chat-input-chip-bg)]/50 px-3.5 py-2 text-left text-12',
                            'text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--msg-assistant-text)]',
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <SkipForward
                              size={12}
                              strokeWidth={2}
                              className="shrink-0 text-[var(--text-tertiary)]"
                              aria-hidden
                            />
                            <span className="truncate tabular-nums">
                              {t('scheduler.runs.skippedGroupSummary', {
                                count: entry.runs.length,
                                start: startStr,
                                end: endStr,
                              })}
                            </span>
                          </span>
                          <span className="inline-flex shrink-0 items-center gap-1 text-11 text-[var(--text-tertiary)]">
                            <span>
                              {isExpanded
                                ? t('scheduler.runs.collapseSkippedGroup')
                                : t('scheduler.runs.expandSkippedGroup')}
                            </span>
                            <ChevronDown
                              size={12}
                              className={cn(
                                'transition-transform duration-[var(--motion-fast)]',
                                isExpanded && 'rotate-180',
                              )}
                              aria-hidden
                            />
                          </span>
                        </button>
                        {isExpanded && (
                          <ul className="ml-2.5 flex flex-col gap-2 border-l border-[var(--cmd-palette-border)] pl-3">
                            {entry.runs.map((r) => (
                              <li key={r.id}>{renderRunCard(r)}</li>
                            ))}
                          </ul>
                        )}
                      </section>
                    </li>
                  );
                }

                const isCurrentSession = entry.sessionId === currentPersistentSessionId;
                const isExpanded = expandedSessionIds.has(entry.sessionId);
                const visibleRuns = isExpanded
                  ? entry.runs
                  : isCurrentSession
                    ? entry.runs.slice(0, PERSISTENT_SESSION_PREVIEW_LIMIT)
                    : [];
                const hiddenCount = entry.runs.length - visibleRuns.length;
                const canToggle = !isCurrentSession || entry.runs.length > PERSISTENT_SESSION_PREVIEW_LIMIT;
                const toggleLabel = isExpanded
                  ? t('scheduler.runs.collapseSessionRuns')
                  : isCurrentSession
                    ? t('scheduler.runs.expandRemainingRuns', { count: hiddenCount })
                    : t('scheduler.runs.expandSessionRuns', { count: entry.runs.length });

                return (
                  <li key={entry.key}>
                    <section className="flex flex-col gap-3">
                      <button
                        type="button"
                        onClick={() => toggleSessionGroup(entry.sessionId)}
                        disabled={!canToggle}
                        aria-expanded={isExpanded || (isCurrentSession && hiddenCount === 0)}
                        className={cn(
                          'flex w-full items-center justify-between gap-3 rounded-xl border border-[var(--cmd-palette-border)]',
                          'bg-[hsl(var(--content-area))] px-4 py-2.5 text-left',
                          'text-xs text-[var(--cmd-palette-item-meta)]',
                          'enabled:hover:text-[var(--msg-assistant-text)]',
                          'disabled:cursor-default',
                        )}
                      >
                        <span className="truncate font-medium text-[var(--msg-assistant-text)]">
                          {t('scheduler.runs.persistentSessionGroup', {
                            session: entry.sessionId.slice(0, 8),
                            count: entry.runs.length,
                          })}
                        </span>
                        {canToggle && (
                          <span className="inline-flex shrink-0 items-center gap-1.5">
                            {toggleLabel}
                            <ChevronDown
                              size={14}
                              className={cn('transition-transform', isExpanded && 'rotate-180')}
                              aria-hidden
                            />
                          </span>
                        )}
                      </button>
                      {visibleRuns.length > 0 && (
                        <ul className="ml-3 flex flex-col gap-2.5 border-l border-[var(--cmd-palette-border)] pl-3">
                          {visibleRuns.map((r) => (
                            <li key={r.id}>{renderRunCard(r)}</li>
                          ))}
                        </ul>
                      )}
                    </section>
                  </li>
                );
              })}
            </ul>
          ) : null)}
      </div>
    </section>
  );
}
