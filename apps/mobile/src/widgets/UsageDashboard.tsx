import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { ChevronLeft, ChevronRight } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import type {
  MobileUsageWidgetProviderBalance as ProviderBalance,
  MobileUsageWidgetRoute as Route,
  MobileUsageWidgetSnapshot as Snapshot,
} from '@cindy/maker-shared/device-link-contract';
import { buildAllComputersUsageView, type AllComputersUsageView } from './allComputersUsage';
import { MainWindowOptionButton } from '@/components/MobilePrimitives';
import { quotaOverviewSources, quotaTabs } from './usageQuota';
import { UsageQuotaColumns } from './UsageQuotaColumns';
import { CountUp, useOpeningMotion } from './usageOpeningMotion';
import { Text } from '@/components/AppText';
import { useAuth } from '@/auth/AuthContext';
import {
  automaticUsageState,
  readUsageWidgetStore,
  subscribeUsageWidgetStore,
  usageWidgetStoreForAccount,
  type UsageWidgetStore,
} from './usageWidgetSync';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';

export function useUsageWidgetStore(): UsageWidgetStore | null {
  const { user, isAuthenticated } = useAuth();
  const store = useSyncExternalStore(subscribeUsageWidgetStore, readUsageWidgetStore, () => null);
  return usageWidgetStoreForAccount(store, isAuthenticated ? user?.id : undefined);
}

export function useAutomaticUsage() {
  const { user, isAuthenticated } = useAuth();
  const store = useSyncExternalStore(subscribeUsageWidgetStore, readUsageWidgetStore, () => null);
  return automaticUsageState(store, isAuthenticated ? user?.id : undefined);
}

const STALE_AFTER_MS = 3_600_000;
function formatStaleNotice(
  snapshot: Snapshot | null,
  now: number,
  fallback: (updatedMs: number) => string,
): string | null {
  const updated = snapshot ? snapshot.updatedAtMs ?? snapshot.generatedAtMs : null;
  if (!snapshot || updated == null || now - updated < STALE_AFTER_MS) return null;
  const hours = Math.floor((now - updated) / 3_600_000);
  const template = hours < 24 ? snapshot.strings.updatedHours : snapshot.strings.updatedDays;
  return template?.replace('{{n}}', String(hours < 24 ? hours : Math.floor(hours / 24)))
    ?? fallback(updated);
}

