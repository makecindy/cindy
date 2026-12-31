import type { ProviderShareUsageDetails } from '../../../shared/providerShareInsights';
import { Badge } from '@/components/ui/badge';
import { ErrorNotice } from '@/components/ui/error-notice';
import '@/components/settings/usage/usageCharts.css';

import { History, Monitor, RefreshCw } from 'lucide-react';
import { createContext, Fragment, useCallback, useContext, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { UsageHeatmap } from '@/components/new-chat/UsageHeatmap';
import { FIRST_COL_CLASS, ShareCell, Swatch, TD_CLASS, TH_CLASS } from '@/components/settings/usage/UsageBreakdownTables';
import { UsageFilterSelect, type UsageFilterOption } from '@/components/settings/usage/UsageFilterSelect';
import { UsageSeriesBars } from '@/components/settings/usage/UsageTokenBars';
import { formatUsagePercent } from '@/components/settings/usage/formatUsagePercent';
import { usageHistoryModelColor } from '@/components/settings/usage/usageHistoryColors';
import { isUsageHistorySingleDay, modelTokenTotal, usageRangeDay, type UsageHistoryRange } from '@/components/settings/usage/usageHistoryStats';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SearchInput } from '@/components/ui/search-input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { useOptionalAuthUser } from '@/contexts/AuthContext';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { useLocalProviderGroups } from '@/features/provider-group/useLocalProviderGroups';
import { formatModelShort } from '@/lib/usageFormat';
import { cn } from '@/lib/utils';

import { providerGroupPhysicalDeviceKey, PROVIDER_GROUP_LOCAL_MEMBER_KEY, type ProviderGroupConfig } from '../../../shared/providerGroup';
import type {
  ProviderOwnUsageView,
  ProviderShareMemberView,
  ProviderUsageHistoryView,
} from '../../../shared/providerShare';
import { DEFAULT_USAGE_CURRENCY, type RegionalMoney } from '../../../shared/regionalMoney';
import { providerShareMemberName } from '../../../shared/providerShareMemberNote';
import { formatShareMoney, formatShareTokens, formatShareUnitPrice } from './providerShareFormat';
import { providerShareComputerName, useProviderShareOwnerNameOf } from './providerShareNames';
import { deviceIdOfMemberKey, shareAgentDeviceIdOfMemberKey } from './providerUsageBreakdown';
import {
  computerOrder,
  currentComputerKey,
  filterUsageRows,
  groupUsageRows,
  keysByTokens,
  memberParty,
  modelKeyOf,
  relayParty,
  rowsFromHistory,
  rowsFromLegacy,
  SELF_PARTY,
  summarizeUsageRows,
  usageRowsByDay,
  type ProviderUsageFilter,
  type ProviderUsageRow,
} from './providerUsageStats';
import { ShareAvatar } from './ShareAvatar';
import {
  ShareMemberMenu,
  ShareOwnerMenu,
  ShareMemberReshares,
  ShareMemberStatus,
  type ProviderShareMemberActions,
} from './ShareMemberControls';
import type { ShareTimeFormat } from './useShareTimeFormat';
import { SETTINGS_SECTION_TITLE_CLASS } from '@/components/ui/settings-rows';

export type ProviderUsageStatus = 'loading' | 'ready' | 'failed' | 'legacy';

type StackBy = 'party' | 'computer' | 'model';

const ZERO_MONEY: RegionalMoney = { amount: 0, currency: DEFAULT_USAGE_CURRENCY, approximate: false, kind: 'actual-cost' };
const UNATTRIBUTED = '\u0000unattributed';
const NONE = '—';

interface UsageParty {
  key: string;
  name: string;
  tag: string;
  person?: { displayName: string; avatarUrl?: string | null };
  member?: ProviderShareMemberView;
  lastUsedAt: number | null;
}

interface ComputerLabel {
  name: string;
  source: string | null;
  alias?: string;
}

