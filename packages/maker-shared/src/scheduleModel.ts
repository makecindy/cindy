import type {
  RemoteSchedule,
  RemoteScheduleRun,
  RemoteScheduleRunStatus,
  RemoteScheduleStatus,
  RemoteTimestamp,
} from './scheduleTypes';
import {
  formatSubscriptionResetTime,
  isAcpSignInRequiredStartupError,
  isAmbiguousLegacySubscriptionError,
  localizeSubscriptionAccountError,
  parseAgentErrorCode,
  parseSubscriptionResetAtMs,
} from './errorRedaction.js';
import {
  presentationDate,
  presentationText,
  presentationTime,
  type PresentationLocalizer,
} from './presentationLocalization.js';

export interface ScheduleSummary {
  title: string;
  subtitle: string;
  detail: string;
  runSessionDetail: string | null;
  runSessionLabel: string;
  statusLabel: string;
  status: RemoteScheduleStatus;
  unreadCount: number;
}

export interface RunSummary {
  canDelete: boolean;
  canMarkRead: boolean;
  canOpenSession: boolean;
  canRestart: boolean;
  deleteLabel: string | null;
  title: string;
  subtitle: string;
  detail: string | null;
  markReadLabel: string | null;
  meta: string;
  openSessionLabel: string | null;
  restartLabel: string | null;
  sessionDetail: string | null;
  status: RemoteScheduleRunStatus;
  unread: boolean;
}

export interface AutomationOverview {
  activeCount: number;
  pausedCount: number;
  runningRunCount: number;
  totalCount: number;
  unreadRunCount: number;
}

export interface SchedulePauseConfirmation {
  detail: string;
  preview: string;
  title: string;
}

const STATUS_RANK: Record<RemoteScheduleStatus, number> = {
  active: 0,
  expired: 0,
  paused: 1,
};
const LEGACY_SESSION_RUN_ID_PREFIX = 'legacy-session:';

export function normalizeScheduleList(value: unknown): RemoteSchedule[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isRecord)
    .map((item) => {
      const id = readString(item, 'id');
      if (!id) return null;
      return {
        ...item,
        id,
        name: readString(item, 'name') ?? id,
        status: normalizeScheduleStatus(item.status),
      } as RemoteSchedule;
    })
    .filter((item): item is RemoteSchedule => !!item);
}

export function normalizeScheduleRuns(value: unknown): RemoteScheduleRun[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isRecord)
    .map((item) => {
      const id = readString(item, 'id');
      const scheduleId = readString(item, 'scheduleId');
      if (!id || !scheduleId) return null;
      return {
        ...item,
        id,
        scheduleId,
        status: normalizeRunStatus(item.status),
      } as RemoteScheduleRun;
    })
    .filter((item): item is RemoteScheduleRun => !!item);
}

export function sortSchedulesForMobile(list: readonly RemoteSchedule[]): RemoteSchedule[] {
  return [...list].sort((a, b) => {
    const rank = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (rank !== 0) return rank;
    const last = toMillis(b.lastFiredAt) - toMillis(a.lastFiredAt);
    if (last !== 0) return last;
    return toMillis(b.updatedAt) - toMillis(a.updatedAt);
  });
}

export function displayRunsForMobile(list: readonly RemoteScheduleRun[]): RemoteScheduleRun[] {
  const seenSessionIds = new Set<string>();
  const sorted = [...list].sort((a, b) => toMillis(b.firedAt) - toMillis(a.firedAt));
  const out: RemoteScheduleRun[] = [];
  for (const run of sorted) {
    if (!run.sessionId) {
      out.push(run);
      continue;
    }
    if (seenSessionIds.has(run.sessionId)) continue;
    seenSessionIds.add(run.sessionId);
    out.push(run);
  }
  return out;
}

export function countUnreadRuns(list: readonly RemoteScheduleRun[], now = Date.now()): number {
  const activeFailures = activeScheduleFailures(list);
  return list.filter((run) => isUnreadRun(run, now)
    && (run.status === 'success' || activeFailures.has(run.id))).length;
}

export function summarizeAutomationOverview(
  schedules: readonly RemoteSchedule[],
  runsBySchedule: ReadonlyMap<string, readonly RemoteScheduleRun[]>,
  now = Date.now(),
): AutomationOverview {
  let activeCount = 0;
  let pausedCount = 0;
  let runningRunCount = 0;
  let unreadRunCount = 0;
  for (const schedule of schedules) {
    if (schedule.status === 'active') activeCount += 1;
    if (schedule.status === 'paused') pausedCount += 1;
    const runs = runsBySchedule.get(schedule.id) ?? [];
    runningRunCount += runs.filter((run) => run.status === 'running').length;
    unreadRunCount += countUnreadRuns(runs, now);
  }
  return {
    activeCount,
    pausedCount,
    runningRunCount,
    totalCount: schedules.length,
    unreadRunCount,
  };
}

