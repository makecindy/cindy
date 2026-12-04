import { usageHistorySettings } from './UsageHistorySection.settings-search';
import { ErrorNotice } from '@/components/ui/error-notice';
/**
 * UsageHistorySection — 设置 → 用量历史 (issue #2785)。
 *
 * 职责边界 (维护者裁决): Billing 管 Cindy AI 的账单与账户信息; 本页只统计
 * **Cindy App 内产生的 token 消耗**, 不出现金额、账户额度、预算或限额窗口,
 * 也不纳入外部 Claude Code / Codex CLI / 网页版的用量 (那是 #2618)。
 *
 * 设备范围: 默认合并同账号所有电脑 (本机库 + 经 device-link 读到并缓存的其它电脑原始行),
 * 也可切到单台设备。页面上每个数字仍来自 useUsageHistory → maker:usage:history, 不读任何
 * 账号快照。「最耗 token 的任务」只有本机任务数据, 选中其它电脑时隐藏。
 *
 * 两个窗口不同, 标题里分别写明:
 *   - 热力图走完整 days[]，固定显示近一年，方格按卡片宽度自适应；连续活跃天数也走同一份历史
 *   - 按模型 / 按 agent 走按筛选范围重聚合的 models[] 与 modelDaily
 *   - 每日柱图固定展示近 30 天, 与筛选范围无关
 *
 * 首页的 HomeUsageDashboard 是金额口径的姊妹实现, 本页不复用它的外壳组件
 * (见 UsageTokenBars 的注释), 但共享同一条聚合链路。配色仅在用量历史页内统一。
 */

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
import { UsageStatRow } from './UsageStatRow';
import { UsageTokenBars } from './UsageTokenBars';
import { UsageAgentTable, UsageModelTable, UsageAuxiliaryTable } from './UsageBreakdownTables';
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
  buildSummary,
  chartUsageHistoryPayload,
  filterUsageHistoryPayload,
  isUsageHistorySingleDay,
  isUsageHistoryEmpty,
  usageRangeDay,
  type UsageHistoryRange,
} from './usageHistoryStats';
import { SettingsPageHeader } from '@/components/ui/settings-rows';

const PRESET_RANGES = ['all', '30d', '7d', 'today'] as const satisfies readonly UsageHistoryRange[];
type UsageHistoryPresetRange = (typeof PRESET_RANGES)[number];
const DEFAULT_RANGE = '30d';
const RANGE_STORAGE_KEY = 'usageHistory.range';

function isPresetRange(value: string | null): value is UsageHistoryPresetRange {
  return PRESET_RANGES.some((preset) => preset === value);
}

function readSavedRange(): UsageHistoryPresetRange {
  try {
    const savedRange = localStorage.getItem(RANGE_STORAGE_KEY);
    return isPresetRange(savedRange) ? savedRange : DEFAULT_RANGE;
  } catch {
    return DEFAULT_RANGE;
  }
}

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
  const { user } = useAuth();
  // 设备选择与记住的设备目录都属于某个账号:切换账号后不得带着旧账号的设备名或 deviceId。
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
  // 切换设备时新范围首帧可能还没有 payload; 沿用上次读到的设备列表, 选择器不闪没。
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
  // 选中的电脑从账号里移除后回到合并视图, 不让选择器停在一个不存在的选项上。
  React.useEffect(() => {
    if (!devices || device === USAGE_DEVICE_ALL || device === USAGE_DEVICE_LOCAL) return;
    if (!buildUsageDeviceOptions(devices).some((option) => option.value === device)) {
      setDevice(USAGE_DEVICE_ALL);
    }
  }, [device, devices]);
  // 进入页面后第一次读取其它电脑期间给一个轻量提示;之后每分钟的后台同步不再提示,避免闪烁。
  const [firstSyncSettled, setFirstSyncSettled] = useState<string | null | undefined>(undefined);
  React.useEffect(() => {
    if (history && !history.devicesSyncing) setFirstSyncSettled(accountKey);
  }, [accountKey, history]);
  const initialDeviceSync =
    firstSyncSettled !== accountKey && (history === null || history.devicesSyncing === true);
  const [presetRange, setPresetRange] = useState(readSavedRange);
  const [pickedDay, setPickedDay] = useState<string | null>(null);
  const range: UsageHistoryRange = pickedDay ? `day:${pickedDay}` : presetRange;
  const [heatmapWeeks, setHeatmapWeeks] = useState(53);

  // The Today option is an exact-day range too: use the payload's main-side
  // date anchor so both dropdown and chart entry points show the same selection.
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
  const chartHistory = useMemo(() => chartUsageHistoryPayload(history), [history]);
  const summary = useMemo(() => buildSummary(filteredHistory), [filteredHistory]);
  const modelRows = useMemo(() => buildModelRows(filteredHistory), [filteredHistory]);
  const auxiliaryRows = useMemo(() => buildAuxiliaryRows(filteredHistory), [filteredHistory]);
  const agentRows = useMemo(() => buildAgentRows(filteredHistory), [filteredHistory]);
  // 完整历史按 token 排序建立所有模型的配色，不截断前五名，也不随日期筛选重排。
  // 表格与柱图共用此顺序；history.models 的金额排序不适用于这里。
  const colorOrder = useMemo(
    () => buildModelRows(history).map((m) => usageModelKey(m.agentKind, m.model, m.providerId)),
    [history],
  );

  // 所选范围内产生过 token 的任务(多设备范围含其它电脑的任务)。没有时整张卡片不渲染。
  const taskRows = useMemo(() => buildUsageTaskRows(history, range), [history, range]);
  const taskCoverageStart = useMemo(() => usageTaskCoverageStart(history, range), [history, range]);
  const loading = history === null && refreshing;
  const loadFailed = history === null && !refreshing;
  const empty = history !== null && isUsageHistoryEmpty(history);

  const handleRangeChange = (value: string): void => {
    if (!isPresetRange(value)) return;
    setPresetRange(value);
    setPickedDay(null);
    try {
      localStorage.setItem(RANGE_STORAGE_KEY, value);
    } catch {
      return;
    }
  };

  const handleDayClick = (day: string): void => {
    setPickedDay(day);
  };

  return (
    <div className="usage-history-charts pb-2">
      <div className="mb-6 max-w-[640px]">
        <SettingsPageHeader
          title={t(usageHistorySettings.usage.titleKey)}
          description={t('usageHistory.description')}
        />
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
            ...PRESET_RANGES.map((option) => ({
              value: option,
              label: t(`usageHistory.range.${option}`),
            })),
            ...(range.startsWith('day:') && selectedDay ? [{ value: range, label: rangeLabel }] : []),
          ]}
        />
        <label className="flex min-w-0 items-center gap-2 text-13 text-[var(--text-secondary-mid)]">
          {t('usageHistory.range.date')}
          <Input data-setting-id={usageHistorySettings.usage.id}
            type="date"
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
                setPickedDay(null);
              }
            }}
          />
        </label>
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