export function ProviderUsageSection({
  providerId,
  sharedUsage,
  history,
  status,
  legacyOwn,
  members,
  memberActions,
  ownerActions,
  selfDeviceName,
  ownerDeviceId,
  groupConfig,
  time,
}: {
  providerId: string;
  sharedUsage?: ProviderShareUsageDetails;
  history: ProviderUsageHistoryView | null;
  status: ProviderUsageStatus;
  legacyOwn: ProviderOwnUsageView | null;
  members: readonly ProviderShareMemberView[];
  memberActions?: ProviderShareMemberActions;
  ownerActions?: { disabled?: boolean; onOpen: (trigger: HTMLButtonElement | null) => void };
  selfDeviceName: string | null;
  ownerDeviceId?: string;
  groupConfig?: ProviderGroupConfig | null;
  time: ShareTimeFormat;
}) {
  const { t, i18n } = useTranslation();
  const user = useOptionalAuthUser();
  const devices = useDeviceLinkDeviceList();
  const ownerNameOf = useProviderShareOwnerNameOf();
  const localGroups = useLocalProviderGroups();
  const group = groupConfig === undefined ? localGroups[providerId] ?? null : groupConfig;
  const memberKeys = useMemo(
    () => group ? [...new Set(group.members.map(providerGroupPhysicalDeviceKey))] : [PROVIDER_GROUP_LOCAL_MEMBER_KEY],
    [group],
  );
  const aliases = useMemo(
    () => group ? new Map(group.members.map((member) => [member.key, providerGroupPhysicalDeviceKey(member)])) : undefined,
    [group],
  );

  const legacy = status === 'legacy' || (status === 'failed' && history === null && legacyOwn !== null);
  const [rangeChoice, setRange] = useState<UsageHistoryRange>('30d');
  const range: UsageHistoryRange = legacy ? 'all' : rangeChoice;
  const [partyChoice, setParty] = useState('all');
  const [computerChoice, setComputer] = useState('all');
  const [breakdownChoice, setBreakdown] = useState<StackBy>('party');
  const breakdown: StackBy = !group && breakdownChoice === 'computer' ? 'party' : breakdownChoice;
  const breakdownId = useId();
  const [stackChoice, setStack] = useState<StackBy>('party');
  const stack: StackBy = !group && stackChoice === 'computer' ? 'party' : stackChoice;
  const [heatmapWeeks, setHeatmapWeeks] = useState(53);
  const todayKey = sharedUsage?.todayKey ?? history?.todayKey ?? '';

  const rows = useMemo<ProviderUsageRow[]>(() => {
    if (sharedUsage) return sharedUsage.parties.flatMap((party) => party.days.map((day) => ({ ...day, providerId: null, memberKey: null, computer: null, party: party.key })));
    if (history) {
      const activeMemberIds = new Set(members.map((member) => member.memberId));
      return rowsFromHistory({
        ...history,
        members: history.members.filter((member) => activeMemberIds.has(member.memberId)),
      }, aliases);
    }
    if (legacy) return rowsFromLegacy(legacyOwn, members, aliases);
    return [];
  }, [aliases, history, legacy, legacyOwn, members, sharedUsage]);

  const parties = useMemo<UsageParty[]>(() => {
    if (sharedUsage) return sharedUsage.parties.map((party) => ({
      key: party.key,
      name: party.isRelay ? t('providerShare.insights.relay') : party.displayName,
      tag: party.isYou ? t('providerShare.insights.you') : party.isOwner ? t('providerShare.insights.owner') : '',
      person: party.isRelay ? undefined : { displayName: party.displayName, avatarUrl: party.avatarUrl },
      lastUsedAt: party.lastUsedAt,
    }));
    const selfName = user?.name?.trim() || t('settings.userProfile.local.name');
    const legacySelfLast = [legacyOwn?.local, ...(legacyOwn?.devices ?? [])]
      .reduce<number | null>((latest, part) => (part ? Math.max(latest ?? 0, part.lastUsedAt) : latest), null);
    const list: UsageParty[] = [{
      key: SELF_PARTY,
      name: selfName,
      tag: t('providerGroup.usage.selfTag'),
      person: { displayName: selfName, avatarUrl: user?.avatar ?? null },
      lastUsedAt: history ? history.self.lastUsedAt : legacySelfLast,
    }];
    for (const member of members) {
      const usage = history?.members.find((item) => item.memberId === member.memberId);
      list.push({
        key: memberParty(member.memberId),
        name: providerShareMemberName(member),
        tag: t('providerGroup.usage.shareSource'),
        person: { displayName: member.displayName, avatarUrl: member.avatarUrl },
        member,
        lastUsedAt: usage?.lastUsedAt ?? member.lastUsedAt,
      });
    }
    const relays = history?.relays ?? (legacyOwn?.relays ?? []).flatMap((relay) => relay.deviceId
      ? [{ deviceId: relay.deviceId, deviceName: relay.deviceName, lastUsedAt: relay.lastUsedAt }]
      : []);
    for (const relay of relays) {
      const device = devices?.find((item) => item.deviceId === relay.deviceId)?.name
        || relay.deviceName
        || t('providerGroup.usage.unknownDevice');
      list.push({
        key: relayParty(relay.deviceId),
        name: t('providerGroup.usage.relayName', { device }),
        tag: t('providerGroup.usage.shareSource'),
        lastUsedAt: relay.lastUsedAt,
      });
    }
    return list;
  }, [devices, history, legacyOwn, members, sharedUsage, t, user?.avatar, user?.name]);

  const computerLabel = useCallback(
    (key: string | null): ComputerLabel => {
      if (key === null) return { name: t('providerGroup.usage.unattributed'), source: null };
      if (key === PROVIDER_GROUP_LOCAL_MEMBER_KEY) {
        return {
          name: ownerDeviceId ? selfDeviceName ?? t('providerGroup.usage.unknownDevice') : t('providerGroup.member.local'),
          source: ownerDeviceId ? null : selfDeviceName,
        };
      }
      const member = group?.members.find((item) => item.key === key)
        ?? group?.members.find((item) => providerGroupPhysicalDeviceKey(item) === key);
      const deviceId = member?.kind === 'device' ? member.agentDeviceId : deviceIdOfMemberKey(key);
      if (deviceId) {
        return {
          name: devices?.find((device) => device.deviceId === deviceId)?.name || member?.label || t('providerGroup.usage.unknownDevice'),
          alias: member?.label,
          source: t('providerGroup.member.sourceDevice'),
        };
      }
      const shareDevice = member?.kind === 'share' ? member.agentDeviceId : shareAgentDeviceIdOfMemberKey(key);
      const owner = shareDevice ? ownerNameOf(shareDevice) : null;
      return {
        name: shareDevice ? providerShareComputerName(t, owner) : t('providerGroup.usage.unknownDevice'),
        source: owner ? t('providerGroup.member.sourceShare', { name: owner }) : null,
      };
    },
    [devices, group, ownerDeviceId, ownerNameOf, selfDeviceName, t],
  );

  const computers = useMemo(() => computerOrder(memberKeys, rows), [memberKeys, rows]);
  const modelOrder = useMemo(() => keysByTokens(rows, modelKeyOf), [rows]);
  const modelNames = useMemo(() => new Map(rows.map((row) => [modelKeyOf(row), row.model])), [rows]);

  const party = parties.some((item) => item.key === partyChoice) ? partyChoice : 'all';
  const computer = group && memberKeys.includes(computerChoice) ? computerChoice : 'all';
  const filter: ProviderUsageFilter = { range, todayKey, party, computer };
  const selectedDay = usageRangeDay(range, todayKey || undefined);
  const singleDay = isUsageHistorySingleDay(range);
  const showToday = !legacy && !singleDay;

  const rangeLabel = useMemo(() => {
    if (selectedDay) {
      return new Intl.DateTimeFormat(i18n.language, { year: 'numeric', month: 'short', day: 'numeric' })
        .format(new Date(`${selectedDay}T12:00:00`));
    }
    return t(`usageHistory.range.${range}`);
  }, [i18n.language, range, selectedDay, t]);

  const partyColor = (key: string) => usageHistoryModelColor(parties.findIndex((item) => item.key === key), parties.length);
  const computerColor = (key: string | null) => usageHistoryModelColor(computers.indexOf(key), computers.length);
  const modelColor = (key: string) => usageHistoryModelColor(modelOrder.indexOf(key), modelOrder.length);

  const inRange = filterUsageRows(rows, filter);
  const summary = summarizeUsageRows(inRange);
  const todayFilter: ProviderUsageFilter = { ...filter, range: 'today' };
  const todayTokens = showToday ? summarizeUsageRows(filterUsageRows(rows, todayFilter)).tokens : 0;
  const tokensOf = (list: readonly ProviderUsageRow[]) => summarizeUsageRows(list).tokens;
  const usedParties = [...groupUsageRows(inRange, (row) => row.party).values()].filter((list) => tokensOf(list) > 0).length;
  const usedComputers = [...groupUsageRows(inRange, (row) => row.computer).entries()]
    .filter(([key, list]) => key !== null && tokensOf(list) > 0).length;
  const usedModels = new Set(inRange.map(modelKeyOf)).size;

  const toggleParty = (key: string) => setParty((current) => (current === key ? 'all' : key));
  const toggleComputer = (key: string) => setComputer((current) => (current === key ? 'all' : key));
  const handleDayClick = (day: string) => setRange(`day:${day}` as UsageHistoryRange);

  const partyOptions: UsageFilterOption[] = [
    { value: 'all', label: t('providerGroup.usage.filter.allParties') },
    ...parties.map((item) => ({
      value: item.key,
      label: item.name,
      detail: sharedUsage ? item.tag : item.key === SELF_PARTY
        ? t('providerGroup.usage.filter.selfDetail')
        : item.member
          ? item.member.status === 'paused'
            ? `${item.tag} · ${t('providerShare.manage.members.statusPaused')}`
            : item.tag
          : t('providerGroup.usage.filter.relayDetail'),
    })),
  ];
  const computerOptions: UsageFilterOption[] = [
    { value: 'all', label: t('providerGroup.usage.filter.allComputers') },
    ...memberKeys.map((key) => {
      const label = computerLabel(key);
      return { value: key, label: label.name, detail: label.source };
    }),
  ];
  const rangeOptions: UsageFilterOption[] = [
    ...(['all', '30d', '7d', 'today'] as const).map((value) => ({ value, label: t(`usageHistory.range.${value}`) })),
    ...(range.startsWith('day:') ? [{ value: range, label: rangeLabel }] : []),
  ];

  const chartRows = useMemo(
    () => filterUsageRows(rows, { range: 'all', todayKey: '', party, computer }, { range: true }),
    [computer, party, rows],
  );
  const series = useMemo(() => chartRows.flatMap((row) => row.day === null ? [] : [{
    day: row.day,
    key: stack === 'party' ? row.party : stack === 'computer' ? currentComputerKey(memberKeys, row.computer) ?? UNATTRIBUTED : modelKeyOf(row),
    tokens: modelTokenTotal(row),
  }]), [chartRows, memberKeys, stack]);
  const seriesOrder = useMemo(() => stack === 'party'
    ? parties.map((item) => item.key)
    : stack === 'computer'
      ? computers.map((key) => key ?? UNATTRIBUTED)
      : modelOrder, [computers, modelOrder, parties, stack]);
  const seriesLabel = useCallback(
    (key: string) => stack === 'party'
      ? parties.find((item) => item.key === key)?.name ?? key
      : stack === 'computer'
        ? computerLabel(key === UNATTRIBUTED ? null : key).name
        : formatModelShort(modelNames.get(key) ?? key),
    [computerLabel, modelNames, parties, stack],
  );
  const heatDays = useMemo(() => usageRowsByDay(chartRows).map((day) => ({ ...day, money: ZERO_MONEY })), [chartRows]);

  const charts = Boolean(history || sharedUsage) && rows.length > 0;
  const stackOptions = [
    { value: 'party' as const, label: t('providerGroup.usage.stack.party') },
    ...(group ? [{ value: 'computer' as const, label: t('providerGroup.usage.stack.computer') }] : []),
    { value: 'model' as const, label: t('providerGroup.usage.stack.model') },
  ];
  const breakdownSubtitle = [
    rangeLabel,
    ...(breakdown !== 'party' && party !== 'all' ? [parties.find((item) => item.key === party)?.name] : []),
    ...(breakdown !== 'computer' && computer !== 'all' ? [computerLabel(computer).name] : []),
  ].filter(Boolean).join(' · ');

  return (
    <section className="usage-history-charts mt-8 shrink-0" aria-labelledby="provider-usage-title">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h3 id="provider-usage-title" className={SETTINGS_SECTION_TITLE_CLASS}>
          {t('providerGroup.usage.title')}
        </h3>
        <div className="flex min-w-0 flex-wrap items-center gap-2" data-testid="provider-usage-filters">
          <UsageFilterSelect
            value={party}
            options={partyOptions}
            onValueChange={setParty}
            ariaLabel={t('providerGroup.usage.filter.partyAria')}
            className="w-[168px]"
          />
          {group && (
            <UsageFilterSelect
              value={computer}
              options={computerOptions}
              onValueChange={setComputer}
              ariaLabel={t('providerGroup.usage.filter.computerAria')}
              className="w-[168px]"
            />
          )}
          {!legacy && (
            <>
              <UsageFilterSelect
                value={range}
                options={rangeOptions}
                onValueChange={(value) => setRange(value as UsageHistoryRange)}
                ariaLabel={t('usageHistory.range.ariaLabel')}
                className="w-[148px]"
              />
              <Input
                type="date"
                size="md"
                aria-label={t('usageHistory.range.date')}
                className="w-[148px] max-w-full"
                value={selectedDay ?? ''}
                max={todayKey || undefined}
                disabled={!todayKey}
                onChange={(day) => {
                  if (!todayKey) return;
                  if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day <= todayKey) handleDayClick(day);
                  else if (!day) setRange('30d');
                }}
              />
            </>
          )}
        </div>
      </div>

      {status === 'loading' && !history && !sharedUsage ? (
        <p role="status" className="-mt-1 mb-3 inline-flex items-center gap-1.5 text-12 text-[var(--text-tertiary)]">
          <Spinner icon={RefreshCw} size={11} className="opacity-70" />
          {t('providerShare.manage.loading')}
        </p>
      ) : status === 'failed' && !history ? (
        <ErrorNotice role="alert" className="-mt-1 mb-3" message={t('providerGroup.usage.loadFailed')} />
      ) : legacy ? (
        <p role="status" className="-mt-1 mb-3 text-12 text-[var(--text-tertiary)]">
          {t('providerGroup.usage.legacyNote', { device: selfDeviceName ?? t('providerGroup.usage.unknownDevice') })}
        </p>
      ) : (sharedUsage ?? history)?.coverageStart ? (
        <p className="-mt-1 mb-3 text-12 text-[var(--text-tertiary)]">
          {t('providerGroup.usage.coverage', { date: time.date(Date.parse(`${(sharedUsage ?? history)!.coverageStart}T12:00:00`)) })}
        </p>
      ) : null}

      <UsageCard title={t('usageHistory.summary.title')}>
        <div className="flex flex-wrap gap-2" data-testid="provider-usage-summary">
          {showToday && (
            <StatCell value={todayTokens > 0 ? formatShareTokens(todayTokens) : NONE} label={t('usageHistory.stats.todayTokens')} />
          )}
          <StatCell
            value={summary.tokens > 0 ? formatShareTokens(summary.tokens) : NONE}
            label={t('usageHistory.stats.totalTokensInRange', { range: rangeLabel })}
          />
          <StatCell value={summary.amount ? formatShareMoney(summary.amount) : NONE} label={t('providerGroup.usage.summary.amount')} />
          <StatCell value={usedParties > 0 ? String(usedParties) : NONE} label={t('providerGroup.usage.summary.people')} />
          {group && (
            <StatCell value={usedComputers > 0 ? String(usedComputers) : NONE} label={t('providerGroup.usage.summary.computers')} />
          )}
          <StatCell value={usedModels > 0 ? String(usedModels) : NONE} label={t('usageHistory.stats.models')} />
        </div>
      </UsageCard>

      {charts && (
        <UsageCard title={t('usageHistory.heatmap.title')} subtitle={t('usageHistory.heatmap.subtitle', { count: heatmapWeeks })}>
          <UsageHeatmap
            fillWidth
            days={heatDays}
            todayKey={todayKey}
            windowDays="auto"
            metric="tokens"
            selectedDay={selectedDay}
            onDayClick={handleDayClick}
            onVisibleWeeksChange={setHeatmapWeeks}
          />
        </UsageCard>
      )}

      <UsageBreakdownCard
        key={providerId}
        dimension={breakdown}
        panelId={`${breakdownId}-panel`}
        title={(
          <SegmentedControl
            role="tablist"
            value={breakdown}
            onValueChange={setBreakdown}
            aria-label={t('providerGroup.usage.title')}
            options={stackOptions.map((option) => ({
              ...option,
              id: `${breakdownId}-${option.value}`,
              'aria-controls': `${breakdownId}-panel`,
            }))}
            density="sm"
          />
        )}
        subtitle={breakdownSubtitle}
      >
        <div
          id={`${breakdownId}-panel`}
          role="tabpanel"
          aria-labelledby={`${breakdownId}-${breakdown}`}
          tabIndex={0}
          className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
        >
          {breakdown === 'party' ? (
            <PartyTable
              parties={parties}
              rows={rows}
              filter={filter}
              rangeLabel={rangeLabel}
              showToday={showToday}
              showComputers={Boolean(group)}
              colorOf={partyColor}
              selected={party}
              onToggle={toggleParty}
              memberActions={memberActions}
              ownerActions={ownerActions}
              time={time}
            />
          ) : breakdown === 'computer' ? (
            <ComputerTable
              groupKeys={memberKeys}
              rows={rows}
              filter={filter}
              rangeLabel={rangeLabel}
              showToday={showToday}
              labelOf={computerLabel}
              colorOf={computerColor}
              selected={computer}
              onToggle={toggleComputer}
            />
          ) : (
            <>
              <ModelTable rows={inRange} order={modelOrder} colorOf={modelColor} rangeLabel={rangeLabel} />
              <p className="mt-2 text-12 text-[var(--text-tertiary)]">{t('providerShare.manage.members.estimateNote')}</p>
            </>
          )}
        </div>
      </UsageBreakdownCard>

      {(history || sharedUsage) && rows.length === 0 && (
        <p className="mb-3.5 text-center text-13 text-[var(--text-tertiary)]">{t('usageHistory.empty')}</p>
      )}

      {charts && (
        <>
          <UsageCard
            title={t('usageHistory.daily.title')}
            right={(
              <SegmentedControl
                value={stack}
                onValueChange={setStack}
                aria-label={t('providerGroup.usage.stack.aria')}
                options={stackOptions}
                density="sm"
              />
            )}
          >
            <UsageSeriesBars
              daily={series}
              order={seriesOrder}
              labelOf={seriesLabel}
              todayKey={todayKey}
              selectedDay={selectedDay}
              highlightRecentWeek={range === '7d'}
              onDayClick={handleDayClick}
            />
          </UsageCard>
        </>
      )}
    </section>
  );
}

