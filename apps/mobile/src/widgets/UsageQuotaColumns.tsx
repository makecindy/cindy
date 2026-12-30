import { useEffect, useId, useState } from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import { ChevronRight } from 'lucide-react-native';
import { MOBILE_SOURCE_ROUTE_PROVIDER_PREFIX } from '@/session/pluginEngineIdentity';
import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import Svg, { ClipPath, Defs, G, LinearGradient, Path, Rect, Stop } from 'react-native-svg';
import { useTranslation } from 'react-i18next';
import type { MobileUsageWidgetSnapshot, MobileUsageWidgetRoute as Source } from '@cindy/maker-shared/device-link-contract';
import { resetTimeLevel } from '@cindy/maker-shared/quota-level';
import { Text } from '@/components/AppText';
import { MobileProviderMark } from '@/session/MobileProviderMark';
import { CountUp, OpeningLiquid, TUBE_STAGGER } from './usageOpeningMotion';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { useReadingMultiplier } from '@/theme/ReadingScaleContext';
import { fontWeight, iconSize, iconStroke, spacing, textStyles } from '@/theme/tokens';

type Strings = MobileUsageWidgetSnapshot['strings'];
const providerMarks = { claude: 'anthropic', codex: 'openai', grok: 'xai', cindy: 'cindy', google: 'google', kimi: undefined, route: undefined };

function resetLabel(source: Source, now: number, strings: Strings, compact: boolean, expired: string, withPhrase = false) {
  if (source.stale || source.resetsAtMs == null) return source.when;
  const left = source.resetsAtMs - now;
  if (left <= 0) return expired;
  const minutes = Math.max(1, Math.floor(left / 60_000));
  const d = Math.floor(minutes / 1440);
  const h = Math.floor(minutes % 1440 / 60);
  const m = minutes % 60;
  let key = 'minutes';
  if (d) key = !compact && h ? 'daysHours' : 'days';
  else if (h) key = !compact && m ? 'hoursMinutes' : 'hours';
  const duration = strings['durationShort.' + key]?.replace('{{d}}', String(d)).replace('{{h}}', String(h)).replace('{{m}}', String(m)) ?? source.when;
  return withPhrase && duration && strings.resetsIn ? strings.resetsIn.replace('{{duration}}', duration) : duration;
}

function windowPair(source: Source) {
  if (source.reserve) return null;
  const { shortFill, weekFill } = source;
  if (typeof shortFill !== 'number' || !Number.isFinite(shortFill)
    || typeof weekFill !== 'number' || !Number.isFinite(weekFill)) return null;
  return { short: Math.min(1, Math.max(0, shortFill)), week: Math.min(1, Math.max(0, weekFill)) };
}

function iosWindowPair(source: Source) {
  const pair = windowPair(source);
  return pair && Platform?.OS === 'ios' ? pair : null;
}

function windowLegend(pair: { short: number; week: number }, strings: Strings) {
  const shortLabel = strings['durationShort.hours']?.replace('{{h}}', '5') ?? '5h';
  const weekLabel = strings['durationShort.days']?.replace('{{d}}', '7') ?? '7d';
  return [
    { key: 'short', text: `${shortLabel} ${Math.round(pair.short * 100)}%` },
    { key: 'week', text: `${weekLabel} ${Math.round(pair.week * 100)}%` },
  ];
}

