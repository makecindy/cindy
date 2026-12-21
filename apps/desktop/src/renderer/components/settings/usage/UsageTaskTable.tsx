import React from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';
import { CINDY_MAKE_ENABLED, isCindyMakeSource } from '@cindy/maker-shared/cindy-make-feature';

import { cn } from '@/lib/utils';
import { formatCompactTokens, formatModelShort } from '@/lib/usageFormat';
import { formatSidebarTime } from '@/features/cc-agent/lib/formatSidebarTime';
import { useProviders } from '@/hooks/useProviders';
import type { UsageHistoryDevice, UsageHistoryPayload } from '@/hooks/useUsageHistory';
import { usageRankColor } from '@/components/new-chat/usagePalette';
import { providerDisplayNameById } from '@/lib/providerDisplayName';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { useRemoteProjectSessions } from '@/features/device-link/remoteProjectsStore';
import { formatUsagePercent } from './formatUsagePercent';
import { createUsageDayRangeMatcher, isUsageDayInRange, type UsageHistoryRange } from './usageHistoryStats';

const TOP_TASKS = 8;
const UNKNOWN_VALUE = '—';
const LOCAL_TASK_DEVICE = 'local';

const TH_CLASS =
  'whitespace-nowrap border-b border-[var(--border-default)] pb-2 pl-3 text-right text-12 font-medium text-[var(--text-secondary)]';
const TD_CLASS =
  'whitespace-nowrap border-b border-[var(--border-default)] py-2 pl-3 text-right text-13 tabular-nums';
const TASK_COL_CLASS = 'w-full max-w-0 pl-0';

export interface UsageTaskRow {
  taskKey: string;
  deviceId: string;
  sessionId: string;
  title: string;
  model: string;
  modelLabel?: string;
  providerId: string | null;
  contextTokens: number;
  contextWindow: number;
  lastActiveAt: number;
  tokens: number;
}

export function buildUsageTaskRows(
  history: UsageHistoryPayload | null,
  range: UsageHistoryRange,
): UsageTaskRow[] {
  if (!history?.taskDaily || !history.tasks || !history.todayKey) return [];
  const matchesDay = createUsageDayRangeMatcher(history.todayKey, range);
  const tokensByTask = new Map<string, number>();
  for (const row of history.taskDaily) {
    if (!matchesDay(row.day)) continue;
    tokensByTask.set(row.taskKey, (tokensByTask.get(row.taskKey) ?? 0) + row.tokens);
  }
  const rows: UsageTaskRow[] = [];
  for (const task of history.tasks) {
    if (
      !CINDY_MAKE_ENABLED &&
      (isCindyMakeSource(task.source) ||
        (task.deviceId !== LOCAL_TASK_DEVICE &&
          (task.source === null || task.source === undefined)))
    ) {
      continue;
    }
    const tokens = tokensByTask.get(task.taskKey) ?? 0;
    if (tokens > 0) rows.push({ ...task, tokens });
  }
  return rows.sort((a, b) => b.tokens - a.tokens).slice(0, TOP_TASKS);
}

