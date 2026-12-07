import { GithubAppCard } from '@/features/cc-agent/GithubAppCard';
import { schedulePrTriggers, isGithubPrTriggerUrl } from '@cindy/maker-scheduler/pr-trigger';
import { Button } from '@/components/ui/button';
import { shouldShowOpenPathError } from '../../../../shared/openPathResult';
/**
 * RunHistoryPane — 右侧执行历史面板
 * ---------------------------------------------------------------------------
 * 右侧执行历史面板的视觉规格：
 *   - Pane header: 任务名 + 副行 'cron · agent · destination' + [Run now pill] + [Edit]
 *   - 'RECENT RUNS · count' 小灰标签
 *   - 滚动 run 卡片列表（最多 50 条）
 *
 * 设计稿没画 pause/delete 入口，但功能不能丢 ——
 * 在 [Edit] 旁边加一个 [⋯] 溢出菜单收纳这些动作（最小偏离设计的折中方案）。
 *
 * useRuns(s.id) 在切任务时**不清空**旧 runs，新数据落地再原子替换 ——
 * 父级也不再用 key={s.id} 强制 remount，避免空白帧闪烁。
 * 用 runsScheduleId === s.id 区分"展示的是当前任务的数据"还是"过渡期的旧数据"，
 * 只有匹配时才允许走 empty / error 分支（否则就是旧数据，自然继续显示）。
 */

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

import { RunHistoryCard } from './RunHistoryCard';
import { WebhookTriggerPanel } from './WebhookTriggerPanel';
import { DeviceIcon } from '@/features/remote-device/DeviceIcon';
import {
  deleteScheduleRunOnDevice,
  runNowScheduleOnDevice,
  scheduleItemKey,
} from '../lib/schedulerTransport';
import appI18n from 'i18next';

