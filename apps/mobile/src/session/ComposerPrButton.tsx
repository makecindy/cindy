import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { ChevronRight, ChevronUp } from 'lucide-react-native';
import { prNumberLabel, prStatusKey } from '@cindy/maker-shared';
import { Text } from '@/components/AppText';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, lineHeight, spacing, typeScale } from '@/theme/tokens';
import { CompanionSheet } from './CompanionSheet';
import { SessionPrDetailsBody } from './SessionPrDetailsSheet';
import { formatHeadlineParts, openPrLink, PrCapsuleBead, PrCapsuleBeads } from './SessionPrStrip';
import type { HomeSessionPrInfo } from './homeSessionPrStore';
import { NATIVE_SHEET_DISMISS_FALLBACK_MS } from './nativeModalPresentation';
import { okStatus, orderPrCapsuleUrgency, prCapsuleKind, type PrCapsuleSummary } from './sessionPrStripModel';

export function ComposerPrButton({
  deviceId,
  summary,
  rows,
  triggerHidden = false,
  onSheetActiveChange,
}: {
  deviceId: string;
  summary: PrCapsuleSummary | null;
  rows: HomeSessionPrInfo[];
  triggerHidden?: boolean;
  onSheetActiveChange?: (active: boolean) => void;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [sheetActive, setSheetActive] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const lastActiveRef = useRef<HomeSessionPrInfo | null>(null);
  const onSheetActiveChangeRef = useRef(onSheetActiveChange);
  onSheetActiveChangeRef.current = onSheetActiveChange;
  const matchedActive = selected ? rows.find(row => prStatusKey(row.ref) === selected) ?? null : null;
  if (matchedActive) lastActiveRef.current = matchedActive;
  else if (selected === null) lastActiveRef.current = null;
  const active = matchedActive ?? (selected ? lastActiveRef.current : null);
  const finishSheet = useCallback(() => {
    setSelected(null);
    lastActiveRef.current = null;
    setSheetActive(false);
    onSheetActiveChangeRef.current?.(false);
  }, []);
  useEffect(() => {
    if (open && (selected !== null ? !matchedActive : rows.length === 0)) {
      setOpen(false);
    }
  }, [matchedActive, open, rows.length, selected]);
  useEffect(() => {
    if (open || !sheetActive) return;
    const timer = setTimeout(() => {
      finishSheet();
    }, NATIVE_SHEET_DISMISS_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [finishSheet, open, sheetActive]);
  const headline = summary ? formatHeadlineParts(summary.headline, t) : null;
  const description = headline ? [headline.number, headline.text].filter(Boolean).join(' ') : '';
  return <>
    {!triggerHidden && summary ? (
      <Pressable accessibilityRole="button" testID="session.composerPr"
        accessibilityLabel={t('session.githubPrs.capsule.accessibilityLabel', { count: summary.total, summary: description })}
        accessibilityHint={t('session.githubPrs.capsule.expandHint')}
        accessibilityState={{ expanded: open }}
        onPress={() => {
          setSelected(null);
          setSheetActive(true);
          onSheetActiveChangeRef.current?.(true);
          setOpen(true);
        }}
        style={({ pressed }) => [styles.button, pressed && styles.pressed]}>
        <PrCapsuleBeads summary={summary} animateLoop={!open} markFailures />
        <ChevronUp color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
      </Pressable>
    ) : null}
    <CompanionSheet visible={open} onClose={() => setOpen(false)} onClosed={finishSheet}
      onBack={active ? () => setSelected(null) : undefined} contentScrolls
      title={active ? active.ref.owner + '/' + active.ref.repo + ' ' + prNumberLabel(active.ref) : t('session.githubPrs.strip')}>
      {active ? <SessionPrDetailsBody key={prStatusKey(active.ref)} row={active} deviceId={deviceId} visible={open} onOpen={openPrLink} />
        : open ? orderPrCapsuleUrgency(rows).map(row => {
          const key = prStatusKey(row.ref);
          return <Pressable key={key} testID={`session.prStrip.card.${row.ref.id}`} accessibilityRole="button"
            onPress={() => setSelected(key)} style={({ pressed }) => [styles.row, pressed && styles.pressed]}>
            <PrCapsuleBead row={row} animateLoop={open} markFailure />
            <View style={styles.body}>
              <Text numberOfLines={1} style={styles.name}>{row.ref.owner}/{row.ref.repo} {prNumberLabel(row.ref)}</Text>
              {!!okStatus(row.status)?.title && <Text numberOfLines={1} style={styles.status}>{okStatus(row.status)?.title}</Text>}
            </View>
            <Text numberOfLines={1} style={styles.status}>{t(`session.githubPrs.capsule.short.${prCapsuleKind(row)}`)}</Text>
            <ChevronRight color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
          </Pressable>;
        }) : null}
    </CompanionSheet>
  </>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  button: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', minHeight: 44, minWidth: 44, gap: spacing.xs, marginLeft: 'auto' },
  status: { flexShrink: 1, color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  pressed: { opacity: 0.72 },
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 60, gap: spacing.sm, paddingVertical: spacing.sm },
  body: { flex: 1, gap: spacing.xs },
  name: { color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium },
});