export function summarizeSchedule(
  schedule: RemoteSchedule,
  runs: readonly RemoteScheduleRun[] = [],
  now = Date.now(),
  localizer?: PresentationLocalizer,
): ScheduleSummary {
  const lastText = formatLastRun(schedule.lastFiredAt, now, localizer);
  const nextText = schedule.status === 'active'
    ? formatNextRun(schedule.nextFireAt, now, localizer)
    : null;
  let subtitle: string;
  if (schedule.status === 'paused') {
    subtitle = presentationText(localizer, 'devices.automations.presentation.schedule.paused', '已暂停');
  } else if (schedule.manual) {
    subtitle = lastText
      ?? presentationText(localizer, 'devices.automations.presentation.schedule.manual', '手动触发');
  } else if (schedule.recurring === false) {
    subtitle = lastText
      ?? presentationText(localizer, 'devices.automations.presentation.schedule.once', '单次任务');
  } else if (lastText && nextText) {
    subtitle = `${lastText} · ${nextText}`;
  } else {
    subtitle = lastText
      ?? nextText
      ?? presentationText(localizer, 'devices.automations.presentation.schedule.waitingFirstRun', '等待首次执行');
  }

  return {
    title: schedule.name || schedule.id,
    subtitle,
    detail: [
      describeScheduleTiming(schedule, localizer),
      describeRunSessionLabel(schedule, localizer),
      humanizeAgentKind(schedule.agentKind, localizer),
      describeDestination(schedule, localizer),
    ].filter(Boolean).join(' · '),
    runSessionDetail: describeRunSessionDetail(schedule, localizer),
    runSessionLabel: describeRunSessionLabel(schedule, localizer),
    status: schedule.status,
    statusLabel: scheduleStatusLabel(schedule.status, localizer),
    unreadCount: countUnreadRuns(runs, now),
  };
}

export function summarizeRun(
  run: RemoteScheduleRun,
  now = Date.now(),
  localizer?: PresentationLocalizer,
): RunSummary {
  const fired = formatTimestamp(run.firedAt, localizer);
  const finished = run.finishedAt ? formatTimestamp(run.finishedAt, localizer) : null;
  const subtitle = finished ? `${fired} - ${finished}` : fired;
  const error = run.errorMsg?.trim();
  const result = run.resultText?.trim();
  const sessionDetail = run.sessionId?.trim()
    ? presentationText(localizer, 'devices.automations.presentation.run.session', `任务 ${shortSessionId(run.sessionId)}`, {
        id: shortSessionId(run.sessionId),
      })
    : null;
  const isLegacySessionRun = run.id.startsWith(LEGACY_SESSION_RUN_ID_PREFIX);
  const unread = isUnreadRun(run, now);
  const canDelete = !isLegacySessionRun && run.status !== 'running';
  const canMarkRead = !isLegacySessionRun && unread;
  const canOpenSession = !!sessionDetail;
  const canRestart = !isLegacySessionRun
    && !sessionDetail
    && (run.status === 'interrupted' || run.status === 'aborted');
  return {
    canDelete,
    canMarkRead,
    canOpenSession,
    canRestart,
    deleteLabel: canDelete
      ? presentationText(localizer, 'devices.automations.presentation.run.delete', '删除')
      : null,
    title: runStatusLabel(run.status, localizer),
    subtitle,
    detail: run.status === 'failed' && isScheduleActionExpired(error)
      ? run.failureRecovered
        ? presentationText(localizer, 'session.failedScheduleNotice.actionRecovered', '这次操作的授权已失效。同一自动化后来已成功运行。')
        : presentationText(localizer, 'session.failedScheduleNotice.actionExpired', '这次操作的任务授权已失效。请查看自动化最近一次运行的结果。')
      : run.status === 'failed' && isOneTimeModelRebuildFailure(error)
        ? presentationText(localizer, 'session.failedScheduleNotice.modelRebuildRetry', '指令未发送。请在电脑端打开自动化，选择「立即运行」重试。')
        : run.status === 'failed' && isScheduleModelOverloaded(error)
          ? presentationText(localizer, 'session.failedScheduleNotice.modelOverloaded', '所选模型服务暂时满载，自动运行未能完成。')
          : error || previewText(result) || null,
    markReadLabel: canMarkRead
      ? presentationText(localizer, 'devices.automations.presentation.run.markRead', '已读')
      : null,
    meta: [
      describeRunTiming(run, now, localizer),
      sessionDetail ?? (canRestart
        ? presentationText(localizer, 'devices.automations.presentation.run.canRestart', '可重新执行')
        : presentationText(localizer, 'devices.automations.presentation.run.noSession', '未创建任务')),
    ].filter(Boolean).join(' · '),
    openSessionLabel: sessionDetail
      ? presentationText(localizer, 'devices.automations.presentation.run.open', '打开')
      : null,
    restartLabel: canRestart
      ? presentationText(localizer, 'devices.automations.presentation.run.restart', '重跑')
      : null,
    sessionDetail,
    status: run.status,
    unread,
  };
}

export function normalizeScheduleInflightCount(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.max(0, Math.trunc(numeric));
}

export function buildSchedulePauseConfirmation(
  schedule: Pick<RemoteSchedule, 'id' | 'name'>,
  inflightCount: unknown,
  localizer?: PresentationLocalizer,
): SchedulePauseConfirmation | null {
  const count = normalizeScheduleInflightCount(inflightCount);
  if (count <= 0) return null;
  return {
    title: presentationText(localizer, 'devices.automations.presentation.pause.title', `暂停 ${schedule.name || schedule.id}`, {
      name: schedule.name || schedule.id,
    }),
    detail: presentationText(localizer, 'devices.automations.presentation.pause.detail', `这条自动化当前有 ${count} 次执行正在进行。暂停会立即阻止后续触发,并停止这些正在进行的执行。`, {
      count,
    }),
    preview: presentationText(localizer, 'devices.automations.presentation.pause.preview', `正在执行: ${count} 次`, {
      count,
    }),
  };
}

export function scheduleStatusLabel(
  status: RemoteScheduleStatus,
  localizer?: PresentationLocalizer,
): string {
  const key = `devices.automations.presentation.schedule.status.${status}`;
  switch (status) {
    case 'active':
      return presentationText(localizer, key, '运行中');
    case 'paused':
      return presentationText(localizer, key, '已暂停');
    case 'expired':
      return presentationText(localizer, key, '已完成');
  }
}