function QuotaTube({ source, small, dense, stale, panel, opening }: {
  source: Source; small: boolean; dense: boolean; stale: boolean; panel: boolean;
  opening?: number;
}) {
  const { colors, mode } = useTheme();
  const compactScale = Math.min(1, useReadingMultiplier());
  const id = useId().replace(/[^a-zA-Z0-9]/g, '');
  const baseWidth = small ? 22 : dense ? 28 : 32;
  const baseHeight = small ? 46 : 82;
  const width = Math.round(baseWidth * compactScale);
  const height = Math.round(baseHeight * compactScale);
  const inset = Math.max(2, Math.round(3 * compactScale));
  const innerHeight = height - 2 * inset;
  const innerWidth = width - 2 * inset;
  const corner = Math.min(13, width / 2);
  const fill = Math.min(1, Math.max(0, source.fill));
  const liquid = fill === 0 ? 0 : Math.max(3, innerHeight * fill);
  const cycleFraction = !source.reserve && typeof source.cycleFill === 'number' && Number.isFinite(source.cycleFill) ? Math.min(1, Math.max(0, source.cycleFill)) : 0;
  const cycleLiquid = cycleFraction > fill + 0.01 ? Math.max(liquid + 2, innerHeight * cycleFraction) : 0;
  const partialCycleCap = cycleFraction < 0.985;
  const alert = source.level === 'error' ? colors.quotaBarCrit : source.level === 'warn' ? colors.quotaBarWarn : null;
  const tint = alert ?? (panel ? colors.textPrimary : colors.quotaWidgetPlenty);
  const tintOpacity = alert || !panel ? 1 : mode === 'dark' ? 0.72 : 0.46;
  const layers = Math.min(2, Math.max(0, (source.accountCount ?? 1) - 1));
  const offset = small ? 2 : 3;
  const extra = layers * offset;
  const pair = iosWindowPair(source);
  const markY = (fraction: number) => Math.max(inset + 0.5, Math.min(height - inset - 0.5, height - inset - innerHeight * fraction));
  const tick = innerWidth * 0.45;
  return <Svg width={width + extra} height={height} accessible={false} opacity={stale ? 0.45 : 1}>
    <Defs>
      <LinearGradient id={'well' + id} x1="0%" y1="0%" x2="0%" y2="100%">
        <Stop offset="0" stopColor={colors.surfaceElevated} /><Stop offset="1" stopColor={colors.surfaceChip} />
      </LinearGradient>
      <ClipPath id={'clip' + id}><Rect x={inset} y={inset} width={innerWidth} height={innerHeight} rx={corner - inset} /></ClipPath>
      {cycleLiquid > 0 && (
        <ClipPath id={'cycle' + id}>
          <Rect x={inset} y={height - inset - cycleLiquid} width={innerWidth} height={cycleLiquid + 4} rx={Math.min(4, cycleLiquid / 2)} />
        </ClipPath>
      )}
    </Defs>
    {Array.from({ length: layers }, (_, i) => (
      <Rect key={i} x={(layers - i) * offset + 0.5} y={2 + (layers - i) * 2} width={width - 1}
        height={height - 4 - (layers - i) * 4} rx={corner} fill={colors.surfaceChip} stroke={colors.borderTranslucent} />
    ))}
    <Rect x={0.5} y={0.5} width={width - 1} height={height - 1} rx={corner} fill={'url(#well' + id + ')'}
      stroke={source.emphasized ? colors.borderStrong : colors.borderTranslucent} strokeWidth={source.emphasized ? 1.25 : 1} />
    <G clipPath={'url(#clip' + id + ')'}>
      {source.reserve && <Path d={Array.from({ length: Math.ceil((height + width) / 7) }, (_, i) =>
        `M${i * 7 - height},${height} l${height},-${height}`).join(' ')} stroke={colors.borderTranslucent} strokeWidth={iconStroke.regular} />}
      {cycleLiquid > 0 && (
        <G clipPath={'url(#cycle' + id + ')'}>
          <Rect x={inset} y={height - inset - cycleLiquid} width={innerWidth} height={cycleLiquid + 4} fill={colors.textSecondary} fillOpacity={0.1} />
          <Path d={Array.from({ length: Math.ceil((height + width) / 6) }, (_, i) =>
            `M${i * 6 - height},${height} l${height},-${height}`).join(' ')} stroke={colors.textSecondary} strokeOpacity={0.24} strokeWidth={1} />
          {partialCycleCap && (
            <Path
              d={`M${inset},${height - inset - cycleLiquid + 0.5} H${inset + innerWidth}`}
              stroke={colors.textSecondary}
              strokeOpacity={0.65}
              strokeWidth={1}
              strokeDasharray="3 2.5"
            />
          )}
        </G>
      )}
      {liquid > 0 && (opening == null
        ? <Rect x={inset} y={height - inset - liquid} width={innerWidth} height={liquid + 4} rx={Math.min(4, liquid / 2)} fill={tint} fillOpacity={tintOpacity} />
        : <OpeningLiquid x={inset} bottom={height - inset} width={innerWidth} level={liquid} fraction={fill} index={opening} fill={tint} fillOpacity={tintOpacity} />)}
      {pair && <>
        <Path d={`M${inset},${markY(pair.short)} H${inset + tick}`} stroke={colors.textPrimary} strokeOpacity={0.9}
          strokeWidth={1} strokeLinecap="round" />
        <Path d={`M${width - inset - tick},${markY(pair.week)} H${width - inset}`} stroke={colors.textSecondary} strokeOpacity={0.9}
          strokeWidth={1} strokeLinecap="round" />
      </>}
    </G>
  </Svg>;
}

