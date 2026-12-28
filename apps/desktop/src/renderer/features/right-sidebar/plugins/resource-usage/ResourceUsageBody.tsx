import { Button } from '@/components/ui/button';

import { Fragment, memo, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import {
  AppWindow,
  ArrowDown,
  ArrowUp,
  Bot,
  ChevronDown,
  ChevronRight,
  Cog,
  Cpu,
  PanelsTopLeft,
  ServerOff,
  type LucideIcon,
} from 'lucide-react';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/components/ui/toast';
import { Tip } from '@/components/ui/tooltip';
import type {
  ProcessMonitorSample,
  ProcessUsageEntry,
} from '../../../../../shared/processMonitor';
import type { TabKindHostContext } from '../../types';
import type { ResourceUsageState } from './index';
import {
  acquireProcessMonitorSubscription,
  releaseProcessMonitorSubscription,
} from './subscription';
import { processKey, readTrend, recordSample, sessionRows, type Reading, type Trends, type UsageRow } from './sessionUsage';
import './resource-usage.css';

type SortKey = 'name' | 'cpu' | 'memory' | 'pid';
type SortDirection = 'asc' | 'desc';

const KIND_ICON: Record<ProcessUsageEntry['kind'], LucideIcon> = {
  main: AppWindow,
  renderer: PanelsTopLeft,
  gpu: Cpu,
  utility: Cog,
  'agent-claude': Bot,
  'agent-codex': Bot,
  'agent-pi': Bot,
  'agent-acp': Bot,
};

const AGENT_NAME: Record<string, string> = {
  'agent-claude': 'Claude Code',
  'agent-codex': 'Codex',
  'agent-pi': 'Pi',
  'agent-acp': 'ACP',
};

const UTILITY_LABEL_KEY: Record<string, string> = {
  'audio.mojom.AudioService': 'audio',
  'network.mojom.NetworkService': 'network',
  'storage.mojom.StorageService': 'storage',
  'video_capture.mojom.VideoCaptureService': 'videoCapture',
};

function formatCpu(cpuPercent: number): string {
  return `${cpuPercent >= 10 ? Math.round(cpuPercent) : cpuPercent.toFixed(1)}%`;
}

function formatMemory(memoryKb: number): string {
  if (memoryKb >= 1024 * 1024) return `${(memoryKb / 1024 / 1024).toFixed(1)} GB`;
  return `${Math.round(memoryKb / 1024)} MB`;
}

function entryName(entry: ProcessUsageEntry, t: TFunction): string {
  if (entry.sessionId && entry.sessionLabel) return entry.sessionLabel;
  if (entry.kind === 'agent-codex') {
    if (entry.agentRole === 'task-host') {
      return t('rightSidebar.resourceUsage.agentRoles.codexTask');
    }
    if (entry.agentRole === 'control-plane-service') {
      return t('rightSidebar.resourceUsage.agentRoles.codexService');
    }
  }
  if (entry.kind === 'agent-acp' && entry.label) return entry.label;
  if (entry.kind.startsWith('agent-')) return AGENT_NAME[entry.kind] ?? 'Agent';
  if (entry.kind === 'utility' && entry.label) {
    const serviceKey = UTILITY_LABEL_KEY[entry.label];
    if (serviceKey) return t(`rightSidebar.resourceUsage.services.${serviceKey}`);
  }
  return entry.label ?? t(`rightSidebar.resourceUsage.kinds.${entry.kind}`);
}

function entryDetails(entry: UsageRow, t: TFunction, now: number): string | null {
  if (entry.kind.startsWith('agent-')) {
    const processCount = entry.processCount > 1
      ? t('rightSidebar.resourceUsage.processCount', { count: entry.processCount })
      : null;
    if (entry.sessionId) {
      const seconds = Math.max(0, Math.floor((now - (entry.registeredAtMs ?? now)) / 1000));
      const elapsed = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
        .map(value => String(value).padStart(2, '0')).join(':');
      return [
        entry.busy == null ? null : t(entry.busy ? 'rightSidebar.resourceUsage.running' : 'rightSidebar.resourceUsage.idle'),
        entry.registeredAtMs != null ? elapsed : null,
        entry.members ? null : entry.label ?? AGENT_NAME[entry.kind],
        processCount,
      ].filter(Boolean).join(' · ');
    }
    const parts = [
      entry.agentRole === 'shared' ? t('rightSidebar.resourceUsage.shared') : null,
      entry.sessionLabel
        ? t('rightSidebar.resourceUsage.sessionDetail', { title: entry.sessionLabel })
        : null,
      entry.agentRole === 'task-host'
        ? t('rightSidebar.resourceUsage.agentRoleDetails.task')
        : null,
      entry.agentRole === 'control-plane-service'
        ? t('rightSidebar.resourceUsage.agentRoleDetails.service')
        : null,
      processCount,
    ].filter((part): part is string => part !== null);
    return parts.length > 0 ? parts.join(' · ') : null;
  }
  return entry.label ? t(`rightSidebar.resourceUsage.kinds.${entry.kind}`) : null;
}

function compareEntries(
  a: ProcessUsageEntry,
  b: ProcessUsageEntry,
  key: SortKey,
  direction: SortDirection,
  t: TFunction,
): number {
  let value = 0;
  if (key === 'name') value = entryName(a, t).localeCompare(entryName(b, t));
  if (key === 'cpu') value = a.cpuPercent - b.cpuPercent;
  if (key === 'memory') value = a.memoryKb - b.memoryKb;
  if (key === 'pid') value = a.pid - b.pid;
  if (value === 0) value = a.pid - b.pid;
  return direction === 'asc' ? value : -value;
}

function SortHeader({
  column,
  label,
  activeKey,
  direction,
  className,
  onSort,
}: {
  column: SortKey;
  label: string;
  activeKey: SortKey;
  direction: SortDirection;
  className?: string;
  onSort: (key: SortKey) => void;
}) {
  const { t } = useTranslation();
  const active = column === activeKey;
  const Icon = direction === 'asc' ? ArrowUp : ArrowDown;
  return (
    <div
      role="columnheader"
      aria-sort={active ? (direction === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={className}
    >
      <button
        type="button"
        className="resource-usage-sort-button"
        aria-label={t('rightSidebar.resourceUsage.sortBy', { column: label })}
        onClick={() => onSort(column)}
      >
        <span>{label}</span>
        {active ? <Icon aria-hidden size={10} strokeWidth={1.75} /> : null}
      </button>
    </div>
  );
}

function SectionHeader({ label }: { label: string }) {
  return <div className="resource-usage-section">{label}</div>;
}

function Trend({ points }: { points: Reading[] }) {
  const { t } = useTranslation();
  const start = points[0].time;
  const span = Math.max(1, points[points.length - 1].time - start);
  return (
    <div className="resource-usage-trend">
      <span>{t('rightSidebar.resourceUsage.trend')}</span>
      {(['cpuPercent', 'memoryKb'] as const).map(key => {
        const peak = Math.max(...points.map(point => point[key]));
        const path = points.map(point =>
          `${100 * (point.time - start) / span},${24 - 22 * point[key] / Math.max(1, peak)}`,
        ).join(' ');
        const label = key === 'cpuPercent' ? t('rightSidebar.resourceUsage.columns.cpu') : t('rightSidebar.resourceUsage.columns.memory');
        return (
          <div key={key}>
            <span>{label} ↑ {key === 'cpuPercent' ? formatCpu(peak) : formatMemory(peak)}</span>
            <svg viewBox="0 0 100 26" preserveAspectRatio="none" aria-hidden>
              <polyline points={path} stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" fill="none" />
            </svg>
          </div>
        );
      })}
    </div>
  );
}

const EntryRow = memo(function EntryRow({
  rowId,
  selected,
  now,
  expanded,
  child,
  onSelect,
  onExpand,
  ...entry
}: UsageRow & {
  rowId: string;
  now: number;
  expanded?: boolean;
  child?: boolean;
  selected: boolean;
  onSelect: (key: string) => void;
  onExpand?: (id: string | null) => void;
}) {
  const { t } = useTranslation();
  const Icon = entry.members ? (expanded ? ChevronDown : ChevronRight) : KIND_ICON[entry.kind];
  const name = child ? `${entry.label ?? AGENT_NAME[entry.kind]} · PID ${entry.pid}` : entryName(entry, t);
  const details = entryDetails(entry, t, now);
  const select = () => onSelect(rowId);
  const openSession = async () => {
    if (!entry.processInstanceId) return;
    try {
      await window.electronAPI.processMonitor.openSession({
        pid: entry.pid, processInstanceId: entry.processInstanceId,
      });
    } catch {
      toast.error(t('rightSidebar.resourceUsage.unavailable'));
    }
  };
  return (
    <div
      role="row"
      tabIndex={0}
      aria-selected={selected}
      data-child={child}
      className="resource-usage-row resource-usage-grid"
      data-selected={selected ? 'true' : 'false'}
      data-kind={entry.kind}
      data-agent-role={entry.agentRole}
      onClick={select}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
        event.preventDefault();
        select();
      }}
    >
      <div role="cell" className="resource-usage-name-cell">
        {entry.members ? (
          <Tip text={t(expanded ? 'providerGroup.usage.collapseAria' : 'providerGroup.usage.expandAria', { name })}>
            <button
              type="button"
              className="resource-usage-expand"
              aria-label={name}
              aria-expanded={!!expanded}
              onClick={() => onExpand?.(expanded ? null : entry.sessionId!)}
            >
              <Icon className="resource-usage-icon" aria-hidden size={14} strokeWidth={1.6} />
            </button>
          </Tip>
        ) : <Icon className="resource-usage-icon" aria-hidden size={14} strokeWidth={1.6} />}
        <div className="resource-usage-name-copy">
          {!child && entry.sessionId && entry.sessionLabel && entry.processInstanceId ? (
            <Tip text={name}>
              <button
                type="button"
                className="resource-usage-name resource-usage-session"
                aria-description={t('rightSidebar.resourceUsage.openSession')}
                onClick={(event) => {
                  event.stopPropagation();
                  void openSession();
                }}
              >{name}</button>
            </Tip>
          ) : <div className="resource-usage-name" title={name}>{name}</div>}
          {details ? (
            <div className="resource-usage-details" title={details}>
              <span>{details}</span>
              {!entry.members && !child && <span className="resource-usage-pid-inline"> · PID {entry.pid}</span>}
            </div>
          ) : (
            <div className="resource-usage-details resource-usage-pid-only">
              PID {entry.pid}
            </div>
          )}
        </div>
      </div>
      <div role="cell" className="resource-usage-number">{formatCpu(entry.cpuPercent)}</div>
      <div role="cell" className="resource-usage-number">{formatMemory(entry.memoryKb)}</div>
      <div role="cell" className="resource-usage-number resource-usage-pid">{entry.members ? '—' : entry.pid}</div>
    </div>
  );
});

function LocalResourceUsageBody({
  active,
  shellVisible,
  onFirstSample,
}: {
  state: ResourceUsageState;
  active?: boolean;
  shellVisible?: boolean;
  onFirstSample?: () => void;
}) {
  const { t } = useTranslation();
  const visible = (active ?? true) && (shellVisible ?? true);
  const firstSampleReportedRef = useRef(false);
  const [snapshot, setSnapshot] = useState<{
    sample: ProcessMonitorSample; rows: UsageRow[]; trends: Trends;
  } | null>(null);
  const sample = snapshot?.sample ?? null;
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [pendingKill, setPendingKill] = useState<ProcessUsageEntry | null>(null);
  const [killing, setKilling] = useState(false);
  const [sort, setSort] = useState<{ key: SortKey; direction: SortDirection }>({
    key: 'cpu',
    direction: 'desc',
  });

  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    let trends: Trends = new Map();
    const offSample = window.electronAPI.processMonitor.onSample((next) => {
      if (disposed) return;
      const rows = sessionRows(next.entries);
      trends = recordSample(trends, next.capturedAtMs, rows);
      setSnapshot({ sample: next, rows, trends });
    });
    acquireProcessMonitorSubscription();
    return () => {
      disposed = true;
      offSample();
      releaseProcessMonitorSubscription();
    };
  }, [visible]);

  useEffect(() => {
    if (visible) return;
    setSnapshot(null);
    setSelectedKey(null);
    setExpandedId(null);
    setPendingKill(null);
  }, [visible]);

  useEffect(() => {
    if (sample === null || firstSampleReportedRef.current) return;
    firstSampleReportedRef.current = true;
    onFirstSample?.();
  }, [onFirstSample, sample]);

  const sortedEntries = useMemo(() => {
    const entries = snapshot?.rows ?? [];
    const sorter = (a: ProcessUsageEntry, b: ProcessUsageEntry) =>
      compareEntries(a, b, sort.key, sort.direction, t);
    return {
      agents: entries.filter(entry => entry.kind.startsWith('agent-') &&
        entry.agentRole !== 'shared' && entry.agentRole !== 'control-plane-service').sort(sorter),
      shared: entries.filter(entry => entry.agentRole === 'shared' || entry.agentRole === 'control-plane-service').sort(sorter),
      app: entries.filter((entry) => !entry.kind.startsWith('agent-')).sort(sorter),
    };
  }, [snapshot, sort, t]);

  const rowKey = (row: UsageRow) => row.sessionId ? 'session:' + row.sessionId : processKey(row);
  const selectedRow = selectedKey === null ? undefined : snapshot?.rows.find(row =>
    rowKey(row) === selectedKey || (!row.members && processKey(row) === selectedKey),
  );
  const selected = selectedRow ?? (expandedId && selectedKey
    ? snapshot?.rows.find(row => row.sessionId === expandedId)?.members?.find(member => processKey(member) === selectedKey)
    : undefined);
  const trendKey = selectedRow ? rowKey(selectedRow) : selectedKey;
  const series = trendKey && selected ? snapshot?.trends.get(trendKey) : undefined;
  const points = series ? readTrend(series) : undefined;
  const renderRow = (entry: UsageRow) => {
    const key = rowKey(entry);
    const expanded = !!entry.members && expandedId === entry.sessionId;
    return (
      <Fragment key={key}>
        <EntryRow
          {...entry}
          rowId={key}
          selected={selected === entry}
          expanded={expanded}
          now={entry.sessionId && entry.registeredAtMs != null ? sample!.capturedAtMs : 0}
          onSelect={setSelectedKey}
          onExpand={setExpandedId}
        />
        {expanded && entry.members?.map(member => (
          <EntryRow
            key={processKey(member)}
            {...member}
            rowId={processKey(member)}
            child
            selected={selected === member}
            now={sample!.capturedAtMs}
            onSelect={setSelectedKey}
          />
        ))}
      </Fragment>
    );
  };
  const confirmTarget = pendingKill ? `${entryName(pendingKill, t)} · PID ${pendingKill.pid}` : '';

  const handleSort = (key: SortKey) => {
    setSort((current) => ({
      key,
      direction:
        current.key === key
          ? current.direction === 'asc' ? 'desc' : 'asc'
          : key === 'name' ? 'asc' : 'desc',
    }));
  };

  const handleConfirmTerminate = async () => {
    if (!pendingKill?.processInstanceId || killing) return;
    setKilling(true);
    try {
      await window.electronAPI.processMonitor.terminate({
        pid: pendingKill.pid,
        processInstanceId: pendingKill.processInstanceId,
      });
      toast.success(t('rightSidebar.resourceUsage.terminated', { name: confirmTarget }));
    } catch {
      toast.error(t('rightSidebar.resourceUsage.terminateFailed'));
    } finally {
      setKilling(false);
      setPendingKill(null);
    }
  };

  const actionHint = !selected
    ? t('rightSidebar.resourceUsage.selectHint')
    : selected.terminable
      ? `${entryName(selected, t)} · PID ${selected.pid}`
      : t('rightSidebar.resourceUsage.readOnlyHint');

  return (
    <div className="resource-usage-root">
      <div
        className="resource-usage-table"
        role="table"
        aria-label={t('rightSidebar.resourceUsage.tableLabel')}
      >
        <div role="row" className="resource-usage-header resource-usage-grid">
        <SortHeader
          column="name"
          label={t('rightSidebar.resourceUsage.columns.process')}
          activeKey={sort.key}
          direction={sort.direction}
          onSort={handleSort}
        />
        <SortHeader
          column="cpu"
          label={t('rightSidebar.resourceUsage.columns.cpu')}
          activeKey={sort.key}
          direction={sort.direction}
          className="resource-usage-header-number"
          onSort={handleSort}
        />
        <SortHeader
          column="memory"
          label={t('rightSidebar.resourceUsage.columns.memory')}
          activeKey={sort.key}
          direction={sort.direction}
          className="resource-usage-header-number"
          onSort={handleSort}
        />
        <SortHeader
          column="pid"
          label={t('rightSidebar.resourceUsage.columns.pid')}
          activeKey={sort.key}
          direction={sort.direction}
          className="resource-usage-header-number resource-usage-pid"
          onSort={handleSort}
        />
        </div>

        <div role="rowgroup" className="resource-usage-body">
        {sample === null ? (
          <div className="resource-usage-loading">
            <Spinner size={13} />
            <span>{t('rightSidebar.resourceUsage.loading')}</span>
          </div>
        ) : (
          <>
            <SectionHeader label={t('rightSidebar.resourceUsage.sections.agents')} />
            {sortedEntries.agents.length > 0 ? sortedEntries.agents.map(renderRow) : (
              <div className="resource-usage-empty">
                {t('rightSidebar.resourceUsage.agentsEmpty')}
              </div>
            )}
            {sortedEntries.shared.length > 0 && (
              <>
                <SectionHeader label={t('rightSidebar.resourceUsage.shared')} />
                {sortedEntries.shared.map(renderRow)}
              </>
            )}
            {sortedEntries.app.length > 0 ? (
              <>
                <SectionHeader label={t('rightSidebar.resourceUsage.sections.app')} />
                {sortedEntries.app.map(renderRow)}
              </>
            ) : null}
          </>
        )}
        </div>
      </div>

      {points && points.length > 1 ? <Trend points={points} /> : null}
      <div className="resource-usage-footer">
        <div className="resource-usage-action-hint" title={actionHint}>{actionHint}</div>
        <Button
          variant="secondary"
          size="md"
          compact
          type="button"
          disabled={!selected?.terminable}
          onClick={() => {
            if (selected?.terminable) setPendingKill(selected);
          }}
        >
          {t('rightSidebar.resourceUsage.terminate')}
        </Button>
      </div>

      <ConfirmDialog
        open={pendingKill !== null}
        onOpenChange={(open) => {
          if (!open && !killing) setPendingKill(null);
        }}
        title={t('rightSidebar.resourceUsage.terminateConfirmTitle', { name: confirmTarget })}
        description={t('rightSidebar.resourceUsage.terminateConfirmDescription')}
        confirmText={t('rightSidebar.resourceUsage.terminate')}
        confirmVariant="destructive"
        loading={killing}
        onConfirm={() => void handleConfirmTerminate()}
      />
    </div>
  );
}

export function ResourceUsageBody({
  ctx,
  ...props
}: {
  state: ResourceUsageState;
  ctx: TabKindHostContext;
  active?: boolean;
  shellVisible?: boolean;
  onFirstSample?: () => void;
}) {
  const { t } = useTranslation();

  const isLocalSession = ctx.remoteHostId === null && ctx.deviceLinkDeviceId === null;
  if (!isLocalSession) {
    return (
      <div className="resource-usage-unavailable">
        <ServerOff aria-hidden size={18} strokeWidth={1.6} />
        <div className="resource-usage-unavailable-copy">
          <div className="resource-usage-unavailable-title">
            {t('rightSidebar.resourceUsage.remoteUnavailableTitle')}
          </div>
          <div className="resource-usage-unavailable-description">
            {t('rightSidebar.resourceUsage.remoteUnavailableDescription')}
          </div>
        </div>
      </div>
    );
  }

  return <LocalResourceUsageBody {...props} />;
}