export function runStatusLabel(
  status: RemoteScheduleRunStatus,
  localizer?: PresentationLocalizer,
): string {
  const key = `devices.automations.presentation.run.status.${status}`;
  switch (status) {
    case 'running':
      return presentationText(localizer, key, '执行中');
    case 'success':
      return presentationText(localizer, key, '成功');
    case 'failed':
      return presentationText(localizer, key, '失败');
    case 'aborted':
      return presentationText(localizer, key, '已中止');
    case 'interrupted':
      return presentationText(localizer, key, '被中断');
    case 'skipped':
      return presentationText(localizer, key, '已跳过');
  }
}

export function toMillis(value: RemoteTimestamp): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function normalizeScheduleStatus(value: unknown): RemoteScheduleStatus {
  if (value === 'paused' || value === 'expired') return value;
  return 'active';
}

function normalizeRunStatus(value: unknown): RemoteScheduleRunStatus {
  if (
    value === 'running' ||
    value === 'success' ||
    value === 'failed' ||
    value === 'aborted' ||
    value === 'interrupted' ||
    value === 'skipped'
  ) {
    return value;
  }
  return 'failed';
}

function describeScheduleTiming(
  schedule: RemoteSchedule,
  localizer?: PresentationLocalizer,
): string {
  if (schedule.manual) {
    if (schedule.webhookTrigger) {
      return presentationText(localizer, 'devices.automations.presentation.schedule.webhook', 'Webhook 触发');
    }
    return presentationText(localizer, 'devices.automations.presentation.schedule.manual', '手动触发');
  }
  if (typeof schedule.intervalMs === 'number' && schedule.intervalMs > 0) {
    const duration = formatDuration(schedule.intervalMs, localizer);
    return presentationText(localizer, 'devices.automations.presentation.schedule.every', `每 ${duration}`, {
      duration,
    });
  }
  if (schedule.recurring === false) {
    return presentationText(localizer, 'devices.automations.presentation.schedule.once', '单次任务');
  }
  return schedule.cronExpr
    ? `cron ${schedule.cronExpr}`
    : presentationText(localizer, 'devices.automations.presentation.schedule.recurring', '周期任务');
}

function describeDestination(
  schedule: RemoteSchedule,
  localizer?: PresentationLocalizer,
): string {
  if (schedule.workspaceKind === 'dialogue') {
    return presentationText(localizer, 'devices.automations.presentation.schedule.dialogueWorkspace', '对话工作区');
  }
  if (!schedule.workingDir) {
    return presentationText(localizer, 'devices.automations.presentation.schedule.noDirectory', '未设置目录');
  }
  const parts = schedule.workingDir.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? schedule.workingDir;
}

function describeRunSessionLabel(
  schedule: Pick<RemoteSchedule, 'persistentSession' | 'targetSessionId'>,
  localizer?: PresentationLocalizer,
): string {
  if (schedule.persistentSession) {
    return presentationText(localizer, 'devices.automations.presentation.schedule.session.persistent', '持续任务');
  }
  if (schedule.targetSessionId?.trim()) {
    return presentationText(localizer, 'devices.automations.presentation.schedule.session.bound', '绑定任务');
  }
  return presentationText(localizer, 'devices.automations.presentation.schedule.session.fresh', '新任务');
}

function describeRunSessionDetail(
  schedule: Pick<RemoteSchedule, 'persistentSession' | 'targetSessionId'>,
  localizer?: PresentationLocalizer,
): string | null {
  if (schedule.persistentSession && schedule.targetSessionId?.trim()) {
    const id = shortSessionId(schedule.targetSessionId);
    return presentationText(localizer, 'devices.automations.presentation.schedule.session.persistentWithId', `持续任务 ${id}`, {
      id,
    });
  }
  if (schedule.persistentSession) {
    return presentationText(localizer, 'devices.automations.presentation.schedule.session.persistentDetail', '首次触发后持续复用同一任务');
  }
  if (schedule.targetSessionId?.trim()) {
    const id = shortSessionId(schedule.targetSessionId);
    return presentationText(localizer, 'devices.automations.presentation.schedule.session.boundWithId', `绑定到 ${id}`, {
      id,
    });
  }
  return null;
}

function shortSessionId(sessionId: string): string {
  return sessionId.trim().slice(0, 8);
}

function describeRunTiming(
  run: Pick<RemoteScheduleRun, 'firedAt' | 'finishedAt' | 'status'>,
  now: number,
  localizer?: PresentationLocalizer,
): string {
  const firedAt = toMillis(run.firedAt);
  if (!firedAt) {
    return run.status === 'running'
      ? presentationText(localizer, 'devices.automations.presentation.run.status.running', '执行中')
      : presentationText(localizer, 'devices.automations.presentation.run.durationUnknown', '耗时未知');
  }
  if (run.status === 'running') {
    const duration = formatRunDuration(now - firedAt, localizer);
    return presentationText(localizer, 'devices.automations.presentation.run.runningFor', `已运行 ${duration}`, {
      duration,
    });
  }
  const finishedAt = toMillis(run.finishedAt);
  if (!finishedAt) {
    return presentationText(localizer, 'devices.automations.presentation.run.durationUnknown', '耗时未知');
  }
  const duration = formatRunDuration(finishedAt - firedAt, localizer);
  return presentationText(localizer, 'devices.automations.presentation.run.duration', `耗时 ${duration}`, {
    duration,
  });
}