export function UsageQuotaColumns({ sources, strings, compact = false, stale = false, palette = 'widget', opening = false, locale = 'en-US', onOpen }: {
  sources: Source[]; strings: Strings; compact?: boolean; stale?: boolean; palette?: 'widget' | 'panel'; opening?: boolean; locale?: string;
  onOpen?: (source: Source) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const s = useThemedStyles(styles);
  const [now, setNow] = useState(Date.now);
  const [availableWidth, setAvailableWidth] = useState(320);
  const ticking = sources.some(source => !source.stale && source.resetsAtMs != null);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [ticking]);
  const maxColumns = compact ? 4 : Math.max(1, Math.min(8, Math.floor((availableWidth + spacing.sm) / (48 + spacing.sm))));
  const rowCount = Math.ceil(sources.length / maxColumns);
  const columns = rowCount ? Math.ceil(sources.length / rowCount) : 1;
  const dense = !compact && columns >= 6;
  const tight = !compact && columns >= 5;
  const hasCreditUnit = sources.some(source => source.reserve && source.unit && source.value != null);
  const expired = t('session.menu.usage.awaitingRefresh');
  const rows: Source[][] = [];
  for (let i = 0; i < sources.length; i += columns) {
    rows.push(sources.slice(i, i + columns));
  }
  return <View style={[s.grid, compact && s.compactGrid]} onLayout={e => setAvailableWidth(e.nativeEvent.layout.width)}>
    {rows.map((row, rowIndex) => (
      <View key={rowIndex} style={[s.row, (compact || dense) && s.tightRow]}>
        {row.map((source, colIndex) => {
          const index = rowIndex * columns + colIndex;
          const value = source.value ?? source.label ?? '—';
          const unit = source.value == null ? null : source.unit;
          const when = resetLabel(source, now, strings, compact, expired);
          const level = resetTimeLevel((source.resetsAtMs ?? 0) - now, !source.stale && !!source.unusedAtReset);
          const fullWhen = resetLabel(source, now, strings, false, expired, true);
          const count = source.accountCount && source.accountCount > 1 ? `×${source.accountCount}` : null;
          const open = source.children?.length && onOpen ? () => onOpen(source) : undefined;
          const pair = iosWindowPair(source);
          const legend = pair ? windowLegend(pair, strings) : [];
          const label = [source.title ?? source.name, count, value + (unit ?? ''), ...legend.map(item => item.text), fullWhen].filter(Boolean).join(', ');
          const content = <>
            <Text style={[s.value, tight && s.denseValue, compact && s.smallValue]} adjustsFontSizeToFit minimumFontScale={0.75} numberOfLines={1}>
              {opening && source.value != null ? <CountUp text={value} locale={locale} delay={index * TUBE_STAGGER} play /> : value}
              {unit && !source.reserve && <Text style={[s.unit, (compact || tight) && s.compactUnit]}>{unit}</Text>}
            </Text>
            {hasCreditUnit && <Text numberOfLines={1} style={s.unit}>{source.reserve ? unit : ' '}</Text>}
            <QuotaTube source={source} small={compact} dense={dense} stale={stale || !!source.stale} panel={palette === 'panel'} opening={opening ? index : undefined} />
            {!compact && legend.length > 0 && <View style={s.windowLegend}>
              {legend.map(item => <Text key={item.key} numberOfLines={1} style={s.windowText}>{item.text}</Text>)}
            </View>}
            <View style={[s.identity, compact && s.compactIdentity]}>
              <View style={s.markSlot}>
                {isAntigravityProviderId(source.id, source.detail?.title) || isAntigravityProviderId(source.id, source.name)
                  ? <MobileProviderMark name={source.monogram || source.name} color={colors.textPrimary} logoKind="google" />
                  : <MobileProviderMark name={source.monogram || source.name} color={colors.textPrimary}
                      logoKind={source.logo ? providerMarks[source.logo] : undefined}
                      providerId={source.logo === 'kimi' ? 'kimi-coding' : source.logo === 'route' ? MOBILE_SOURCE_ROUTE_PROVIDER_PREFIX + source.id : undefined} />}
                {count && <Text style={s.count} numberOfLines={1} adjustsFontSizeToFit>{count}</Text>}
              </View>
              <View style={s.nameRow}>
                <Text numberOfLines={1} ellipsizeMode="tail" adjustsFontSizeToFit minimumFontScale={0.8} style={s.name}>{source.name}</Text>
                {open && <ChevronRight size={iconSize.xs} color={colors.textSecondary} />}
              </View>
            </View>
            {!!when && <Text numberOfLines={1} ellipsizeMode="tail" adjustsFontSizeToFit minimumFontScale={0.75}
              style={[s.when, level !== 'normal' && s.quotaResetSpare]}>{when}</Text>}
          </>;
          return open
            ? <Pressable key={source.id} style={s.column} accessibilityLabel={label} accessibilityRole="button"
                onPress={open} testID={`usage.open.${source.id}`}>{content}</Pressable>
            : <View key={source.id} style={s.column} accessible accessibilityLabel={label}>{content}</View>;
        })}
        {Array.from({ length: columns - row.length }, (_, spacer) => (
          <View key={`spacer-${spacer}`} style={s.column} accessible={false} />
        ))}
      </View>
    ))}
  </View>;
}

