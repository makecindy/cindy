import { usageHistorySettings } from './UsageHistorySection.settings-search';
import { ErrorNotice } from '@/components/ui/error-notice';

import './usageCharts.css';

import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Select } from '@/components/ui/select';
import { RefreshCw } from 'lucide-react';

import { Spinner } from '@/components/ui/spinner';
import { Input } from '@/components/ui/input';
import { useAuth } from '@/contexts/AuthContext';
import { useUsageHistory, type UsageHistoryDevice } from '@/hooks/useUsageHistory';
import { UsageHeatmap } from '@/components/new-chat/UsageHeatmap';
import { usageModelKey } from '@/components/new-chat/usagePalette';
import { YearRecapButton } from './YearRecapButton';
import { UsageStatRow } from './UsageStatRow';
import { UsageTokenBars } from './UsageTokenBars';
import { UsageAgentTable, UsageModelTable, UsageAuxiliaryTable } from './UsageBreakdownTables';
import { UsageSubscriptionValueText } from './UsageSubscriptionValueText';
import { UsageTaskTable, buildUsageTaskRows, usageTaskCoverageStart } from './UsageTaskTable';
import {
  USAGE_DEVICE_ALL,
  USAGE_DEVICE_LOCAL,
  UsageDeviceSelect,
  buildUsageDeviceOptions,
  hasIncompleteUsageDevices,
  hasPeerUsageDevices,
} from './UsageDeviceSelect';
import {
  buildAgentRows,
  buildModelRows,
  buildAuxiliaryRows,
  buildSubscriptionValues,
  buildSummary,
  chartUsageHistoryPayload,
  filterUsageHistoryPayload,
  isUsageHistorySingleDay,
  isUsageHistoryEmpty,
  usageRangeDay,
  type UsageHistoryRange,
} from './usageHistoryStats';
import { SettingsPageHeader } from '@/components/ui/settings-rows';