function UsageCard({
  title,
  subtitle,
  right,
  children,
}: {
  title: ReactNode;
  subtitle?: string;
  right?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="mb-3.5 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4">
      <div className="mb-3 flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1">
        <div className="min-w-0 text-14 font-medium text-[var(--text-primary)]">{title}</div>
        {subtitle ? <span className="text-12 text-[var(--text-tertiary)]">{subtitle}</span> : null}
        {right ? <div className="ml-auto min-w-0 max-w-full">{right}</div> : null}
      </div>
      {children}
    </div>
  );
}

const UsageSearchContext = createContext({ query: '', clear: () => {} });

function UsageBreakdownCard({ dimension, panelId, title, subtitle, children }: {
  dimension: StackBy;
  panelId: string;
  title: ReactNode;
  subtitle: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const [queries, setQueries] = useState({ party: '', computer: '', model: '' });
  const value = queries[dimension];
  const setValue = (next: string) => setQueries((current) => ({ ...current, [dimension]: next }));
  const clear = () => {
    setValue('');
    input.current?.focus();
  };
  const label = t(`providerGroup.usage.search.${dimension}`);
  return (
    <UsageCard
      title={title}
      subtitle={subtitle}
      right={(
        <SearchInput
          role="searchbox"
          ariaLabel={label}
          aria-controls={panelId}
          placeholder={label}
          className="w-52 max-w-full"
          inputRef={input}
          value={value}
          onChange={setValue}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || !value || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            clear();
          }}
        />
      )}
    >
      <UsageSearchContext.Provider value={{ query: value.trim().toLowerCase(), clear }}>
        {children}
      </UsageSearchContext.Provider>
    </UsageCard>
  );
}