const styles = (c: ThemeColors) => StyleSheet.create({
  grid: { gap: spacing.lg },
  compactGrid: { gap: spacing.md },
  row: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.sm },
  tightRow: { gap: spacing.xs },
  column: { flex: 1, minWidth: 0, alignItems: 'center' },
  value: { ...textStyles.title, color: c.textPrimary, fontWeight: fontWeight.semibold, fontVariant: ['tabular-nums'], marginBottom: spacing.sm },
  denseValue: { ...textStyles.subtitle, marginBottom: spacing.xs },
  smallValue: { ...textStyles.body, marginBottom: spacing.xs },
  unit: { ...textStyles.caption, color: c.textSecondary, fontWeight: fontWeight.regular },
  compactUnit: { ...textStyles.micro },
  identity: { alignItems: 'center', marginTop: spacing.sm, gap: spacing.xs, width: '100%' },
  compactIdentity: { marginTop: spacing.xs, gap: 0 },
  markSlot: { height: iconSize.lg, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.xs },
  count: { ...textStyles.micro, color: c.textSecondary, fontWeight: fontWeight.medium, fontVariant: ['tabular-nums'], flexShrink: 1 },
  nameRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', width: '100%' },
  quotaResetSpare: { color: c.quotaBarSpare },
  name: { ...textStyles.micro, color: c.textSecondary, textAlign: 'center', flexShrink: 1 },
  when: { ...textStyles.micro, color: c.textSecondary, fontWeight: fontWeight.medium, textAlign: 'center', fontVariant: ['tabular-nums'], width: '100%' },
  windowLegend: { alignItems: 'center', marginTop: spacing.xs },
  windowText: { ...textStyles.micro, color: c.textSecondary, fontWeight: fontWeight.medium, textAlign: 'center', fontVariant: ['tabular-nums'] },
});