const PERSISTENT_SESSION_PREVIEW_LIMIT = 3;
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
  /** null/undefined = 本机；非空 = 远程被控设备 ID。 */
  deviceId?: string | null;
  deviceName?: string | null;
  deviceOnline?: boolean;
  devicePlatform?: string | null;
  /** 仅在「全部设备」聚合视图下传 true，在副标题展示设备归属，单设备下不重复。 */
  showDeviceInSubtitle?: boolean;
  onRunNow: (s: Schedule) => void | Promise<void>;
  onTogglePause: (s: Schedule) => void | Promise<void>;
  onEdit: (s: Schedule) => void;
  onDuplicate?: (s: Schedule) => void | Promise<void>;
  onDelete: (s: Schedule) => void | Promise<void>;
  /**
   * 页面级 runNow busy 守卫（由 SchedulerPage 传入）。
   * true 表示同一 schedule 已在 TaskListCell 行按钮处触发了 runNow 且 IPC 未回执，
   * 此时 detail pane 的 Run Now 按钮也应禁用，防止双发。
   */
  runNowBusy?: boolean;
  /** The editor owns connection setup while its modal covers this pane. */
  connectionSetupVisible?: boolean;
  /** 本调度当前连续顺延时的运行期状态。 */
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
  // 插件引擎自动任务按引擎自己的名字显示(插件停用后用通用名称；另一台电脑时从该电脑目录读取)。
  const pluginEngineIdentity = usePluginEngineIdentity(
    s.agentKind === 'acp' ? s.providerId : null,
    (s.modelAgentDeviceId || s.agentDeviceId || deviceId) || undefined,
  );
  const pluginEngineName = s.agentKind === 'acp' ? pluginEngineIdentity.name : undefined;
  const projectLabel = useProjectLabel();
  // 展示策略（避免切任务闪烁）：
  // - hasLoaded=false（应用启动后第一次都没拉过）→ 整块 run 区域不挂载
  // - hasLoaded=true 但 runsItemKey !== currentKey → 切任务过渡期，runs 还是上一个
  //   schedule 的数据，照常展示（含 RECENT RUNS 计数和卡片），等新数据原子替换
  // - runsItemKey === currentKey → 已经是当前任务的真数据，可以走 error / empty 分支
  const currentItemKey = scheduleItemKey(deviceId, s.id);
  const { runs, runsDeviceId, runsItemKey, hasLoaded, error } = useRuns(
    actionsDisabledByOffline ? null : s.id,
    50,
    deviceId,
  );
  const isCurrent = runsItemKey === currentItemKey;
  // 跨设备切换任务过渡期（!isCurrent）仍保留上一条任务的 runs，
  // 所有会话解析与卡片操作必须继续绑定到旧 runs 实际归属的 runsDeviceId，绝不能误发给新设备。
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
  const [confirmingGroup, setConfirmingGroup] = useState(false);
  const groupDeliveryApi = window.electronAPI?.maker?.schedule?.groupDelivery;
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
    if (isRemote || (!s.targetSessionId && !s.groupDelivery) || !groupDeliveryApi) { setCindyGroup(null); return; }
    let generation = 0;
    const refresh = () => {
      const request = ++generation;
      void groupDeliveryApi(s.id)
        .then(view => { if (request === generation) setCindyGroup(view && { ...view, id: s.id }); })
        .catch(() => { if (request === generation) setCindyGroup(null); });
    };
    refresh();
    return () => { generation++; };
  }, [isRemote, s.id, s.targetSessionId, s.groupDelivery, s.updatedAt, groupDeliveryApi]);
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
    cindyGroup?.id === s.id &&
    cindyGroup.state === 'confirm' &&
    cindyGroup.name &&
    cindyGroup.token ? (
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="h-auto max-w-full whitespace-normal py-1.5 text-left leading-snug"
        disabled={confirmingGroup}
        onClick={async () => {
          setConfirmingGroup(true);
          try {
            const updated = await groupDeliveryApi(s.id, cindyGroup.token);
            setCindyGroup(updated && { ...updated, id: s.id });
          } catch {
            toast.error(t('scheduler.groupConfirmChanged'));
          } finally {
            setConfirmingGroup(false);
          }
        }}
      >
        {t('scheduler.groupConfirm', { name: cindyGroup.name })}
      </Button>
    ) : null;
  const { confirm } = useConfirmDialog();

  // 历史 cell 上的 agent icon 应反映"这次 run 实际用的 agent"，而不是 schedule 当前选的。
  // ScheduleRun 没存 agentKind，但每条 run 关联一个 session（run.sessionId），
  // session 上有 agentKind。这里拉 'all' 桶（含 archived）建 sessionId → AgentKind 映射，
  // session 已被删 / 桶未加载完 时 fallback 到 schedule 当前 agentKind。
  // Session.agentKind 是 'cc'|'codex'，scheduler 侧是 'claude-code'|'codex'，需要映射。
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
      // 切任务过渡期（runs 仍属上一条任务）禁止基于旧 runs 做定位跳转。
      if (!isCurrent) return;
      setRunFilter('all');
      // 如果目标 run 落在某个折叠的跳过分组或持久会话分组内，先展开它。
      const allGrouped = foldConsecutiveSkippedEntries(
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
    // 面板把每条 run 的成败状态展示给用户,done / awaiting 算已读。
    // 但**不清 error**(passive,store 对 error 免疫):看到"这次 run 失败了"不等于
    // 处置了会话里那条报错横幅 —— 红点跟随告警是否被处理,不跟随是否被看到
    // (2026-07 统一)。run 自身的未读由 read_at 落库单独收敛,不受影响;要批量
    // 消掉会话告警走自动化分组的「全部标为已读」(它会真正 dismiss 横幅)。
    clearSessionAttentionMany(sessionIds);
  }, [isCurrent, runs]);

  // 删单条 run：二次确认 → IPC → 'changed' 事件触发 useRuns refresh，UI 自动同步。
  // running 状态在 RunHistoryCard 已禁用按钮，这里不重复防御。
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

  // Restart 单条 run：仅对"sessionId 为空 + interrupted/aborted"的 run 可用
  // （由 RunHistoryCard 内部判定后才回调）。语义上不是恢复旧 run，而是在父
  // schedule 上 force-fire 一次新 run；旧的 interrupted 行不动，让用户保留
  // 失败的现场记录。
  const handleRestartRun = useCallback(
    (run: ScheduleRun) => {
      if (run.scheduleId !== s.id) return;
      // runNowBusy 为 true 表示 Run Now 派发窗口尚未完成，阻止 Restart 双发
      if (runNowBusy || actionsDisabledByOffline) return;
      void wrap(run.scheduleId, async () => {
        try {
          await runNowScheduleOnDevice(deviceId, s.id);
          toast.success(t('scheduler.toast.restarted'));
        } catch (e) {
          // The restart may already be accepted; the run record decides whether
          // it failed, so a cut-off call is reported as unknown.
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
  // 用 summarizeConfig 复用创建对话框那套语义化摘要（"Daily at 09:00" / "Hourly" / "Weekly on Mon, Wed at 14:30" ...），
  // 跟 chip 文案 100% 对齐；不再用 cronToHuman 的 "At 09:00" 风格。
  // manual schedule 不参与 cron，cron 字段是占位 → header 显示 "Manual trigger"。
  const timingText = s.manual
    ? t('scheduler.detail.manualTrigger')
    : s.intervalMs ? formatIntervalDuration(s.intervalMs, appI18n.language) : summarizeConfig(cronToConfig(s.cronExpr), t);
  const rules = schedulePrTriggers(s);
  // GitHub PR: owner/repo#N; GitLab MR: group/project!N.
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
  // title 兜底显示完整路径，悬浮即可看到 — basename 视觉简洁，hover/title 看全量
  const titleText = [
    isRemote && (deviceName || deviceId),
    cronText,
    agentText,
    `${dest.prefix}${dest.workingDir ?? ''}`,
  ]
    .filter(Boolean)
    .join(' · ');

  // 本机点击 workingDir → 系统文件管理器打开；远程任务改为复制路径，避免误在本机打开。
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

  return (
    <section className="flex min-w-0 flex-1 flex-col">
      {/* Pane header */}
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
            {cindyGroup?.id === s.id && cindyGroup.state === 'authorized' && cindyGroup.name && (
              <p className="truncate text-xs text-[var(--text-secondary)]">
                {t('scheduler.groupDeliveryBadge', {
                  name: cindyGroup.name,
                  sender: cindyGroup.senderName || 'Cindy',
                })}
              </p>
            )}
            {s.expireAt != null && (
              <p className="text-xs text-[var(--text-secondary)]">
                {t('scheduler.deadline.label')} · {new Date(s.expireAt).toLocaleString(appI18n.language)} · {Intl.DateTimeFormat().resolvedOptions().timeZone}
                {isExpired && s.expireAt <= Date.now() && <> · {t('scheduler.deadline.expired')}</>}
              </p>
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
                      // 无框文字按钮：圆角只塑形键盘焦点环（DESIGN.md §5 登记）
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
          {/* 克制分层动作区：[▷ 立即运行] + [编辑] + [⋯]（暂停/启用、复制到其他设备、删除） */}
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

        {/* 轻量可折叠任务指令摘要条：默认单行，无需点开编辑弹窗即可了解指令与前置检查 */}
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
              <span className="min-w-0 flex-1 truncate text-12 text-[var(--text-secondary)]">
                {briefContent || t('scheduler.detail.brief.precheckOnly')}
              </span>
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
        {cindyGroup?.id === s.id && cindyGroup.state !== 'authorized' && (
          <div className="text-sm text-[var(--text-secondary)]">
            {groupGrantButton ?? t('scheduler.groupUnavailable')}
          </div>
        )}
      </header>

      {/* 连接引导与执行结果一起滚动，较小窗口仍能看完密钥和测试步骤。 */}
      <div ref={runsScrollRef} className="min-h-0 flex-1 overflow-y-auto px-6 pb-6">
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
                            : 'bg-[var(--border-strong)]';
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
          </div>
        )}

      {/* Run list 容器：始终挂载占位（保持滚动区高度），内容仅在 hasLoaded 后渲染 */}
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
            // isCurrent=false 时这里仍渲染上一条 schedule 的 runs，等新数据到达原子替换。
            // resolveRunAgent 用 sessionAgentMap fallback 当前 schedule.agentKind，过渡期
            // 短暂不一致可忽略；新数据落地后立刻矫正。
            <ul className="flex flex-col gap-2.5">
              {displayEntries.map((entry) => {
                if (entry.kind === 'run') {
                  const r = entry.run;
                  return (
                    <li key={entry.key}>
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
                    </li>
                  );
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
                            'border-[var(--border-strong)] bg-[var(--chat-input-chip-bg)]/50 px-3.5 py-2 text-left text-12',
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
                              <li key={r.id}>
                                <RunHistoryCard
                                  run={r}
                                  scheduleName={s.name}
                                  agentKind={resolveRunAgent(r)}
                                  deviceId={effectiveRunsDeviceId}
                                  deviceName={effectiveRunsDeviceName}
                                  deviceOnline={effectiveRunsDeviceOnline}
                                  highlighted={highlightedRunId === r.id}
                                  sessionReference={
                                    r.sessionId ? sessionReferences.get(r.sessionId) : undefined
                                  }
                                  onDelete={canMutateRenderedRuns ? handleDeleteRun : undefined}
                                  onRestart={canMutateRenderedRuns ? handleRestartRun : undefined}
                                />
                              </li>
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
                            <li key={r.id}>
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
                            </li>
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
