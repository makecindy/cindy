import { useEffect, useId, useState } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import Svg, { ClipPath, Defs, G, LinearGradient, Path, Rect, Stop } from 'react-native-svg';
import { useTranslation } from 'react-i18next';
import type { MobileUsageWidgetSnapshot, MobileUsageWidgetSource as Source } from '@cindy/maker-shared/device-link-contract';
import { resetTimeLevel } from '@cindy/maker-shared/quota-level';
import { Text } from '@/components/AppText';
import { MobileProviderMark } from '@/session/MobileProviderMark';
import { AndroidOpeningLiquid, CountUp, OpeningLiquid, TUBE_STAGGER } from './usageOpeningMotion';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, spacing, textStyles } from '@/theme/tokens';

type Strings = MobileUsageWidgetSnapshot['strings'];
const providerMarks = { claude: 'anthropic', codex: 'openai', grok: 'xai', cindy: 'cindy', kimi: undefined };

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

function QuotaTube({ source, small, dense, stale, panel, opening, ready }: {
  source: Source; small: boolean; dense: boolean; stale: boolean; panel: boolean;
  opening?: number; ready: boolean;
}) {
  const { colors, mode } = useTheme();
  const id = useId().replace(/[^a-zA-Z0-9]/g, '');
  const width = small ? 22 : dense ? 28 : 32, height = small ? 46 : 82;
  const inset = 3, innerHeight = height - 2 * inset, innerWidth = width - 2 * inset;
  const corner = Math.min(13, width / 2);
  const fill = Math.min(1, Math.max(0, source.fill));
  const liquid = fill === 0 ? 0 : Math.max(3, innerHeight * fill);
  const cycleFraction = !source.reserve && typeof source.cycleFill === 'number' && Number.isFinite(source.cycleFill) ? Math.min(1, Math.max(0, source.cycleFill)) : 0;
  const cycleLiquid = cycleFraction > fill + 0.01 ? Math.max(liquid + 2, innerHeight * cycleFraction) : 0;
  const partialCycleCap = cycleFraction < 0.985;
  const alert = source.level === 'error' ? colors.quotaBarCrit : source.level === 'warn' ? colors.quotaBarWarn : null;
  const tint = alert ?? (panel ? colors.textPrimary : colors.quotaWidgetPlenty);
  const tintOpacity = alert || !panel ? 1 : mode === 'dark' ? 0.72 : 0.46;
  const isAndroid = Platform?.OS === 'android';
  const tube = <Svg width={width} height={height} accessible={false} opacity={stale && !(isAndroid && opening != null && liquid > 0) ? 0.45 : 1}>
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
        : !isAndroid && <OpeningLiquid ready={ready} x={inset} bottom={height - inset} width={innerWidth} level={liquid} fraction={fill} index={opening} fill={tint} fillOpacity={tintOpacity} />)}
    </G>
  </Svg>;
  if (!isAndroid || opening == null || liquid <= 0) return tube;
  return <View style={{ width, height, opacity: stale ? 0.45 : 1 }}>
    {tube}
    <View style={{ position: 'absolute', left: inset, top: inset, width: innerWidth, height: innerHeight,
      borderRadius: corner - inset, overflow: 'hidden' }}>
      <AndroidOpeningLiquid ready={ready} level={liquid} index={opening} fill={tint} fillOpacity={tintOpacity} />
    </View>
  </View>;
}

function QuotaValueText({ value, unit, compact, tight, opening, index, ready, locale }: {
  value: string; unit?: string | null; compact: boolean; tight: boolean; opening: boolean; index: number; ready: boolean; locale: string;
}) {
  const s = useThemedStyles(styles);
  const isAndroid = Platform?.OS === 'android';
  const [countDone, setCountDone] = useState(false);
  return <Text style={[s.value, tight && s.denseValue, compact && s.smallValue]} adjustsFontSizeToFit={!(opening && isAndroid && !countDone)} minimumFontScale={0.75} numberOfLines={1}>
    {opening ? <CountUp text={value} locale={locale} delay={index * TUBE_STAGGER} play ready={ready} onDone={isAndroid ? () => setCountDone(true) : undefined} /> : value}
    {unit && <Text style={[s.unit, (compact || tight) && s.compactUnit]}>{unit}</Text>}
  </Text>;
}

export function UsageQuotaColumns({ sources, strings, compact = false, stale = false, palette = 'widget', opening = false, ready = true, locale = 'en-US' }: {
  sources: Source[]; strings: Strings; compact?: boolean; stale?: boolean; palette?: 'widget' | 'panel'; opening?: boolean; ready?: boolean; locale?: string;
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
          return <View key={source.id} style={s.column} accessible
            accessibilityLabel={[source.name, value + (unit ?? ''), fullWhen].filter(Boolean).join(', ')}>
            <QuotaValueText value={value} unit={source.reserve ? null : unit} compact={compact} tight={tight}
              opening={opening && source.value != null} index={index} ready={ready} locale={locale} />
            {hasCreditUnit && <Text numberOfLines={1} style={s.unit}>{source.reserve ? unit : ' '}</Text>}
            <QuotaTube ready={ready} source={source} small={compact} dense={dense} stale={stale || !!source.stale} panel={palette === 'panel'} opening={opening ? index : undefined} />
            <View style={[s.identity, compact && s.compactIdentity]}>
              <View style={s.markSlot}>
                {isAntigravityProviderId(source.id, source.detail?.title) || isAntigravityProviderId(source.id, source.name)
                  ? <MobileProviderMark name={source.monogram || source.name} color={colors.textPrimary} logoKind="google" />
                  : <MobileProviderMark name={source.monogram || source.name} color={colors.textPrimary}
                      logoKind={source.logo ? providerMarks[source.logo] : undefined} providerId={source.logo === 'kimi' ? 'kimi-coding' : undefined} />}
              </View>
              <Text numberOfLines={1} ellipsizeMode="tail" style={s.name}>{source.name}</Text>
            </View>
            {!!when && <Text numberOfLines={1} ellipsizeMode="tail" adjustsFontSizeToFit minimumFontScale={0.75}
              style={[s.when, level !== 'normal' && s.quotaResetSpare]}>{when}</Text>}
          </View>;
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
  markSlot: { height: iconSize.lg, alignItems: 'center', justifyContent: 'center' },
  quotaResetSpare: { color: c.quotaBarSpare },
  name: { ...textStyles.micro, color: c.textSecondary, textAlign: 'center', width: '100%' },
  when: { ...textStyles.micro, color: c.textSecondary, fontWeight: fontWeight.medium, textAlign: 'center', fontVariant: ['tabular-nums'], width: '100%' },
});