function UsageRows<T>({ items, columns, fields, children }: {
  items: readonly T[];
  columns: number;
  fields: (item: T) => (string | null | undefined)[];
  children: (item: T) => ReactNode;
}) {
  const { t } = useTranslation();
  const { query, clear } = useContext(UsageSearchContext);
  const visible = query ? items.filter((item) => fields(item).some((field) => field?.toLowerCase().includes(query))) : items;
  return (
    <tbody>
      {visible.map(children)}
      {query && visible.length === 0 && (
        <tr>
          <td colSpan={columns}>
            <div className="sticky left-0 flex min-h-24 w-[100cqw] flex-wrap items-center justify-center gap-2 text-13 text-[var(--text-secondary)]">
              <span role="status">{t('providerGroup.usage.search.empty')}</span>
              <Button variant="secondary" size="sm" onClick={clear}>{t('commonUi.clearSearch')}</Button>
            </div>
          </td>
        </tr>
      )}
    </tbody>
  );
}

function StatCell({ value, label }: { value: string; label: string }) {
  return (
    <div className="flex min-w-[96px] flex-1 flex-col gap-0.5 rounded-lg bg-[var(--surface-chip)] px-3 py-2">
      <span className="break-words text-16 font-medium leading-[1.4] tabular-nums text-[var(--text-primary)]">{value}</span>
      <span className="mt-auto break-words text-12 leading-[1.5] text-[var(--text-secondary)]">{label}</span>
    </div>
  );
}