export function usageTaskCoverageStart(
  history: UsageHistoryPayload | null,
  range: UsageHistoryRange,
): string | null {
  if (!history?.taskDaily?.length || !history.todayKey) return null;
  const earliest = history.taskDaily.reduce(
    (min, row) => (row.day < min ? row.day : min),
    history.taskDaily[0].day,
  );
  const [y, m, d] = earliest.split('-').map(Number);
  const prev = new Date(y, (m ?? 1) - 1, (d ?? 1) - 1);
  const prevKey = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}-${String(prev.getDate()).padStart(2, '0')}`;
  return isUsageDayInRange(prevKey, history.todayKey, range) ? earliest : null;
}

export function UsageTaskTable({
  rows,
  rangeLabel,
  devices,
}: {
  rows: UsageTaskRow[];
  rangeLabel: string;
  devices?: readonly UsageHistoryDevice[];
}): React.JSX.Element {
  const { t } = useTranslation();
  const { providers } = useProviders();
  const navigate = useNavigate();
  const remoteSessions = useRemoteProjectSessions();
  const deviceNames = new Map((devices ?? []).map((device) => [device.deviceId, device.name]));

  const remoteSessionFor = (row: UsageTaskRow) =>
    remoteSessions.find(
      (session) =>
        session.id === row.sessionId &&
        session.deviceLinkDeviceId === row.deviceId &&
        session.deviceLinkConnectionStatus === 'connected',
    ) ?? null;

  const openRow = (row: UsageTaskRow): void => {
    const remote = row.deviceId === LOCAL_TASK_DEVICE ? null : remoteSessionFor(row);
    if (row.deviceId !== LOCAL_TASK_DEVICE && !remote) return;
    void resolveSessionRoute(row.sessionId, remote).then((route) => navigate(route));
  };

  return (
    <table className="w-full border-collapse">
      <thead>
        <tr>
          <th className={cn(TH_CLASS, TASK_COL_CLASS, 'text-left')}>
            {t('usageHistory.tasks.col.task')}
          </th>
          <th className={TH_CLASS}>{t('usageHistory.tasks.col.model')}</th>
          <th className={TH_CLASS} title={t('usageHistory.tasks.providerTooltip')}>
            {t('usageHistory.tasks.col.provider')}
          </th>
          <th
            className={TH_CLASS}
            title={t('usageHistory.tasks.tokensTooltip', { range: rangeLabel })}
          >
            {t('usageHistory.tasks.col.tokens')}
          </th>
          <th className={TH_CLASS}>{t('usageHistory.tasks.col.context')}</th>
          <th className={TH_CLASS}>{t('usageHistory.tasks.col.lastActive')}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => {
          const isLocal = row.deviceId === LOCAL_TASK_DEVICE;
          const openable = isLocal || remoteSessionFor(row) !== null;
          const deviceName = isLocal ? null : (deviceNames.get(row.deviceId) ?? null);
          const providerName = row.providerId
            ? providerDisplayNameById(row.providerId, providers, t)
            : null;
          const contextRatio = row.contextWindow > 0 ? row.contextTokens / row.contextWindow : null;
          const title = row.title || UNKNOWN_VALUE;
          return (
            <tr
              key={row.taskKey}
              data-task-key={row.taskKey}
              className={cn(
                openable && 'cursor-pointer transition-colors hover:bg-[var(--surface-hover)]',
              )}
              onClick={openable ? () => openRow(row) : undefined}
            >
              <td className={cn(TD_CLASS, TASK_COL_CLASS, 'text-left')}>
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    className="size-2 shrink-0 rounded-[2px]"
                    style={{ backgroundColor: usageRankColor(index) }}
                  />
                  <span className="flex min-w-0 flex-col">
                    {openable ? (
                      <Link
                        to={`/cc-agent/${row.sessionId}`}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          openRow(row);
                        }}
                        className="truncate rounded-[4px] font-medium text-[var(--text-primary)] underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                        title={title}
                      >
                        {title}
                      </Link>
                    ) : (
                      <span className="truncate font-medium" title={title}>
                        {title}
                      </span>
                    )}
                    {deviceName ? (
                      <span className="truncate text-12 font-normal text-[var(--text-tertiary)]">
                        {deviceName}
                      </span>
                    ) : null}
                  </span>
                </span>
              </td>
              <td className={cn(TD_CLASS, 'text-[var(--text-tertiary)]')}>
                {row.modelLabel ?? (row.model ? formatModelShort(row.model) : UNKNOWN_VALUE)}
              </td>
              <td className={cn(TD_CLASS, 'text-[var(--text-tertiary)]')}>
                {providerName ?? UNKNOWN_VALUE}
              </td>
              <td className={TD_CLASS}>{formatCompactTokens(row.tokens)}</td>
              <td className={cn(TD_CLASS, 'text-[var(--text-tertiary)]')}>
                {contextRatio === null ? UNKNOWN_VALUE : formatUsagePercent(contextRatio)}
              </td>
              <td className={cn(TD_CLASS, 'text-[var(--text-tertiary)]')}>
                {row.lastActiveAt > 0
                  ? formatSidebarTime(new Date(row.lastActiveAt).toISOString(), t) || UNKNOWN_VALUE
                  : UNKNOWN_VALUE}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