function Card({
  title,
  subtitle,
  refreshing,
  children,
}: {
  title: string;
  subtitle?: string;
  refreshing?: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  const { t } = useTranslation();
  return (
    <div className="mb-3.5 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4">
      <div className="mb-3 flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="text-14 font-medium text-[var(--text-primary)]">{title}</span>
        {subtitle ? <span className="text-12 text-[var(--text-tertiary)]">{subtitle}</span> : null}
        {refreshing ? (
          <span className="ml-auto inline-flex items-center gap-1 text-11 font-normal leading-none text-[var(--text-tertiary)]">
            <Spinner icon={RefreshCw} size={10} className="opacity-70" />
            {t('usageDashboard.updating')}
          </span>
        ) : null}
      </div>
      {children}
    </div>
  );
}

export function UsageHistorySection(): React.JSX.Element {
  const { t, i18n } = useTranslation();
  const { user, dataOwnerGeneration } = useAuth();
  const accountKey = user?.id ?? null;
  const [deviceState, setDeviceState] = useState<{ accountKey: string | null; device: string }>({
    accountKey,
    device: USAGE_DEVICE_ALL,
  });
  const device = deviceState.accountKey === accountKey ? deviceState.device : USAGE_DEVICE_ALL;
  const setDevice = (next: string): void => setDeviceState({ accountKey, device: next });
  const { history, refreshing } = useUsageHistory({
    userId: user?.id,
    days: 'all',
    modelDays: 'all',
    allowPendingEstimates: true,
    device,
    includeTasks: true,
  });
  const [known, setKnown] = useState<{
    accountKey: string | null;
    devices: UsageHistoryDevice[];
  } | null>(null);
  React.useEffect(() => {
    if (history?.devices) setKnown({ accountKey, devices: history.devices });
  }, [accountKey, history?.devices]);
  const devices =
    history?.devices ?? (known?.accountKey === accountKey ? known.devices : undefined);
  const showDevicePicker = hasPeerUsageDevices(devices) || device !== USAGE_DEVICE_ALL;
  React.useEffect(() => {
    if (!devices || device === USAGE_DEVICE_ALL || device === USAGE_DEVICE_LOCAL) return;
    if (!buildUsageDeviceOptions(devices).some((option) => option.value === device)) {
      setDevice(USAGE_DEVICE_ALL);
    }
  }, [device, devices]);
  const [firstSyncSettled, setFirstSyncSettled] = useState<string | null | undefined>(undefined);
  React.useEffect(() => {
    if (history && !history.devicesSyncing) setFirstSyncSettled(accountKey);
  }, [accountKey, history]);
  const initialDeviceSync =
    firstSyncSettled !== accountKey && (history === null || history.devicesSyncing === true);
  const [range, setRange] = useState<UsageHistoryRange>('30d');
  const [heatmapWeeks, setHeatmapWeeks] = useState(53);

  const selectedDay = usageRangeDay(range, history?.todayKey);
  const rangeLabel = useMemo(() => {
    if (selectedDay) {
      return new Intl.DateTimeFormat(i18n.language, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      }).format(new Date(`${selectedDay}T12:00:00`));
    }
    return t(`usageHistory.range.${range}`);
  }, [i18n.language, range, selectedDay, t]);
  const todayLabel = selectedDay
    ? t('usageHistory.stats.todayTokensInRange', { range: rangeLabel })
    : t('usageHistory.stats.todayTokens');
  const hideToday = isUsageHistorySingleDay(range);

  const filteredHistory = useMemo(
    () => filterUsageHistoryPayload(history, range),
    [history, range],
  );
  const subscriptionValues = useMemo(() => buildSubscriptionValues(filteredHistory), [filteredHistory]);
  const chartHistory = useMemo(() => chartUsageHistoryPayload(history), [history]);
  const summary = useMemo(() => buildSummary(filteredHistory), [filteredHistory]);
  const modelRows = useMemo(() => buildModelRows(filteredHistory), [filteredHistory]);
  const auxiliaryRows = useMemo(() => buildAuxiliaryRows(filteredHistory), [filteredHistory]);
  const agentRows = useMemo(() => buildAgentRows(filteredHistory), [filteredHistory]);
  const colorOrder = useMemo(
    () => buildModelRows(history).map((m) => usageModelKey(m.agentKind, m.model, m.providerId)),
    [history],
  );

  const taskRows = useMemo(() => buildUsageTaskRows(history, range), [history, range]);
  const taskCoverageStart = useMemo(() => usageTaskCoverageStart(history, range), [history, range]);
  const loading = history === null && refreshing;
  const loadFailed = history === null && !refreshing;
  const empty = history !== null && isUsageHistoryEmpty(history);

  const handleRangeChange = (value: string): void => {
    setRange(value as UsageHistoryRange);
  };

  const handleDayClick = (day: string): void => {
    setRange(`day:${day}` as UsageHistoryRange);
  };

  return (
    <div className="usage-history-charts pb-2">
      <div className="mb-6 flex flex-wrap items-start gap-3">
        <div className="min-w-[min(100%,320px)] max-w-[640px] flex-1">
          <SettingsPageHeader
            title={t(usageHistorySettings.usage.titleKey)}
            description={t('usageHistory.description')}
          />
        </div>
        {history && !initialDeviceSync && (
          <YearRecapButton
            key={JSON.stringify([accountKey, dataOwnerGeneration, device])}
            history={history}
            device={device}
            devices={devices}
            refreshing={refreshing}
          />
        )}
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <span className="text-13 font-medium text-[var(--text-secondary)]">
          {t('usageHistory.range.label')}
        </span>
        <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">
        {showDevicePicker ? (
          <UsageDeviceSelect value={device} devices={devices ?? []} onValueChange={setDevice} />
        ) : null}
        <Select
          data-setting-id={usageHistorySettings.usage.id}
          label={t('usageHistory.range.ariaLabel')}
          width="sm"
          value={range}
          onValueChange={handleRangeChange}
          options={[
            ...(['all', '30d', '7d', 'today'] as const).map((option) => ({
              value: option,
              label: t(`usageHistory.range.${option}`),
            })),
            ...(range.startsWith('day:') && selectedDay ? [{ value: range, label: rangeLabel }] : []),
          ]}
        />
        <Input
          data-setting-id={usageHistorySettings.usage.id}
          type="date"
          aria-label={t('usageHistory.range.date')}
          size="md"
          className="w-[180px] max-w-full"
          value={selectedDay ?? ''}
          max={history?.todayKey}
          disabled={!history?.todayKey}
          onChange={(day) => {
            if (!history?.todayKey) return;
            if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day <= history.todayKey) {
              handleDayClick(day);
            } else if (!day) {
              setRange('30d');
            }
          }}
        />
        </div>
      </div>

      {initialDeviceSync ? (
        <p
          className="-mt-2 mb-3 inline-flex items-center gap-1.5 text-12 text-[var(--text-tertiary)]"
          role="status"
        >
          <Spinner icon={RefreshCw} size={11} className="opacity-70" />
          {t('usageHistory.device.loading')}
        </p>
      ) : device === USAGE_DEVICE_ALL && hasIncompleteUsageDevices(devices) ? (
        <p className="-mt-2 mb-3 text-12 text-[var(--text-tertiary)]">
          {t('usageHistory.device.partial')}
        </p>
      ) : null}

      {loading ? (
        <div
          className="flex min-h-[176px] items-center justify-center rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--text-tertiary)]"
          role="status"
          aria-label={t('usageDashboard.updating')}
        >
          <Spinner size={20} />
        </div>
      ) : loadFailed ? (
        <ErrorNotice role="alert" message={t('usageHistory.loadFailed')} />
      ) : empty ? (
        <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-8 text-center text-13 text-[var(--text-tertiary)]">
          {t('usageHistory.empty')}
        </div>
      ) : (
        <>
          <Card title={t('usageHistory.summary.title')} refreshing={refreshing}>
            <UsageStatRow
              summary={summary}
              rangeLabel={rangeLabel}
              todayLabel={todayLabel}
              hideToday={hideToday}
            />
            {subscriptionValues && (
              <dl className="mt-3 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-13">
                <dt className="font-medium text-[var(--text-secondary)]">{t('usageHistory.subscriptionValue')}</dt>
                <dd><UsageSubscriptionValueText value={subscriptionValues.total} /></dd>
              </dl>
            )}
          </Card>

          <Card
            title={t('usageHistory.heatmap.title')}
            subtitle={t('usageHistory.heatmap.subtitle', { count: heatmapWeeks })}
          >
            <UsageHeatmap
              fillWidth
              days={chartHistory?.days ?? []}
              todayKey={chartHistory?.todayKey ?? ''}
              windowDays="auto"
              metric="tokens"
              selectedDay={selectedDay}
              onDayClick={handleDayClick}
              onVisibleWeeksChange={setHeatmapWeeks}
            />
          </Card>

          <Card title={t('usageHistory.daily.title')} subtitle={t('usageHistory.daily.subtitle')}>
            <UsageTokenBars
              modelDaily={chartHistory?.modelDaily ?? []}
              colorOrder={colorOrder}
              todayKey={chartHistory?.todayKey ?? ''}
              selectedDay={selectedDay}
              highlightRecentWeek={range === '7d'}
              onDayClick={handleDayClick}
            />
          </Card>

          {agentRows.length > 0 && (
            <Card title={t('usageHistory.byAgent.title')} subtitle={rangeLabel}>
              <div className="overflow-x-auto">
                <UsageAgentTable
                  rows={agentRows}
                  subscriptionValues={subscriptionValues?.byEngine}
                  rangeLabel={rangeLabel}
                  todayLabel={todayLabel}
                  hideToday={hideToday}
                />
              </div>
            </Card>
          )}

          {modelRows.length > 0 && (
            <Card title={t('usageHistory.byModel.title')} subtitle={rangeLabel}>
              <div className="overflow-x-auto">
                <UsageModelTable rows={modelRows} rangeLabel={rangeLabel} colorOrder={colorOrder} />
              </div>
            </Card>
          )}

          {auxiliaryRows.length > 0 && (
            <Card title={t('usageHistory.auxiliary.title')} subtitle={rangeLabel}>
              <p className="mb-3 text-12 text-[var(--text-secondary)]">{t('usageHistory.auxiliary.description')}</p>
              <div className="overflow-x-auto"><UsageAuxiliaryTable rows={auxiliaryRows} /></div>
            </Card>
          )}

          {taskRows.length > 0 && (
            <Card
              title={t('usageHistory.tasks.title')}
              subtitle={
                taskCoverageStart
                  ? `${t('usageHistory.tasks.subtitle', { range: rangeLabel })} · ${t(
                      'usageHistory.tasks.coverage',
                      {
                        date: new Intl.DateTimeFormat(i18n.language, {
                          month: 'short',
                          day: 'numeric',
                        }).format(new Date(`${taskCoverageStart}T12:00:00`)),
                      },
                    )}`
                  : t('usageHistory.tasks.subtitle', { range: rangeLabel })
              }
            >
              <div className="overflow-x-auto">
                <UsageTaskTable rows={taskRows} rangeLabel={rangeLabel} devices={devices} />
              </div>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