function formatRunDuration(ms: number, localizer?: PresentationLocalizer): string {
  const diff = Math.max(0, ms);
  if (diff < 1000) return `${Math.round(diff)} ms`;
  if (diff < 60_000) {
    const count = (diff / 1000).toFixed(1);
    return presentationText(localizer, 'devices.automations.presentation.duration.seconds', `${count} 秒`, {
      count,
    });
  }
  const minutes = Math.floor(diff / 60_000);
  const seconds = Math.floor((diff % 60_000) / 1000);
  return seconds > 0
    ? presentationText(localizer, 'devices.automations.presentation.duration.minutesSeconds', `${minutes} 分 ${seconds} 秒`, {
        minutes,
        seconds,
      })
    : presentationText(localizer, 'devices.automations.presentation.duration.minutes', `${minutes} 分钟`, {
        count: minutes,
      });
}

function humanizeAgentKind(
  agentKind: RemoteSchedule['agentKind'],
  localizer?: PresentationLocalizer,
): string {
  if (agentKind === 'codex') return 'Codex';
  if (agentKind === 'pi') return 'Pi';
  if (agentKind === 'acp') {
    return presentationText(localizer, 'models.pluginEngines.genericName', '插件引擎');
  }
  return 'Claude';
}

function formatLastRun(
  value: RemoteTimestamp,
  now: number,
  localizer?: PresentationLocalizer,
): string | null {
  const ts = toMillis(value);
  if (!ts) return null;
  const relative = formatRelativePast(ts, now, localizer);
  return presentationText(localizer, 'devices.automations.presentation.schedule.lastRun', `上次 ${relative}`, {
    relative,
  });
}

function formatNextRun(
  value: RemoteTimestamp,
  now: number,
  localizer?: PresentationLocalizer,
): string | null {
  const ts = toMillis(value);
  if (!ts) return null;
  const diff = ts - now;
  if (diff <= 0) {
    return presentationText(localizer, 'devices.automations.presentation.schedule.imminent', '即将执行');
  }
  const duration = formatDuration(diff, localizer);
  return presentationText(localizer, 'devices.automations.presentation.schedule.nextRun', `${duration}后`, {
    duration,
  });
}

function formatRelativePast(
  timestamp: number,
  now: number,
  localizer?: PresentationLocalizer,
): string {
  const diff = Math.max(0, now - timestamp);
  if (diff < 60_000) {
    return presentationText(localizer, 'devices.automations.presentation.relative.justNow', '刚刚');
  }
  if (diff < 3_600_000) {
    const count = Math.floor(diff / 60_000);
    return presentationText(localizer, 'devices.automations.presentation.relative.minutesAgo', `${count} 分钟前`, {
      count,
    });
  }
  if (diff < 86_400_000) {
    const count = Math.floor(diff / 3_600_000);
    return presentationText(localizer, 'devices.automations.presentation.relative.hoursAgo', `${count} 小时前`, {
      count,
    });
  }
  if (diff < 7 * 86_400_000) {
    const count = Math.floor(diff / 86_400_000);
    return presentationText(localizer, 'devices.automations.presentation.relative.daysAgo', `${count} 天前`, {
      count,
    });
  }
  return formatTimestamp(timestamp, localizer);
}

function formatDuration(ms: number, localizer?: PresentationLocalizer): string {
  if (ms < 3_600_000) {
    const count = Math.max(1, Math.round(ms / 60_000));
    return presentationText(localizer, 'devices.automations.presentation.duration.minutes', `${count} 分钟`, {
      count,
    });
  }
  if (ms < 86_400_000) {
    const count = Math.round(ms / 3_600_000);
    return presentationText(localizer, 'devices.automations.presentation.duration.hours', `${count} 小时`, {
      count,
    });
  }
  const count = Math.round(ms / 86_400_000);
  return presentationText(localizer, 'devices.automations.presentation.duration.days', `${count} 天`, {
    count,
  });
}

