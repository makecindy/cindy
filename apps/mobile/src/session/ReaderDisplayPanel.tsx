import { useEffect } from 'react';
import { BackHandler, Pressable, StyleSheet, View } from 'react-native';
import { Minus, Plus, X } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  DEFAULT_READER_DISPLAY,
  READER_FONT_SCALES,
  READER_LINE_SPACINGS,
  READER_PALETTES,
  isDefaultReaderDisplay,
  stepReaderFontScale,
} from '@cindy/maker-shared/reader-display';
import { Text } from '@/components/AppText';
import { useTheme, useThemedStyles } from '@/theme';
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  readerPalettes,
  spacing,
  typeScale,
  type ThemeColors,
} from '@/theme/tokens';
import { FileBrowserSegmentedControl } from './FileBrowserSegmentedControl';
import { useReaderDisplay } from './useReaderDisplay';

export function ReaderDisplayPanel({ onClose }: { onClose(): void }) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const { display, update } = useReaderDisplay();
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      onClose();
      return true;
    });
    return () => subscription.remove();
  }, [onClose]);
  const percent = new Intl.NumberFormat(i18n.language, { style: 'percent' }).format(display.fontScale);
  const sizeButton = (direction: -1 | 1) => {
    const disabled = display.fontScale === READER_FONT_SCALES[direction < 0 ? 0 : READER_FONT_SCALES.length - 1];
    const Icon = direction < 0 ? Minus : Plus;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t(direction < 0 ? 'message.readerDisplay.smaller' : 'message.readerDisplay.larger')}
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={() => update({ fontScale: stepReaderFontScale(display.fontScale, direction) })}
        style={({ pressed }) => [styles.sizeButton, pressed && styles.pressed]}
        testID={direction < 0 ? 'readerDisplay.smaller' : 'readerDisplay.larger'}
      >
        <Icon color={disabled ? colors.textPlaceholder : colors.textPrimary} size={iconSize.action} strokeWidth={iconStroke.regular} />
      </Pressable>
    );
  };
  return (
    <View
      testID="readerDisplay.panel"
      style={[
        styles.panel,
        {
          paddingBottom: insets.bottom + spacing.md,
          paddingLeft: insets.left + spacing.lg,
          paddingRight: insets.right + spacing.lg,
        },
      ]}
    >
      <View style={styles.content}>
        <View style={styles.row}>
          <Text accessibilityRole="header" style={styles.title}>{t('message.readerDisplay.title')}</Text>
          {isDefaultReaderDisplay(display) ? null : (
            <Pressable
              accessibilityRole="button"
              onPress={() => update(DEFAULT_READER_DISPLAY)}
              style={({ pressed }) => [styles.reset, pressed && styles.pressed]}
              testID="readerDisplay.reset"
            >
              <Text style={styles.label}>{t('message.readerDisplay.reset')}</Text>
            </Pressable>
          )}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('message.attachmentPreview.close')}
            onPress={onClose}
            style={({ pressed }) => [styles.close, pressed && styles.pressed]}
            testID="readerDisplay.close"
          >
            <X color={colors.textPrimary} size={iconSize.action} strokeWidth={iconStroke.regular} />
          </Pressable>
        </View>
        <View style={styles.row}>
          <Text style={[styles.label, styles.grow]}>{t('message.readerDisplay.fontSize')}</Text>
          <View style={styles.sizeTrack}>
            {sizeButton(-1)}
            <Text accessibilityLiveRegion="polite" style={styles.percent} testID="readerDisplay.percent">{percent}</Text>
            {sizeButton(1)}
          </View>
        </View>
        <FileBrowserSegmentedControl
          accessibilityLabel={t('message.readerDisplay.lineSpacing')}
          onChange={(lineSpacing) => update({ lineSpacing })}
          options={READER_LINE_SPACINGS.map((value) => ({
            value,
            label: t(`message.readerDisplay.spacing.${value}`),
            testID: `readerDisplay.spacing.${value}`,
          }))}
          testID="readerDisplay.lineSpacing"
          value={display.lineSpacing}
        />
        <View accessibilityRole="radiogroup" accessibilityLabel={t('message.readerDisplay.background')} style={styles.palettes}>
          {READER_PALETTES.map((palette) => {
            const selected = palette === display.palette;
            const swatch = palette === 'theme' ? colors : readerPalettes[palette];
            return (
              <Pressable
                key={palette}
                accessibilityRole="radio"
                accessibilityState={{ checked: selected }}
                accessibilityLabel={t(`message.readerDisplay.palette.${palette}`)}
                onPress={() => update({ palette })}
                style={styles.palette}
                testID={`readerDisplay.palette.${palette}`}
              >
                <View style={[styles.swatchRing, selected && styles.swatchRingSelected]}>
                  <View style={[styles.swatch, { backgroundColor: swatch.surface }]}>
                    <Text style={[styles.swatchText, { color: swatch.textPrimary }]}>A</Text>
                  </View>
                </View>
                <Text numberOfLines={1} style={[styles.paletteLabel, selected && styles.paletteLabelSelected]}>
                  {t(`message.readerDisplay.palette.${palette}`)}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    </View>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  panel: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 30,
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopLeftRadius: radius.container,
    borderTopRightRadius: radius.container,
    paddingTop: spacing.sm,
  },
  content: { gap: spacing.md, width: '100%', maxWidth: 560, alignSelf: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 48, gap: spacing.sm },
  grow: { flex: 1 },
  title: {
    flex: 1,
    color: colors.textPrimary,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.semibold,
  },
  label: { color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
  reset: { minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.md, borderRadius: radius.pill },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: radius.pill },
  pressed: { backgroundColor: colors.surfaceChip },
  sizeTrack: { flexDirection: 'row', alignItems: 'center', borderRadius: radius.pill, backgroundColor: colors.surfaceChip },
  sizeButton: { width: 56, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: radius.pill },
  percent: {
    minWidth: 56,
    textAlign: 'center',
    color: colors.textPrimary,
    fontSize: typeScale.bodySmall,
    lineHeight: lineHeight.bodySmall,
    fontVariant: ['tabular-nums'],
  },
  palettes: { flexDirection: 'row' },
  palette: { flex: 1, minWidth: 0, alignItems: 'center', gap: spacing.xs, paddingVertical: spacing.xs },
  swatchRing: { padding: 3, borderRadius: radius.pill, borderWidth: 2, borderColor: colors.surfaceElevated },
  swatchRingSelected: { borderColor: colors.textPrimary },
  swatch: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.pill,
    borderColor: colors.border,
    borderWidth: StyleSheet.hairlineWidth,
  },
  swatchText: { fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.medium },
  paletteLabel: { color: colors.textSecondary, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
  paletteLabelSelected: { color: colors.textPrimary, fontWeight: fontWeight.medium },
});