function useStaleClock(active: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function useStaleNotice(snapshot: Snapshot | null) {
  const { t, i18n } = useTranslation();
  const updated = snapshot ? snapshot.updatedAtMs ?? snapshot.generatedAtMs : null;
  const now = useStaleClock(updated != null);
  return formatStaleNotice(
    snapshot,
    now,
    updatedMs => t('session.menu.usage.lastUpdated', { time: new Date(updatedMs).toLocaleString(i18n.language) }),
  );
}

function usageDayLabel(snapshot: Snapshot, today: string) {
  const lastDay = snapshot.usage.days.at(-1);
  const now = new Date();
  const localDay = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  return lastDay && lastDay !== localDay ? lastDay : snapshot.strings.today ?? today;
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
function compact(value: number, locale: string) {
  const unit = [{ size: 1e9, label: 'B' }, { size: 1e6, label: 'M' }, { size: 1e3, label: 'K' }]
    .find(item => value >= item.size);
  return unit ? (value / unit.size).toLocaleString(locale, { maximumFractionDigits: 1 }) + unit.label
    : value.toLocaleString(locale);
}

function chartBuckets(usage: Snapshot['usage'], colors: ThemeColors, other: string, pluginEngine: string) {
  const models = usage.models;
  if (models?.length && usage.daily.every(day =>
    day.models?.length === models.length + 1 && day.modelTokens?.length === models.length + 1)) {
    const palette = [colors.taskTagTeal, colors.taskTagPink, colors.taskTagPurple, colors.taskTagIndigo, colors.taskTagOrange];
    return [...models.map((model, index) => ({ label: model.name, color: palette[index % palette.length]!, index, rest: false })),
      { label: other, color: colors.taskTagGray, index: models.length, rest: true }]
      .map(bucket => ({ ...bucket, value: (day: Snapshot['usage']['daily'][number]) => day.modelTokens![bucket.index]! }));
  }
  return [{ label: 'Codex', color: colors.taskTagBlue, index: 1 },
    { label: 'Claude Code', color: colors.taskTagCoral, index: 0 },
    { label: 'Pi', color: colors.taskTagTeal, index: 2 },
    { label: pluginEngine, color: colors.taskTagPurple, index: 4 },
    { label: other, color: colors.taskTagGray, index: 3 }].map(bucket => ({
    ...bucket, rest: bucket.index === 3, value: (day: Snapshot['usage']['daily'][number]) => (day.tokens[bucket.index] ?? 0),
  }));
}

type ModelTotal = { name: string; tokens: number };

function usageSeries(usage: Snapshot['usage'], colors: ThemeColors, other: string, pluginEngine: string) {
  const buckets = chartBuckets(usage, colors, other, pluginEngine).map(bucket => ({ ...bucket,
    tokens: usage.daily.reduce((total, day) => total + bucket.value(day), 0) })).filter(bucket => bucket.tokens > 0);
  if (buckets.length <= 4) return { series: buckets, hidden: [] as ModelTotal[] };
  const kept = new Set(buckets.filter(bucket => !bucket.rest).sort((a, b) => b.tokens - a.tokens).slice(0, 3));
  const merged = buckets.filter(bucket => !kept.has(bucket));
  const hidden = merged.filter(bucket => !bucket.rest).map(bucket => ({ name: bucket.label, tokens: bucket.tokens }));
  const series = [...buckets.filter(bucket => kept.has(bucket)), { label: other, color: colors.taskTagGray, index: -1, rest: true,
    tokens: sum(merged.map(bucket => bucket.tokens)),
    value: (day: Snapshot['usage']['daily'][number]) => sum(merged.map(bucket => bucket.value(day))) }];
  return { series, hidden };
}

function HistoryBars({ snapshot, small = false }: { snapshot: Snapshot; small?: boolean }) {
  const { colors } = useTheme();
  const days = snapshot.usage.daily.slice(-30);
  const max = Math.max(1, ...days.map(day => sum(day.tokens)));
  const { t } = useTranslation();
  const { series } = usageSeries(snapshot.usage, colors, t('devices.usageOther'), t('models.pluginEngines.genericName'));
  const height = small ? 28 : 108;
  const average = days.length ? days.reduce((total, day) => total + sum(day.tokens), 0) / days.length : 0;
  return <View style={{ flexDirection: 'row', gap: small ? 2 : 3, height, alignItems: 'flex-end' }}>
    {days.map((day, index) => <View key={index} style={{ flex: 1, height: height * sum(day.tokens) / max,
      borderTopLeftRadius: 2, borderTopRightRadius: 2, overflow: 'hidden', flexDirection: 'column-reverse' }}>
      {series.map((item, key) => item.value(day) > 0 && <View key={key} style={{ flex: item.value(day), backgroundColor: item.color }} />)}
    </View>)}
    {!small && average > 0 && <View pointerEvents="none" style={{ position: 'absolute', left: 0, right: 0,
      bottom: height * average / max, borderTopWidth: 1, borderStyle: 'dashed', borderColor: colors.textTertiary }} />}
  </View>;
}

function TokenScope({ scope, name }: { scope: Snapshot['usage']['scope']; name?: string }) {
  const { t } = useTranslation();
  const s = useThemedStyles(styles);
  if (scope === 'local' && !name) return null;
  return <Text style={[s.meta, s.scope]} numberOfLines={1}>
    {scope === 'local' ? t('devices.usageOnlyDevice', { name }) : t('devices.presentation.home.allComputers')}
  </Text>;
}

const DRAWER_PAGE_SIZE = 4;

export function DrawerUsage({ onOpen }: { onOpen(): void }) {
  const state = useAutomaticUsage();
  const snapshot = state?.kind === 'snapshot' ? state.snapshot : null;
  const { t, i18n } = useTranslation();
  const s = useThemedStyles(styles);
  const { colors } = useTheme();
  const [allSubscriptions, setAllSubscriptions] = useState(false);
  const [page, setPage] = useState(0);
  const overviewAccounts = snapshot ? quotaOverviewSources(snapshot).filter(source => source.kind === 'subscription') : [];
  const allAccounts = snapshot ? snapshot.sources.filter(source => source.kind === 'subscription') : [];
  const showingAll = allSubscriptions && allAccounts.length > 0;
  const accounts = showingAll ? allAccounts : overviewAccounts;
  const pageCount = showingAll ? Math.max(1, Math.ceil(allAccounts.length / DRAWER_PAGE_SIZE)) : 1;
  const currentPage = Math.min(page, pageCount - 1);
  const preview = showingAll
    ? allAccounts.slice(currentPage * DRAWER_PAGE_SIZE, (currentPage + 1) * DRAWER_PAGE_SIZE)
    : accounts.slice(0, DRAWER_PAGE_SIZE);
  const activeScope = snapshot?.routing?.scopes.find(scope => scope.id === snapshot.routing?.defaultScope);
  const day = snapshot?.usage.daily.at(-1);
  const staleNotice = useStaleNotice(snapshot);
  const opening = useOpeningMotion();
  const chooseMode = (next: boolean, event: { stopPropagation?: () => void }) => {
    event.stopPropagation?.();
    if (next && allAccounts.length === 0) return;
    setAllSubscriptions(next);
    setPage(0);
  };
  const turnPage = (event: { stopPropagation?: () => void }) => {
    event.stopPropagation?.();
    setPage((currentPage + 1) % pageCount);
  };
  return <Pressable accessibilityRole="button" onPress={onOpen} testID="home.chromeDrawer.usage"
    style={({ pressed }) => [s.drawer, pressed && { backgroundColor: colors.surfaceChip }]}>
    <View style={s.between}><Text style={s.section}>{t('devices.usageTitle')}</Text>
      <ChevronRight size={iconSize.md} color={colors.textSecondary} /></View>
    {snapshot && (accounts.length > 0 || allAccounts.length > 0) ? <View style={s.compactPlans}>
      <View style={s.between}><Text style={s.meta}>{showingAll
        ? t('devices.usageAllSubscriptions')
        : activeScope?.id === 'routes' ? activeScope.label : t('devices.usagePlans')}</Text>
        <View style={s.legendItem}>
          {staleNotice && <Text style={s.stale} numberOfLines={1}>{staleNotice}</Text>}
          {!showingAll && accounts.length > preview.length && <Text style={s.meta}>+{accounts.length - preview.length}</Text>}
        </View></View>
      <View style={s.modeRow}>
        <Pressable accessibilityRole="tab" accessibilityState={{ selected: !showingAll }}
          testID="home.chromeDrawer.usage.mode.summary" onPress={event => chooseMode(false, event)}
          style={[s.modeOption, !showingAll && s.modeOptionActive]}>
          <Text numberOfLines={1} style={[s.modeLabel, !showingAll && s.modeLabelActive]}>{t('devices.usageSummary')}</Text>
        </Pressable>
        <Pressable accessibilityRole="tab" accessibilityState={{ selected: showingAll, disabled: allAccounts.length === 0 }}
          testID="home.chromeDrawer.usage.mode.all" onPress={event => chooseMode(!showingAll, event)}
          style={[s.modeOption, showingAll && s.modeOptionActive]}>
          <Text numberOfLines={1} style={[s.modeLabel, showingAll && s.modeLabelActive]}>{t('devices.usageAllSubscriptions')}</Text>
        </Pressable>
      </View>
      {preview.length > 0 && <UsageQuotaColumns sources={preview} strings={snapshot.strings} compact stale={!!staleNotice} palette="panel"
        opening={opening} locale={snapshot.locale} />}
      {showingAll && pageCount > 1 && <View style={s.pagerRow}>
        <Text style={s.meta} testID="home.chromeDrawer.usage.page">{currentPage + 1}/{pageCount}</Text>
        <Pressable accessibilityRole="button" testID="home.chromeDrawer.usage.nextPage"
          accessibilityLabel={t(currentPage + 1 >= pageCount ? 'devices.usagePageFirst' : 'devices.usagePageNext')}
          accessibilityValue={{ text: t('devices.usagePageProgress', { page: currentPage + 1, count: pageCount }) }}
          onPress={turnPage} style={s.pagerButton}>
          <Text numberOfLines={1} style={s.pagerLabel}>
            {t(currentPage + 1 >= pageCount ? 'devices.usagePageFirst' : 'devices.usagePageNext')}
          </Text>
          <ChevronRight size={iconSize.xs} color={colors.textSecondary} />
        </Pressable>
      </View>}
    </View> : null}
    {day && state?.kind === 'snapshot' ? <View style={preview.length > 0 ? s.usageDivider : undefined}>
      <View style={s.between}>
        <Text style={s.meta}>{usageDayLabel(state.snapshot, t('session.menu.usage.today'))} · {t('session.menu.usage.tokenUnit')}</Text>
        <TokenScope scope={state.snapshot.usage.scope} name={state.deviceName} />
      </View>
      <View style={s.usageStrip}>
        <Text style={s.number}><CountUp text={compact(sum(day.tokens), i18n.language)} locale={i18n.language} delay={0.2} play={opening} /></Text>
        <View style={s.spark}><HistoryBars snapshot={state.snapshot} small /></View>
      </View>
    </View> : null}
    {!snapshot ? <Text style={s.meta}>
      {t(state?.kind === 'update-desktop' ? 'devices.usageUpdateDesktop' : 'devices.usageWaiting')}
    </Text> : null}
  </Pressable>;
}

function dailyEstimateLabel(
  day: Snapshot['usage']['daily'][number],
  money: (amount: number) => string,
  t: (key: string) => string,
) {
  const quote = day.acpEstimate;
  const actual = day.acpPaid;
  const hasQuote = typeof quote === 'number' && Number.isFinite(quote) && quote >= 0;
  const hasActual = typeof actual === 'number' && Number.isFinite(actual) && actual >= 0;
  const value = sum(day.money) + (hasQuote ? quote : 0) + (hasActual ? actual : 0);
  const missing = day.acpMissingPrice ?? (!(hasQuote || hasActual) && (day.tokens[4] ?? 0) > 0);
  if (missing && !(hasQuote || hasActual) && value === 0) return t('session.menu.usage.estimateUnavailable');
  const formatted = value > 0 && value < 0.01 ? '<' + money(0.01) : money(value);
  return missing ? formatted + ' · ' + t('session.menu.usage.partialEstimate') : formatted;
}

function OtherModels({ total, hidden, tail, children }: {
  total: number; hidden: ModelTotal[]; tail?: ModelTotal[]; children: React.ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const s = useThemedStyles(styles);
  const rows = [...hidden];
  if (expanded) {
    let missing = total - sum(hidden.map(row => row.tokens));
    if (Array.isArray(tail) && tail.every(row => typeof row?.name === 'string' && row.name.trim()
      && Number.isFinite(row.tokens) && row.tokens > 0)) {
      const reported = sum(tail.map(row => row.tokens));
      if (reported <= missing) {
        rows.push(...tail);
        missing -= reported;
      }
    }
    rows.sort((a, b) => b.tokens - a.tokens);
    if (missing > 0) rows.push({ name: t('message.usageCost.unavailable'), tokens: missing });
  }
  return <View>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setExpanded(value => !value)}
      style={[s.between, s.otherToggle]}>
      {children}
      <ChevronRight size={iconSize.sm} color={colors.textSecondary} style={expanded ? s.expanded : undefined} />
    </Pressable>
    {expanded && <View style={s.details}>
      {rows.map(({ name, tokens }, index) => <View key={index} style={s.between}>
        <Text style={[s.meta, s.modelName]}>{name}</Text>
        <Text style={s.meta}>{compact(tokens, i18n.language)}</Text>
      </View>)}
    </View>}
  </View>;
}

function UsageTokenCard({ snapshot, name }: { snapshot: Snapshot; name?: string }) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const s = useThemedStyles(styles);
  const { usage, strings } = snapshot;
  const day = usage.daily.at(-1);
  const money = (amount: number) => snapshot.moneySymbol + amount.toLocaleString(i18n.language, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const { series: grouped, hidden } = usageSeries(usage, colors, t('devices.usageOther'), t('models.pluginEngines.genericName'));
  const series = [...grouped].sort((a, b) => (a.index < 0 ? 1 : b.index < 0 ? -1 : b.tokens - a.tokens));
  const periodTotal = usage.daily.reduce((total, item) => total + sum(item.tokens), 0);
  return <View style={s.card}>
    <View style={s.between}><Text style={s.section}>{usageDayLabel(snapshot, t('session.menu.usage.today'))}</Text>
      <TokenScope scope={usage.scope} name={name} /></View>
    {day ? <>
      <View><Text style={s.hero}>{compact(sum(day.tokens), i18n.language)} <Text style={s.meta}>{t('session.menu.usage.tokenUnit')}</Text></Text>
        <Text style={s.meta}>{t('session.menu.usage.estimatedValue')} {dailyEstimateLabel(day, money, t)} · {t('session.menu.usage.actualCost')} {money(day.paid)}</Text></View>
      <View>{strings.dailyAverage && <Text style={[s.meta, { textAlign: 'right', marginBottom: spacing.sm }]}>
        {strings.dailyAverage} {compact(periodTotal / usage.daily.length, i18n.language)} {t('session.menu.usage.tokenUnit')}</Text>}
        <HistoryBars snapshot={snapshot} />
        <View style={s.between}><Text style={s.meta}>{usage.days.at(-Math.min(30, usage.days.length))}</Text><Text style={s.meta}>{usage.days.at(-1)}</Text></View></View>
      <View style={s.breakdown}>
        <View style={s.between}><Text style={s.section}>{t('session.menu.usage.totalTokens')}</Text>
          <Text style={s.section}>{compact(periodTotal, i18n.language)}</Text></View>
        {series.map(item => {
          const label = <>
            <View style={[s.legendItem, s.modelName]}><View style={{ width: 8, height: 8, borderRadius: radius.pill, backgroundColor: item.color }} />
              <Text style={[s.meta, s.modelName]}>{item.label}</Text></View>
            <Text style={s.meta}>{Math.round(item.tokens / periodTotal * 100)}% · {compact(item.tokens, i18n.language)}</Text>
          </>;
          return item.rest
            ? <OtherModels key={item.index} total={item.tokens} hidden={hidden} tail={usage.otherModelTokens}>{label}</OtherModels>
            : <View key={item.index} style={s.between}>{label}</View>;
        })}
      </View>
    </> : <Text style={s.meta}>{t('session.menu.usage.unavailable')}</Text>}
  </View>;
}

function QuotaBrowser({ snapshot, accounts, stale }: {
  snapshot: Snapshot; accounts: Snapshot['sources']; stale: boolean;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const s = useThemedStyles(styles);
  const [selection, setSelection] = useState<{ scope: string; path: string[] }>();
  const tabs = quotaTabs(snapshot, accounts);
  const active = tabs.find(tab => tab.id === selection?.scope)
    ?? tabs.find(tab => tab.id === snapshot.routing?.defaultScope) ?? tabs[0];
  let rows: Route[] = active?.sources ?? accounts;
  const path: Route[] = [];
  if (active && selection?.scope === active.id) {
    for (const id of selection.path) {
      const node = rows.find(row => row.id === id);
      if (!node?.children?.length) break;
      path.push(node);
      rows = node.children;
    }
  }
  const parent = path.at(-1);
  const navigate = (nodes: Route[]) => {
    if (active) setSelection({ scope: active.id, path: nodes.map(node => node.id) });
  };
  return <>
    {tabs.length > 1 && <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.tabs}>
      {tabs.map(tab => <MainWindowOptionButton key={tab.id} label={tab.label} accessibilityRole="tab"
        testID={`usage.quota.${tab.id}`} selected={tab === active}
        onPress={() => setSelection({ scope: tab.id, path: [] })} />)}
    </ScrollView>}
    {parent && <Pressable accessibilityRole="button" testID="usage.quota.back"
      accessibilityLabel={t('shared.back')} onPress={() => navigate(path.slice(0, -1))} style={s.back}>
      <ChevronLeft size={iconSize.md} color={colors.textPrimary} />
      <Text numberOfLines={1} style={s.deviceName}>{parent.title ?? parent.name}</Text>
      <Text style={s.meta}>{parent.value}{parent.unit}</Text>
    </Pressable>}
    <UsageQuotaColumns sources={rows} strings={snapshot.strings} stale={stale}
      onOpen={node => navigate([...path, node])} />
  </>;
}

function ProviderBalances({ rows }: {
  rows?: (ProviderBalance & { deviceId?: string; deviceName?: string })[];
}) {
  const s = useThemedStyles(styles);
  const { t, i18n } = useTranslation();
  return <>{rows?.map(row => (
    <View key={JSON.stringify([row.deviceId, row.providerId, row.currency])}>
      <View style={s.between}>
        <Text style={[s.meta, { flexShrink: 1 }]}>{row.deviceName ? `${row.name} · ${row.deviceName}` : row.name}</Text>
        <Text style={s.meta}>{`${row.currency} ${row.totalBalance}`}</Text>
      </View>
      <Text style={s.meta}>{t('session.menu.usage.lastUpdated', { time: new Date(row.fetchedAtMs).toLocaleString(i18n.language) })}</Text>
    </View>
  ))}</>;
}

export function UsageDashboard({ snapshot, name }: { snapshot: Snapshot; name?: string }) {
  const { t, i18n } = useTranslation();
  const s = useThemedStyles(styles);
  const { user } = useAuth();
  const { sources } = snapshot;
  const staleNotice = useStaleNotice(snapshot);
  const accounts = sources.filter(source => source.kind === 'subscription');
  const hasQuota = accounts.length > 0 || snapshot.routing?.scopes.some(scope =>
    scope.sources.some(source => source.kind === 'subscription'));
  return <View style={{ gap: spacing.lg }}>
    {hasQuota && <View style={s.card}>
      <View style={s.between}><Text style={s.section}>{t('devices.usagePlans')}</Text>
        {staleNotice && <Text style={s.stale} numberOfLines={1}>{staleNotice}</Text>}</View>
      <QuotaBrowser snapshot={snapshot} accounts={accounts} stale={!!staleNotice} />
    </View>}
    <UsageTokenCard snapshot={snapshot} name={name} />
    {sources.filter(source => source.kind === 'balance' && (source.value != null || source.label != null)).map(source => (
      <View style={s.between} key={source.id}>
        <Text style={s.meta}>{user?.membershipKind === 'org' ? t('devices.usageBudget') : source.detail?.title || source.name}</Text>
        <Text style={s.meta}>{source.value ?? source.label}</Text>
      </View>
    ))}
    <ProviderBalances rows={snapshot.providerBalances} />
    {snapshot.updatedAtMs != null && <Text style={s.meta}>{t('session.menu.usage.lastUpdated', { time: new Date(snapshot.updatedAtMs).toLocaleString(i18n.language) })}</Text>}
  </View>;
}

export function AllComputersUsageDashboard({
  store,
  view: providedView,
}: {
  store?: UsageWidgetStore | null;
  view?: AllComputersUsageView;
}) {
  const { t, i18n } = useTranslation();
  const s = useThemedStyles(styles);
  const { user } = useAuth();
  const view = useMemo(
    () => providedView ?? buildAllComputersUsageView(store ?? null),
    [providedView, store],
  );
  const now = useStaleClock(view.planSections.length > 0);
  if (view.snapshotCount === 0) return null;
  const showPlansCard = view.planSections.length > 0
    || view.outdatedDevices.length > 0
    || view.waitingDevices.length > 0;
  const staleFallback = (updatedMs: number) =>
    t('session.menu.usage.lastUpdated', { time: new Date(updatedMs).toLocaleString(i18n.language) });
  return <View style={{ gap: spacing.lg }} testID="usage.all.dashboard">
    {showPlansCard && <View style={s.card} testID="usage.all.plansCard">
      <Text style={s.section}>{t('devices.usagePlans')}</Text>
      {view.planSections.map((section, index) => {
        const staleNotice = formatStaleNotice(section.snapshot, now, staleFallback);
        return <View
          key={section.deviceId}
          style={[s.deviceSection, index > 0 && s.deviceSectionDivider]}
          testID={`usage.all.device.${section.deviceId}`}
        >
          <View style={s.between}>
            <Text style={s.deviceName} numberOfLines={1}>{section.deviceName}</Text>
            {staleNotice && <Text style={s.stale} numberOfLines={1}>{staleNotice}</Text>}
          </View>
          <QuotaBrowser snapshot={section.snapshot} accounts={section.sources} stale={!!staleNotice} />
        </View>;
      })}
      {(view.outdatedDevices.length > 0 || view.waitingDevices.length > 0) && (
        <View style={[s.notices, view.planSections.length > 0 && s.deviceSectionDivider]}>
          {view.outdatedDevices.length > 0 && (
            <Text style={s.meta} testID="usage.all.outdatedNotice">
              {t('devices.usageAllOutdatedNotice', { names: view.outdatedDevices.map(d => d.name).join(' · ') })}
            </Text>
          )}
          {view.waitingDevices.length > 0 && (
            <Text style={s.meta} testID="usage.all.waitingNotice">
              {t('devices.usageAllWaitingNotice', { names: view.waitingDevices.map(d => d.name).join(' · ') })}
            </Text>
          )}
        </View>
      )}
    </View>}
    {view.tokenCard && <UsageTokenCard snapshot={view.tokenCard.snapshot} name={view.tokenCard.deviceName} />}
    {view.balances.map((item) => {
      const baseTitle = user?.membershipKind === 'org'
        ? t('devices.usageBudget')
        : (item.source.detail?.title || item.source.name);
      const label = item.disambiguateDevice && item.deviceName ? `${baseTitle} · ${item.deviceName}` : baseTitle;
      return <View style={s.between} key={item.key}>
        <Text style={s.meta}>{label}</Text>
        <Text style={s.meta}>{item.source.value ?? item.source.label}</Text>
      </View>;
    })}
    <ProviderBalances rows={view.providerBalances} />
    {view.latestUpdatedAtMs != null && (
      <Text style={s.meta}>{t('session.menu.usage.lastUpdated', { time: new Date(view.latestUpdatedAtMs).toLocaleString(i18n.language) })}</Text>
    )}
  </View>;
}

const styles = (c: ThemeColors) => StyleSheet.create({
  card: { backgroundColor: c.surfaceElevated, borderWidth: StyleSheet.hairlineWidth, borderColor: c.borderTranslucent, borderRadius: radius.container, paddingHorizontal: spacing.lg, paddingVertical: spacing.xl, gap: spacing.lg },
  drawer: { backgroundColor: c.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: c.borderTranslucent, borderRadius: radius.container, padding: spacing.lg, gap: spacing.md },
  between: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: spacing.sm },
  tabs: { flexDirection: 'row', gap: spacing.sm, alignItems: 'center' },
  back: { flexDirection: 'row', gap: spacing.xs, alignItems: 'center', minHeight: 44 },
  scope: { flexShrink: 1, textAlign: 'right' },
  usageStrip: { flexDirection: 'row', alignItems: 'flex-end', gap: spacing.xl },
  spark: { flex: 1, paddingBottom: spacing.xs },
  compactPlans: { gap: spacing.sm },
  modeRow: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', padding: 2, borderRadius: radius.pill, backgroundColor: c.surfaceChip },
  modeOption: { minHeight: 32, paddingHorizontal: spacing.sm, paddingVertical: spacing.xs, borderRadius: radius.pill, justifyContent: 'center', flexShrink: 1 },
  modeOptionActive: { backgroundColor: c.surfaceElevated },
  modeLabel: { fontSize: typeScale.micro, lineHeight: lineHeight.micro, fontWeight: fontWeight.medium, color: c.textSecondary },
  modeLabelActive: { color: c.textPrimary },
  pagerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: spacing.sm },
  pagerButton: { flexDirection: 'row', alignItems: 'center', gap: 2, minHeight: 36, paddingHorizontal: spacing.sm, borderRadius: radius.pill, backgroundColor: c.surfaceChip, flexShrink: 1 },
  pagerLabel: { fontSize: typeScale.micro, lineHeight: lineHeight.micro, fontWeight: fontWeight.medium, color: c.textPrimary, flexShrink: 1 },
  usageDivider: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: c.borderTranslucent, paddingTop: spacing.sm },
  deviceSection: { gap: spacing.md },
  deviceSectionDivider: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: c.borderTranslucent, paddingTop: spacing.lg },
  deviceName: { fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.semibold, color: c.textPrimary, flexShrink: 1 },
  notices: { gap: spacing.xs },
  section: { fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.semibold, color: c.textPrimary },
  meta: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, color: c.textSecondary },
  stale: { fontSize: typeScale.micro, lineHeight: lineHeight.micro, fontWeight: fontWeight.medium, color: c.statusAccent, flexShrink: 1 },
  number: { fontSize: typeScale.headline, lineHeight: lineHeight.headline, fontWeight: fontWeight.semibold, color: c.textPrimary, fontVariant: ['tabular-nums'] },
  hero: { fontSize: typeScale.largeTitle, lineHeight: lineHeight.largeTitle, fontWeight: fontWeight.semibold, color: c.textPrimary, fontVariant: ['tabular-nums'] },
  breakdown: { gap: spacing.sm, borderTopWidth: StyleSheet.hairlineWidth, borderColor: c.borderTranslucent, paddingTop: spacing.md },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs },
  modelName: { flex: 1 },
  otherToggle: { minHeight: 44 },
  expanded: { transform: [{ rotate: '90deg' }] },
  details: { paddingLeft: spacing.md, gap: spacing.sm },
});