function formatTimestamp(value: RemoteTimestamp, localizer?: PresentationLocalizer): string {
  const ts = toMillis(value);
  if (!ts) {
    return presentationText(localizer, 'devices.automations.presentation.run.unknownTime', '未知时间');
  }
  const date = new Date(ts);
  if (localizer) return `${presentationDate(localizer, date)} ${presentationTime(localizer, date)}`;
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${month}-${day} ${hour}:${minute}`;
}

export function isFailedScheduleRun(run: { status: string }): boolean {
  return run.status === 'failed' || run.status === 'interrupted';
}

export function isUnreadFailedScheduleRun(run: { status: string; readAt?: unknown }): boolean {
  return !run.readAt && isFailedScheduleRun(run);
}

export function isUnreadScheduleRun(run: { status: string; readAt?: unknown }): boolean {
  return !run.readAt && (run.status === 'success' || isFailedScheduleRun(run));
}

function isUnreadRun(run: RemoteScheduleRun, now = Date.now()): boolean {
  if (!isUnreadScheduleRun(run)) return false;
  const firedAt = toMillis(run.firedAt);
  if (!firedAt || firedAt > now) return false;
  return !toMillis(run.readAt);
}

function previewText(value: string | undefined): string | null {
  if (!value) return null;
  const oneLine = value.replace(/\s+/g, ' ').trim();
  if (!oneLine) return null;
  return oneLine.length > 120 ? `${oneLine.slice(0, 117)}...` : oneLine;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readString(value: Record<string, unknown>, key: string): string | null {
  const raw = value[key];
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

/** Historical failure notices are independent of read receipts. */
export type ScheduleFailureKind = 'precheck' | 'rate-limit' | 'execution';
export interface FailedScheduleRunSnapshot {
  /** Next scheduled fire of this failure's automation, if still active. */
  nextFireAt?: number;
  runId: string;
  firedAt: number;
  finishedAt?: number;
  scheduleId?: string;
  /** Current status of the automation that produced this failure, when known. */
  scheduleStatus?: RemoteScheduleStatus;
  failureKind?: ScheduleFailureKind;
  /** Only set when a stored hook result confirms that the run was blocked before execution. */
  preRunBlocked?: true;
  /** Optional on older hosts; error content is only disclosed on demand. */
  errorMsg?: string;
  /** The check script belongs to a plugin that is not installed or not enabled. */
  missingPlugin?: ScheduleMissingPlugin;
  prCheckDiagnosis?: PrCheckDiagnosis;
}

export interface PrCheckDiagnosis {
  kind: 'dns' | 'timeout' | 'auth' | 'rate-limit' | 'unknown';
  host?: string;
  device: string;
  failures: number;
  retryAt: number;
}

/** Validate hook output and records from older or remote hosts before presenting them. */
export function readPrCheckDiagnosis(raw: unknown): PrCheckDiagnosis | undefined {
  if (!isRecord(raw)) return;
  const { kind, host, device, failures, retryAt } = raw;
  if (kind !== 'dns' && kind !== 'timeout' && kind !== 'auth' && kind !== 'rate-limit' && kind !== 'unknown') return;
  if (typeof device !== 'string' || !device.trim() || device.length > 256) return;
  if (typeof failures !== 'number' || !Number.isSafeInteger(failures) || failures < 1) return;
  if (typeof retryAt !== 'number' || !Number.isSafeInteger(retryAt) || retryAt <= 0 || retryAt > 8640000000000000) return;
  if (kind === 'dns') {
    if (typeof host !== 'string' || !/^[a-z0-9.-]{1,253}$/i.test(host)) return;
    return { kind, device, failures, retryAt, host };
  }
  return { kind, device, failures, retryAt };
}

export function scheduleFailureMessageParams(run: FailedScheduleRunSnapshot, locale?: string) {
  const d = run.prCheckDiagnosis;
  if (!d) return { name: run.missingPlugin?.name };
  return { device: d.device, host: d.host, failures: d.failures,
    retry: new Date(d.retryAt).toLocaleString(locale) };
}

/** Host diagnosis of a blocked check: its script belongs to an unavailable plugin. */
export interface ScheduleMissingPlugin {
  ghostId: string;
  namespace?: string | null;
  /** Market plugin id, when the plugin was installed from the market. */
  pluginId?: string;
  name?: string;
  /** Installed but not enabled. */
  installed?: boolean;
}

/** Accepts the host projection field or the stored check result; ignores malformed data. */
export function scheduleRunMissingPlugin(run: {
  missingPlugin?: unknown;
  preRunHookResult?: { missingPlugin?: unknown };
}): ScheduleMissingPlugin | undefined {
  const raw = run.missingPlugin ?? run.preRunHookResult?.missingPlugin;
  if (!isRecord(raw)) return undefined;
  const ghostId = readString(raw, 'ghostId');
  if (!ghostId) return undefined;
  const namespace = readString(raw, 'namespace');
  const pluginId = readString(raw, 'pluginId');
  const name = readString(raw, 'name');
  return {
    ghostId,
    ...(namespace ? { namespace } : {}),
    ...(pluginId ? { pluginId } : {}),
    ...(name ? { name } : {}),
    ...(raw.installed === true ? { installed: true } : {}),
  };
}

/** Only one-time failures carry this retry advice in the stored host diagnostic. */
export function isOneTimeModelRebuildFailure(message?: string): boolean {
  const detail = message?.replace(/^scheduled task auto-resume failed: /, '');
  return !!detail?.startsWith('schedule model switch requires rebuilding the session before dispatch (model "')
    && detail.endsWith('"). The prompt was not sent. Use Run now to retry the automation.');
}

/** Only recognize host error envelopes, not a code quoted in arbitrary script output. */
export function isScheduleActionExpired(message?: string): boolean {
  const detail = message?.replace(/^scheduled task auto-resume failed: /, '');
  return detail === 'TASK_ACTION_AUTHORIZATION_EXPIRED';
}

/** Canonical structured prefix stored in `schedule_runs.error_msg` for upstream model overload. */
export const SCHEDULE_UPSTREAM_OVERLOADED_CODE = 'UPSTREAM_OVERLOADED';

const SCHEDULE_UPSTREAM_OVERLOADED_PREFIX_RE = /^\[UPSTREAM_OVERLOADED\](?:\s|$)/;

/**
 * Legacy IM-localized overload headlines written into `schedule_runs.error_msg` by hosts
 * before runner persistence switched to the structured `[UPSTREAM_OVERLOADED]` envelope.
 * Anchored at the start of the stripped error detail so arbitrary script/tool output never matches.
 */
const LEGACY_LOCALIZED_OVERLOAD_PREFIXES: readonly string[] = [
  '⚠️ 模型服务繁忙：',
  '⚠️ 模型服務繁忙：',
  '⚠️ The model service is busy',
  '⚠️ Der Modelldienst ist ausgelastet',
  '⚠️ El servicio del modelo está ocupado',
  '⚠️ Le service du modèle est occupé',
  '⚠️ モデルサービスが混雑しています',
  '⚠️ 모델 서비스가 혼잡합니다',
  '⚠️ O serviço do modelo está ocupado',
];

const BOUND_PLUGIN_ENGINE_REFUSAL_RE =
  /^Scheduled tasks is not available for tasks running on a plugin engine(?:\.|$)/;

const SCHEDULE_ROUTE_UNAVAILABLE_RE = /^schedule (?:route unavailable|remote route unavailable before dispatch):/;

const PERSISTENT_SCHEDULE_EXECUTION_ERROR_CODES: ReadonlySet<string> = new Set([
  'MODEL_CATALOG_UNCONFIRMED',
  'MODEL_SELECTION_UNAVAILABLE',
  'PLUGIN_ENGINE_RESUME_UNAVAILABLE',
  'PLUGIN_ENGINE_REMOTE_TOOLS_UNSUPPORTED',
  'SSH_HARNESS_SWITCH_UNSUPPORTED',
  'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED',
  'SUBSCRIPTION_ACCOUNT_UNAVAILABLE',
  'SUBSCRIPTION_POOL_MODEL_LIMITED',
  'SUBSCRIPTION_ACCOUNT_LIMITED',
  'SUBSCRIPTION_ACCOUNTS_FULL',
]);

/** Format an upstream model overload error into the locale-independent `[UPSTREAM_OVERLOADED]` envelope. */
export function formatScheduledUpstreamOverloadError(detail?: string, errorStatus?: number): string {
  const trimmed = detail?.trim() ?? '';
  if (trimmed && SCHEDULE_UPSTREAM_OVERLOADED_PREFIX_RE.test(trimmed)) return trimmed;
  const clean =
    trimmed && !LEGACY_LOCALIZED_OVERLOAD_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
      ? trimmed
      : '';
  const body =
    clean ||
    (typeof errorStatus === 'number'
      ? `HTTP ${errorStatus} overloaded_error`
      : 'Upstream model service is temporarily overloaded.');
  return `[${SCHEDULE_UPSTREAM_OVERLOADED_CODE}] ${body}`;
}

/** Only classify host/provider overload details, not bare numeric tokens or pre-run hook output. */
export function isScheduleModelOverloaded(message?: string): boolean {
  const detail = message?.replace(/^scheduled task auto-resume failed: /, '').trim();
  if (!detail || /^pre-run hook\b/i.test(detail) || SCHEDULE_ROUTE_UNAVAILABLE_RE.test(detail)) return false;
  if (SCHEDULE_UPSTREAM_OVERLOADED_PREFIX_RE.test(detail)) return true;
  if (LEGACY_LOCALIZED_OVERLOAD_PREFIXES.some((prefix) => detail.startsWith(prefix))) return true;
  return (
    /\bat capacity\b/i.test(detail) ||
    /\bcurrently overloaded\b/i.test(detail) ||
    /\boverloaded_error\b/i.test(detail) ||
    // Collapse whitespace once so the status pattern never backtracks over whitespace runs.
    /\b(?:HTTP|API Error:?|status(?: ?code)? ?[:=]?) ?529\b/i.test(detail.replace(/\s+/g, ' '))
  );
}

/**
 * Execution errors that reflect a schedule-specific authorization, model-config,
 * plugin-engine admission, or account/quota blocker rather than a turn-scoped glitch.
 * Subsequent ordinary turns on the bound session do not prove these blockers are resolved.
 */
export function isPersistentScheduleExecutionBlocker(message?: string): boolean {
  if (!message) return false;
  if (isScheduleActionExpired(message) || isOneTimeModelRebuildFailure(message)) return true;
  const detail = message.replace(/^scheduled task auto-resume failed: /, '').trim();
  if (!detail) return false;
  if (SCHEDULE_ROUTE_UNAVAILABLE_RE.test(detail)) return true;
  if (BOUND_PLUGIN_ENGINE_REFUSAL_RE.test(detail)) return true;
  if (isAcpSignInRequiredStartupError(detail)) return true;
  const code = parseAgentErrorCode(detail)?.code;
  return Boolean(code && PERSISTENT_SCHEDULE_EXECUTION_ERROR_CODES.has(code));
}

export interface ScheduleSessionProgress {
  userSendAt?: RemoteTimestamp;
  activeTurnStartedAt?: RemoteTimestamp;
  lastTurnEndedAt?: RemoteTimestamp;
  /** True when the session currently has an unresolved terminal error tail. */
  hasErrorTail?: boolean;
}

/**
 * True when a non-persistent execution failure on a bound session has already been
 * superseded by strictly newer clean progress on that session:
 * - A newer turn that started after `finishedAt` and ended without an active error tail
 *   (applies to both direct scheduled execution runs and `scheduled task auto-resume failed` runs), OR
 * - Strictly newer user input (`userSendAt > finishedAt`) for `scheduled task auto-resume failed`
 *   runs on non-expired schedules (preserving compatibility with older hosts lacking turn timestamps).
 *
 * Precheck failures and persistent schedule-level blockers (auth expiry, unconfirmed/unavailable
 * model, subscription pool limits, bound plugin-engine refusals) are never superseded here
 * while the schedule can still run again; once a schedule is `expired`, it has no future runs
 * to block, so a strictly newer clean turn on the bound session retires its failure notice too.
 */
export function isScheduleFailureSupersededBySession(
  run: Pick<FailedScheduleRunSnapshot, 'finishedAt' | 'errorMsg' | 'failureKind' | 'preRunBlocked' | 'scheduleStatus'> | null | undefined,
  session: ScheduleSessionProgress | null | undefined,
): boolean {
  if (!run?.finishedAt || !session) return false;
  const expired = run.scheduleStatus === 'expired';
  const raw = run.errorMsg ?? '';
  if (!expired) {
    if (run.failureKind && run.failureKind !== 'execution') return false;
    if (run.preRunBlocked === true) return false;
    if (/^pre-run hook\b/i.test(raw.trim())) return false;
    if (isPersistentScheduleExecutionBlocker(raw)) return false;
  }
  if (session.hasErrorTail === true) return false;
  const finishedAt = toMillis(run.finishedAt);
  if (finishedAt <= 0) return false;
  const startedAt = toMillis(session.activeTurnStartedAt);
  const endedAt = toMillis(session.lastTurnEndedAt);
  if (startedAt > finishedAt && endedAt >= startedAt) return true;
  if (!expired && /^scheduled task auto-resume failed(?::|$)/.test(raw) && toMillis(session.userSendAt) > finishedAt) {
    return true;
  }
  return false;
}

/** Backwards-compatible alias for callers expecting the previous name. */
export const isAutoResumeFailureSupersededBySession = isScheduleFailureSupersededBySession;

/** The run may be gone by the time a diagnosis task is opened. */
export function scheduleFailureDetails(run: FailedScheduleRunSnapshot): string {
  const date = new Date(run.firedAt);
  return [
    run.scheduleId && `scheduleId: ${run.scheduleId}`,
    `runId: ${run.runId}`,
    Number.isFinite(date.getTime()) && `firedAt: ${date.toISOString()}`,
    run.errorMsg,
  ].filter(Boolean).join('\n');
}

/** High-level cause bucket for a failed schedule run (for summaries, alerts, and AI triage). */
export type ScheduleFailureReasonCategory =
  | 'subscription-limited'
  | 'subscription-auth'
  | 'subscription-ambiguous'
  | 'missing-plugin'
  | 'pr-check-auth'
  | 'precheck'
  | 'session-rebuild'
  | 'plugin-engine'
  | 'model-unavailable'
  | 'auth-expired'
  | 'execution';

export interface ScheduleFailureReasonInfo {
  category: ScheduleFailureReasonCategory;
  /** Future Unix-ms reset timestamp parsed from subscription quota errors, when available. */
  resetAtMs?: number;
  /** Structured agent error code parsed from the execution error envelope, when available. */
  errorCode?: string;
}

export { formatSubscriptionResetTime };

/** Strip the host auto-resume prefix so structured error matchers recognize both dispatch and auto-resume runs. */
export function stripScheduleAutoResumePrefix(message?: string): string {
  return message?.replace(/^scheduled task auto-resume failed:\s*/, '').trim() ?? '';
}

/**
 * Classify a schedule run failure into a concise cause category so inbox health alerts,
 * desktop notifications, and AI resolution flows can explain *why* an automation failed
 * upfront instead of hiding the reason behind raw logs.
 */
export function classifyScheduleFailureReason(
  run: Pick<FailedScheduleRunSnapshot, 'failureKind' | 'preRunBlocked' | 'errorMsg' | 'missingPlugin' | 'prCheckDiagnosis'>,
  now = Date.now(),
): ScheduleFailureReasonInfo {
  if (run.failureKind === 'precheck' && run.missingPlugin) {
    return { category: 'missing-plugin' };
  }
  if ((run.failureKind === 'precheck' || run.failureKind === 'rate-limit') && run.prCheckDiagnosis?.kind === 'auth') {
    return { category: 'pr-check-auth' };
  }
  if (run.preRunBlocked === true || run.failureKind === 'precheck') {
    return { category: 'precheck' };
  }
  const detail = stripScheduleAutoResumePrefix(run.errorMsg);
  if (!detail) return { category: 'execution' };
  if (/^pre-run hook\b/i.test(detail)) return { category: 'precheck' };
  if (isScheduleActionExpired(run.errorMsg)) return { category: 'auth-expired' };
  // A one-time session rebuild only needs Run now; it is not a missing model or route.
  if (isOneTimeModelRebuildFailure(run.errorMsg)) return { category: 'session-rebuild' };
  // The task is bound to a plugin engine, which does not support scheduled runs at all.
  if (BOUND_PLUGIN_ENGINE_REFUSAL_RE.test(detail)) return { category: 'plugin-engine' };
  if (SCHEDULE_ROUTE_UNAVAILABLE_RE.test(detail)) return { category: 'model-unavailable' };
  if (isAcpSignInRequiredStartupError(detail)) {
    return { category: 'subscription-auth' };
  }
  const parsed = parseAgentErrorCode(detail);
  const code = parsed?.code;
  if (
    code === 'SUBSCRIPTION_ACCOUNT_LIMITED' ||
    code === 'SUBSCRIPTION_POOL_MODEL_LIMITED'
  ) {
    const resetAtMs = parseSubscriptionResetAtMs(parsed?.fallback, now);
    return {
      category: 'subscription-limited',
      errorCode: code,
      ...(resetAtMs !== undefined ? { resetAtMs } : {}),
    };
  }
  if (
    code === 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED' ||
    code === 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE' ||
    code === 'SUBSCRIPTION_ACCOUNT_SIGNING_IN'
  ) {
    return { category: 'subscription-auth', errorCode: code };
  }
  if (
    code === 'MODEL_CATALOG_UNCONFIRMED' ||
    code === 'MODEL_SELECTION_UNAVAILABLE' ||
    code === 'PLUGIN_ENGINE_RESUME_UNAVAILABLE' ||
    code === 'PLUGIN_ENGINE_REMOTE_TOOLS_UNSUPPORTED' ||
    code === 'SSH_HARNESS_SWITCH_UNSUPPORTED'
  ) {
    return { category: 'model-unavailable', errorCode: code };
  }
  if (/(?:^|: Error: )(?:\[IPC_ERROR\]\s*)?(?:(?:LAZY_CREATE_FAILED|REHYDRATE_FAILED):\s*)?No subscription account is available$/.test(detail)) {
    return { category: 'subscription-auth' };
  }
  if (isAmbiguousLegacySubscriptionError(detail)) {
    return { category: 'subscription-ambiguous' };
  }
  return { category: 'execution', ...(code ? { errorCode: code } : {}) };
}

/**
 * Localize subscription account / pool errors carried in a schedule run's `errorMsg`.
 * Only matches execution failures so pre-run hook stderr quoting an error code never hijacks the notice.
 */
export function localizeScheduleSubscriptionError(
  run: Pick<FailedScheduleRunSnapshot, 'failureKind' | 'preRunBlocked' | 'errorMsg'>,
  translate: (key: string, options?: { resetAt: string }) => string,
  locale?: string,
): string | null {
  if (run.preRunBlocked === true) return null;
  if (run.failureKind && run.failureKind !== 'execution') return null;
  const detail = stripScheduleAutoResumePrefix(run.errorMsg);
  if (!detail || /^pre-run hook\b/i.test(detail)) return null;
  return localizeSubscriptionAccountError(detail, translate, locale);
}

/** Old hosts can omit the classification; keep their warning generic. */
export function scheduleFailureMessageKey(run: FailedScheduleRunSnapshot): string {
  if ((!run.failureKind || run.failureKind === 'execution') && isOneTimeModelRebuildFailure(run.errorMsg)) {
    return 'modelRebuildRetry';
  }
  if ((!run.failureKind || run.failureKind === 'execution') &&
    parseAgentErrorCode(run.errorMsg ?? '')?.code === 'MODEL_CATALOG_UNCONFIRMED') {
    return 'modelCatalogUnconfirmed';
  }
  if (run.failureKind === 'precheck' && run.missingPlugin) {
    const key = run.missingPlugin.installed ? 'pluginDisabled' : 'pluginMissing';
    return run.missingPlugin.name ? key : `${key}Unnamed`;
  }
  if ((run.failureKind === 'precheck' || run.failureKind === 'rate-limit') && run.prCheckDiagnosis) {
    return `prCheck_${run.prCheckDiagnosis.kind}`;
  }
  if ((!run.failureKind || run.failureKind === 'execution') && isScheduleActionExpired(run.errorMsg)) {
    return run.nextFireAt && run.nextFireAt > Date.now() ? 'actionScheduled' : 'actionExpired';
  }
  if ((!run.failureKind || run.failureKind === 'execution') && isScheduleModelOverloaded(run.errorMsg)) {
    return 'modelOverloaded';
  }
  return run.failureKind === 'rate-limit' ? 'rateLimited'
    : run.failureKind === 'precheck' ? 'precheck' : 'text';
}

export function classifyScheduleFailure(run: RemoteScheduleRun): ScheduleFailureKind {
  if (run.failureKind) return run.failureKind;
  if (run.preRunHookResult?.decision === 'block') {
    return /rate limit/i.test(run.preRunHookResult.stderr ?? '') ? 'rate-limit' : 'precheck';
  }
  return run.errorMsg?.startsWith('pre-run hook') ? 'precheck' : 'execution';
}

function canRecoverByHealthyCheck(run: RemoteScheduleRun): boolean {
  if (classifyScheduleFailure(run) !== 'execution') return true;
  // An unbound script run can already be executing. Agent runs start with
  // unavailable cost attribution; scripts start with zero before dispatch.
  return run.status === 'interrupted' && run.errorMsg === 'app restarted'
    && !run.sessionId?.trim() && !run.preRunHookResult
    && run.costAttribution === 'unavailable';
}

/** Full-history callers and lightweight host projections use the same recovery rule. */
export function activeScheduleFailures(runs: readonly RemoteScheduleRun[]): Set<string> {
  const successes = new Map<string, FailedScheduleRunSnapshot>();
  const checks = new Map<string, FailedScheduleRunSnapshot>();
  for (const run of runs) {
    const candidate = { runId: run.id, firedAt: toMillis(run.firedAt) };
    const targets = [
      ...(run.status === 'success' ? [successes] : []),
      ...(['success', 'failed', 'skipped'].includes(run.status) && run.preRunHookResult?.checkSucceeded === true ? [checks] : []),
    ];
    for (const target of targets) {
      const previous = target.get(run.scheduleId);
      if (!previous || compareFailedScheduleRuns(candidate, previous) > 0) target.set(run.scheduleId, candidate);
    }
  }
  return new Set(runs.filter((run) => {
    if (!isFailedScheduleRun(run) || run.failureRecovered === true) return false;
    const success = successes.get(run.scheduleId);
    const check = canRecoverByHealthyCheck(run) ? checks.get(run.scheduleId) : undefined;
    return ![success, check].some((recovered) => recovered
      && compareFailedScheduleRuns(recovered, { runId: run.id, firedAt: toMillis(run.firedAt) }) > 0);
  }).map((run) => run.id));
}
export function compareFailedScheduleRuns(a: FailedScheduleRunSnapshot, b: FailedScheduleRunSnapshot): number {
  return a.firedAt - b.firedAt || (a.runId > b.runId ? 1 : a.runId < b.runId ? -1 : 0);
}
export function shouldShowFailedScheduleNotice(state: {
  latestFailedRun?: FailedScheduleRunSnapshot | null;
  userSendAt?: RemoteTimestamp;
  activeTurnStartedAt?: RemoteTimestamp;
  lastTurnEndedAt?: RemoteTimestamp;
  readOnly: boolean; tailError: boolean; interrupted: boolean; continuationPending: boolean;
  error: boolean; credentialWait: boolean; streaming: boolean; running: boolean;
}): boolean {
  const run = state.latestFailedRun;
  if (isAutoResumeFailureSupersededBySession(run, {
    userSendAt: state.userSendAt,
    activeTurnStartedAt: state.activeTurnStartedAt,
    lastTurnEndedAt: state.lastTurnEndedAt,
    hasErrorTail: state.tailError || state.error,
  })) return false;
  return !!run && !state.readOnly && !state.tailError && !state.interrupted
    && !state.continuationPending && !state.error && !state.credentialWait && !state.streaming && !state.running;
}