function ShareStrip({ items }: { items: Array<{ key: string; tokens: number; color: string }> }) {
  const total = items.reduce((sum, item) => sum + item.tokens, 0);
  if (!(total > 0)) return null;
  return (
    <div aria-hidden="true" className="mb-3 flex h-2 overflow-hidden rounded-[2px]">
      {items.filter((item) => item.tokens > 0).map((item) => (
        <div key={item.key} style={{ width: `${(item.tokens / total) * 100}%`, backgroundColor: item.color }} />
      ))}
    </div>
  );
}

const ROW_CLASS = 'cursor-pointer transition-colors motion-reduce:transition-none hover:bg-[var(--surface-hover)]';
const NAME_BUTTON_CLASS =
  'min-w-0 truncate rounded-sm text-left font-medium text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';

function PartyTable({
  parties,
  rows,
  filter,
  rangeLabel,
  showToday,
  showComputers,
  colorOf,
  selected,
  onToggle,
  memberActions,
  ownerActions,
  time,
}: {
  parties: readonly UsageParty[];
  rows: readonly ProviderUsageRow[];
  filter: ProviderUsageFilter;
  rangeLabel: string;
  showToday: boolean;
  showComputers: boolean;
  colorOf: (key: string) => string;
  selected: string;
  onToggle: (key: string) => void;
  memberActions?: ProviderShareMemberActions;
  ownerActions?: { disabled?: boolean; onOpen: (trigger: HTMLButtonElement | null) => void };
  time: ShareTimeFormat;
}) {
  const { t } = useTranslation();
  const byParty = groupUsageRows(filterUsageRows(rows, filter, { party: true }), (row) => row.party);
  const todayByParty = groupUsageRows(filterUsageRows(rows, { ...filter, range: 'today' }, { party: true }), (row) => row.party);
  const items = parties.map((party) => {
    const list = byParty.get(party.key) ?? [];
    return {
      party,
      list,
      totals: summarizeUsageRows(list),
      today: summarizeUsageRows(todayByParty.get(party.key) ?? []).tokens,
      computers: new Set(list.filter((row) => row.computer !== null && modelTokenTotal(row) > 0).map((row) => row.computer)).size,
      color: colorOf(party.key),
    };
  });
  const total = items.reduce((sum, item) => sum + item.totals.tokens, 0);
  const actionColumn = parties.some((party) => party.member) || Boolean(ownerActions && parties.some((party) => party.key === SELF_PARTY));
  const columns = 6 + (showToday ? 1 : 0) + (showComputers ? 1 : 0) + (actionColumn ? 1 : 0);
  return (
    <>
      <ShareStrip items={items.map((item) => ({ key: item.party.key, tokens: item.totals.tokens, color: item.color }))} />
      <div className="overflow-x-auto [container-type:inline-size]">
        <table className="w-full min-w-[760px] border-collapse">
          <thead>
            <tr>
              <th className={cn(TH_CLASS, FIRST_COL_CLASS, 'min-w-64 text-left')}>{t('providerGroup.usage.byParty.col.party')}</th>
              <th className={TH_CLASS}>{t('usageHistory.byAgent.col.totalInRange', { range: rangeLabel })}</th>
              <th className={TH_CLASS}>{t('usageHistory.byAgent.col.share')}</th>
              {showToday && <th className={TH_CLASS}>{t('usageHistory.byAgent.col.today')}</th>}
              <th className={TH_CLASS} title={t('usageHistory.cacheHitTooltip')}>{t('usageHistory.byModel.col.hitRate')}</th>
              <th className={TH_CLASS}>{t('providerShare.manage.members.table.amount')}</th>
              <th className={TH_CLASS} title={t('providerGroup.usage.col.unitPriceTooltip')}>{t('providerGroup.usage.col.unitPrice')}</th>
              {showComputers && <th className={TH_CLASS}>{t('providerGroup.usage.byParty.col.computers')}</th>}
              {actionColumn && <th className={cn(TH_CLASS, 'w-10')} aria-label={t('providerGroup.usage.byParty.col.actions')} />}
            </tr>
          </thead>
          <UsageRows
            items={items}
            columns={columns}
            fields={({ party }) => [party.name, party.member?.displayName, party.member?.memberId]}
          >
            {({ party, totals, today, computers, color }) => {
              const { member } = party;
              const paused = member?.status === 'paused';
              const used = totals.tokens > 0;
              const isSelected = selected === party.key;
              const hasReshares = (member?.reshares ?? []).some((reshare) => reshare.state !== 'pending');
              const lastUsed = party.lastUsedAt
                ? t('providerShare.manage.members.lastUsed', { time: time.relative(party.lastUsedAt) })
                : t('providerShare.manage.members.neverUsed');
              const activity = member
                ? `${t('providerShare.manage.members.joined', { date: time.date(Date.parse(member.joinedAt)) })} · ${lastUsed}`
                : lastUsed;
              const toggleLabel = isSelected
                ? t('providerGroup.usage.focus.clear')
                : t('providerGroup.usage.focus.only', { name: party.name });
              const tdClass = cn(TD_CLASS, hasReshares && 'border-b-0');
              return (
                <Fragment key={party.key}>
                  <tr
                    data-testid="provider-usage-row"
                    data-usage-party={party.key}
                    data-selected={isSelected || undefined}
                    className={cn(ROW_CLASS, isSelected && 'bg-[var(--surface-chip)]')}
                    onClick={() => onToggle(party.key)}
                  >
                    <td className={cn(tdClass, FIRST_COL_CLASS, 'text-left')}>
                      <div className="flex min-w-0 items-center gap-2.5">
                        <Swatch color={color} />
                        {party.person ? (
                          <ShareAvatar
                            displayName={party.person.displayName}
                            avatarUrl={party.person.avatarUrl}
                            size="sm"
                            className={cn(paused && 'opacity-70')}
                          />
                        ) : (
                          <span
                            aria-hidden="true"
                            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]"
                          >
                            <Monitor size={14} />
                          </span>
                        )}
                        <div className={cn('flex min-w-0 flex-col gap-0.5', paused && 'opacity-70')}>
                          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 whitespace-normal">
                            <Tip text={toggleLabel}>
                              <button
                                type="button"
                                aria-pressed={isSelected}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  onToggle(party.key);
                                }}
                                className={NAME_BUTTON_CLASS}
                              >
                                {party.name}
                              </button>
                            </Tip>
                            <span className="text-12 text-[var(--text-secondary)]">{party.tag}</span>
                            {member && <ShareMemberStatus member={member} />}
                          </div>
                          {member?.note && (
                            <span className="truncate text-12 leading-[1.5] text-[var(--text-secondary)]" title={member.displayName}>
                              {t('providerShare.manage.memberNote.username', { name: member.displayName })}
                            </span>
                          )}
                          <span className="truncate text-12 text-[var(--text-secondary)]" title={activity}>
                            {activity}
                          </span>
                          {member?.tokenLimit?.enabled && member.tokenLimit.limitTokens !== null && (
                            <span className="truncate text-12 tabular-nums text-[var(--text-secondary)]">
                              {member.tokenLimit.usedTokens !== null
                                ? t('providerShare.memberTokenLimit.rowSummary', {
                                    used: formatShareTokens(member.tokenLimit.usedTokens),
                                    limit: formatShareTokens(member.tokenLimit.limitTokens),
                                  })
                                : t('providerShare.memberTokenLimit.rowSummaryUnavailable', {
                                    limit: formatShareTokens(member.tokenLimit.limitTokens),
                                  })}
                            </span>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className={cn(tdClass, used && 'text-[var(--text-primary)]')}>{used ? formatShareTokens(totals.tokens) : NONE}</td>
                    {used && total > 0 ? <ShareCell share={totals.tokens / total} color={color} /> : <td className={tdClass}>{NONE}</td>}
                    {showToday && (
                      <td className={cn(tdClass, 'text-[var(--text-tertiary)]')}>{today > 0 ? formatShareTokens(today) : NONE}</td>
                    )}
                    <td className={tdClass}>{totals.cacheHitRate === null ? NONE : formatUsagePercent(totals.cacheHitRate)}</td>
                    <td className={cn(tdClass, used && 'text-[var(--text-primary)]')}>
                      {totals.amount ? formatShareMoney(totals.amount) : NONE}
                    </td>
                    <td className={tdClass}>{formatShareUnitPrice(totals.pricedAmount, totals.pricedTokens) ?? NONE}</td>
                    {showComputers && (
                      <td className={cn(tdClass, 'text-[var(--text-tertiary)]')}>{computers > 0 ? computers : NONE}</td>
                    )}
                    {actionColumn && (
                      <td className={cn(tdClass, 'w-10 pl-1')} onClick={(event) => event.stopPropagation()}>
                        {member && memberActions && (
                          <ShareMemberMenu
                            member={member}
                            disabled={memberActions.busy(member.memberId)}
                            onTogglePause={() => memberActions.onTogglePause(member)}
                            onRemove={() => memberActions.onRemove(member)}
                            onEditNote={(trigger) => memberActions.onEditNote(member, trigger)}
                            onModelAccess={memberActions.onModelAccess ? (trigger) => memberActions.onModelAccess!(member, trigger) : undefined}
                            onTokenLimit={memberActions.onTokenLimit ? (trigger) => memberActions.onTokenLimit!(member, trigger) : undefined}
                          />
                        )}
                        {!member && party.key === SELF_PARTY && ownerActions && (
                          <ShareOwnerMenu disabled={ownerActions.disabled} onOpen={ownerActions.onOpen} />
                        )}
                      </td>
                    )}
                  </tr>
                  {member && memberActions && hasReshares && (
                    <tr data-usage-party-extra={party.key}>
                      <td colSpan={columns} className="border-b border-[var(--border-default)] pb-3 pl-14 pr-3">
                        <ShareMemberReshares member={member} actions={memberActions} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            }}
          </UsageRows>
        </table>
      </div>
    </>
  );
}

function ComputerTable({
  groupKeys,
  rows,
  filter,
  rangeLabel,
  showToday,
  labelOf,
  colorOf,
  selected,
  onToggle,
}: {
  groupKeys: readonly string[];
  rows: readonly ProviderUsageRow[];
  filter: ProviderUsageFilter;
  rangeLabel: string;
  showToday: boolean;
  labelOf: (key: string | null) => ComputerLabel;
  colorOf: (key: string | null) => string;
  selected: string;
  onToggle: (key: string) => void;
}) {
  const { t } = useTranslation();
  const keyOf = (row: ProviderUsageRow) => currentComputerKey(groupKeys, row.computer);
  const byComputer = groupUsageRows(filterUsageRows(rows, filter, { computer: true }), keyOf);
  const todayByComputer = groupUsageRows(filterUsageRows(rows, { ...filter, range: 'today' }, { computer: true }), keyOf);
  const computers = [...groupKeys, ...(byComputer.has(null) ? [null] : [])];
  const items = computers
    .map((key) => {
      const list = byComputer.get(key) ?? [];
      return {
        key,
        label: labelOf(key),
        totals: summarizeUsageRows(list),
        today: summarizeUsageRows(todayByComputer.get(key) ?? []).tokens,
        parties: new Set(list.filter((row) => modelTokenTotal(row) > 0).map((row) => row.party)).size,
        color: colorOf(key),
      };
    })
    .filter((item) => item.totals.tokens > 0 || item.totals.amount !== null || (item.key !== null && groupKeys.includes(item.key)));
  const total = items.reduce((sum, item) => sum + item.totals.tokens, 0);
  return (
    <>
      <ShareStrip items={items.map((item) => ({ key: item.key ?? UNATTRIBUTED, tokens: item.totals.tokens, color: item.color }))} />
      <div className="overflow-x-auto [container-type:inline-size]">
        <table className="w-full min-w-[720px] border-collapse">
          <thead>
            <tr>
              <th className={cn(TH_CLASS, FIRST_COL_CLASS, 'min-w-60 text-left')}>{t('providerGroup.usage.byComputer.col.computer')}</th>
              <th className={TH_CLASS}>{t('usageHistory.byAgent.col.totalInRange', { range: rangeLabel })}</th>
              <th className={TH_CLASS}>{t('usageHistory.byAgent.col.share')}</th>
              {showToday && <th className={TH_CLASS}>{t('usageHistory.byAgent.col.today')}</th>}
              <th className={TH_CLASS} title={t('usageHistory.cacheHitTooltip')}>{t('usageHistory.byModel.col.hitRate')}</th>
              <th className={TH_CLASS}>{t('providerShare.manage.members.table.amount')}</th>
              <th className={TH_CLASS} title={t('providerGroup.usage.col.unitPriceTooltip')}>{t('providerGroup.usage.col.unitPrice')}</th>
              <th className={TH_CLASS}>{t('providerGroup.usage.byComputer.col.parties')}</th>
            </tr>
          </thead>
          <UsageRows
            items={items}
            columns={showToday ? 8 : 7}
            fields={({ label }) => [label.name, label.source, label.alias]}
          >
            {({ key, label, totals, today, parties, color }) => {
              const used = totals.tokens > 0;
              const isSelected = key !== null && selected === key;
              const Icon = key === null ? History : Monitor;
              return (
                <tr
                  key={key ?? UNATTRIBUTED}
                  data-testid="provider-usage-computer"
                  data-computer-key={key ?? ''}
                  data-selected={isSelected || undefined}
                  className={cn(
                    key !== null && ROW_CLASS,
                    isSelected && 'bg-[var(--surface-chip)]',
                    !used && 'text-[var(--text-tertiary)]',
                  )}
                  onClick={key === null ? undefined : () => onToggle(key)}
                >
                  <td className={cn(TD_CLASS, FIRST_COL_CLASS, 'text-left')}>
                    <span className="flex min-w-0 items-center gap-2">
                      <Swatch color={color} />
                      <Icon size={14} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
                      {key === null ? (
                        <span className="truncate">{label.name}</span>
                      ) : (
                        <Tip text={isSelected ? t('providerGroup.usage.focus.clear') : t('providerGroup.usage.focus.only', { name: label.name })}>
                          <button
                            type="button"
                            aria-pressed={isSelected}
                            onClick={(event) => {
                              event.stopPropagation();
                              onToggle(key);
                            }}
                            className={cn(NAME_BUTTON_CLASS, !used && 'font-normal text-[var(--text-tertiary)]')}
                          >
                            {label.name}
                          </button>
                        </Tip>
                      )}
                      {label.source && <span className="max-w-[50%] truncate text-12 text-[var(--text-secondary)]" title={label.source}>{label.source}</span>}
                    </span>
                  </td>
                  <td className={cn(TD_CLASS, used && 'text-[var(--text-primary)]')}>{used ? formatShareTokens(totals.tokens) : NONE}</td>
                  {used && total > 0 ? <ShareCell share={totals.tokens / total} color={color} /> : <td className={TD_CLASS}>{NONE}</td>}
                  {showToday && (
                    <td className={cn(TD_CLASS, 'text-[var(--text-tertiary)]')}>{today > 0 ? formatShareTokens(today) : NONE}</td>
                  )}
                  <td className={TD_CLASS}>{totals.cacheHitRate === null ? NONE : formatUsagePercent(totals.cacheHitRate)}</td>
                  <td className={cn(TD_CLASS, used && 'text-[var(--text-primary)]')}>
                    {totals.amount ? formatShareMoney(totals.amount) : NONE}
                  </td>
                  <td className={TD_CLASS}>{formatShareUnitPrice(totals.pricedAmount, totals.pricedTokens) ?? NONE}</td>
                  <td className={cn(TD_CLASS, 'text-[var(--text-tertiary)]')}>{used ? parties : NONE}</td>
                </tr>
              );
            }}
          </UsageRows>
        </table>
      </div>
    </>
  );
}

function ModelTable({
  rows,
  order,
  colorOf,
  rangeLabel,
}: {
  rows: readonly ProviderUsageRow[];
  order: readonly string[];
  colorOf: (key: string) => string;
  rangeLabel: string;
}) {
  const { t } = useTranslation();
  const items = [...groupUsageRows(rows, modelKeyOf).entries()]
    .map(([key, list]) => ({ key, kind: list[0]!.kind, model: list[0]!.model, totals: summarizeUsageRows(list) }))
    .filter((item) => item.totals.tokens > 0 || item.totals.turns > 0 || item.totals.amount !== null)
    .sort((a, b) => b.totals.tokens - a.totals.tokens || order.indexOf(a.key) - order.indexOf(b.key));
  const total = items.reduce((sum, item) => sum + item.totals.tokens, 0);
  if (items.length === 0) {
    return <p className="py-5 text-center text-13 text-[var(--text-tertiary)]">{t('providerGroup.usage.emptyRange')}</p>;
  }
  return (
    <div className="overflow-x-auto [container-type:inline-size]">
      <table className="w-full min-w-[820px] border-collapse">
        <thead>
          <tr>
            <th className={cn(TH_CLASS, FIRST_COL_CLASS, 'min-w-60 text-left')}>{t('usageHistory.byModel.col.model')}</th>
            <th className={TH_CLASS}>{t('usageHistory.byModel.col.totalInRange', { range: rangeLabel })}</th>
            <th className={TH_CLASS}>{t('usageHistory.byModel.col.share')}</th>
            <th className={TH_CLASS}>{t('usageHistory.byModel.col.input')}</th>
            <th className={TH_CLASS}>{t('usageHistory.byModel.col.output')}</th>
            <th className={TH_CLASS}>{t('usageHistory.byModel.col.cacheRead')}</th>
            <th className={TH_CLASS}>{t('usageHistory.byModel.col.cacheCreate')}</th>
            <th className={TH_CLASS} title={t('usageHistory.cacheHitTooltip')}>{t('usageHistory.byModel.col.hitRate')}</th>
            <th className={TH_CLASS}>{t('providerShare.manage.members.table.amount')}</th>
            <th className={TH_CLASS} title={t('providerGroup.usage.col.unitPriceTooltip')}>{t('providerGroup.usage.col.unitPrice')}</th>
          </tr>
        </thead>
        <UsageRows items={items} columns={10} fields={({ model, kind }) => [model, formatModelShort(model), kind]}>
          {({ key, kind, model, totals }) => {
            const color = colorOf(key);
            const used = totals.tokens > 0;
            return (
              <tr key={key} data-testid="provider-usage-model">
                <td className={cn(TD_CLASS, FIRST_COL_CLASS, 'text-left')}>
                  <span className="flex min-w-0 items-center gap-2">
                    <Swatch color={color} />
                    <span className="truncate font-medium" title={model}>{formatModelShort(model)}</span>
                    <Badge tone="outline">
                      {kind}
                    </Badge>
                  </span>
                </td>
                <td className={TD_CLASS}>{used ? formatShareTokens(totals.tokens) : NONE}</td>
                {used && total > 0 ? <ShareCell share={totals.tokens / total} color={color} /> : <td className={TD_CLASS}>{NONE}</td>}
                <td className={TD_CLASS}>{formatShareTokens(totals.inputTokens)}</td>
                <td className={TD_CLASS}>{formatShareTokens(totals.outputTokens)}</td>
                <td className={TD_CLASS}>{formatShareTokens(totals.cacheReadTokens)}</td>
                <td className={TD_CLASS}>{formatShareTokens(totals.cacheCreateTokens)}</td>
                <td className={TD_CLASS}>{totals.cacheHitRate === null ? NONE : formatUsagePercent(totals.cacheHitRate)}</td>
                <td className={TD_CLASS}>{totals.amount ? formatShareMoney(totals.amount) : NONE}</td>
                <td className={TD_CLASS}>{formatShareUnitPrice(totals.pricedAmount, totals.pricedTokens) ?? NONE}</td>
              </tr>
            );
          }}
        </UsageRows>
      </table>
    </div>
  );
}
