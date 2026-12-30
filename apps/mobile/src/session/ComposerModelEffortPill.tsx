import { orderEffortsForDisplay } from "@cindy/model-providers/effort-resolution";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { ChevronDown } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';

import { Text } from '@/components/AppText';
import {
  NativePullDownMenu,
  usesNativePullDownMenu,
  type NativePullDownAction,
} from '@/platform/chrome/NativePullDownMenu';
import { playHaptic } from '@/platform/haptics';
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';

import { ModelSpeedIcon } from './ModelSpeedIcon';

type SpeedValue = boolean | 'ultrafast';
type SpeedKey = 'standard' | 'fast' | 'ultrafast';
type WriteResult = void | boolean | Promise<void | boolean>;

export interface ComposerEffortSpeed {
  value: SpeedValue;
  ultrafast: boolean;
  onChange(value: SpeedValue): WriteResult;
}

export interface ComposerEffortShortcut {
  kind: 'model' | 'engine' | 'route';
  label: string;
  efforts: readonly string[];
  effort: string | null;
  recommended?: string | null;
  recommendedLabel?: string;
  unselectedLabel?: string | null;
  labelOf(effort: string): string;
  descriptionOf?(effort: string): string | null;
  onEffortChange(effort: string): WriteResult;
  speed?: ComposerEffortSpeed | null;
  hint?: string | null;
  resetAction?: { label: string; onClick(): void } | null;
  followOption?: { label: string; onSelect(): void } | null;
}

const EFFORT_ACTION = 'effort:';
const SPEED_ACTION = 'speed:';
const RESET_ACTION = 'reset';
const FOLLOW_ACTION = 'follow';
const HIT_SLOP_Y = 8;

const speedKeyOf = (value: SpeedValue): SpeedKey =>
  value === 'ultrafast' ? 'ultrafast' : value ? 'fast' : 'standard';
const speedValueOf = (key: SpeedKey): SpeedValue =>
  key === 'ultrafast' ? 'ultrafast' : key === 'fast';

export function ComposerModelEffortPill({
  accessibilityLabel,
  disabled = false,
  effortTestID,
  errorTone = false,
  fallbackFastOn = false,
  fallbackSuffixLabel,
  label,
  leading,
  onPress,
  secondaryLabel,
  shortcut,
  style,
  testID,
}: {
  accessibilityLabel: string;
  disabled?: boolean;
  effortTestID?: string;
  errorTone?: boolean;
  fallbackFastOn?: SpeedValue;
  fallbackSuffixLabel?: string;
  label: string;
  leading?: ReactNode;
  onPress(): void;
  secondaryLabel?: string;
  shortcut?: ComposerEffortShortcut | null;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();

  const split = Boolean(shortcut && !errorTone && (shortcut.efforts.length >= 2 || shortcut.speed));
  const shortcutRef = useRef(shortcut);
  shortcutRef.current = shortcut;

  const [pendingEffort, setPendingEffort] = useState<{ base: string | null; next: string } | null>(null);
  const [pendingSpeed, setPendingSpeed] = useState<{ base: SpeedValue; next: SpeedValue } | null>(null);
  const currentEffort = shortcut?.effort ?? null;
  const currentSpeed = shortcut?.speed?.value ?? false;
  useEffect(() => {
    setPendingEffort((pending) => (pending && pending.base !== currentEffort ? null : pending));
  }, [currentEffort]);
  useEffect(() => {
    setPendingSpeed((pending) => (pending && pending.base !== currentSpeed ? null : pending));
  }, [currentSpeed]);
  const shownEffort = pendingEffort && pendingEffort.base === currentEffort ? pendingEffort.next : currentEffort;
  const shownSpeed = pendingSpeed && pendingSpeed.base === currentSpeed ? pendingSpeed.next : currentSpeed;

  const handleAction = useCallback((id: string) => {
    const current = shortcutRef.current;
    if (!current) return;
    if (id === RESET_ACTION) {
      setPendingEffort(null);
      current.resetAction?.onClick();
      return;
    }
    if (id === FOLLOW_ACTION) {
      if (current.effort === null) return;
      playHaptic('selection');
      setPendingEffort(null);
      current.followOption?.onSelect();
      return;
    }
    if (id.startsWith(EFFORT_ACTION)) {
      const next = id.slice(EFFORT_ACTION.length);
      if (!current.efforts.includes(next) || next === current.effort) return;
      playHaptic('selection');
      const pending = { base: current.effort, next };
      setPendingEffort(pending);
      const settle = () => setPendingEffort((state) => (state === pending ? null : state));
      void Promise.resolve(current.onEffortChange(next)).then(settle, settle);
      return;
    }
    if (id.startsWith(SPEED_ACTION) && current.speed) {
      const next = speedValueOf(id.slice(SPEED_ACTION.length) as SpeedKey);
      if (next === current.speed.value) return;
      playHaptic('selection');
      const pending = { base: current.speed.value, next };
      setPendingSpeed(pending);
      const settle = () => setPendingSpeed((state) => (state === pending ? null : state));
      void Promise.resolve(current.speed.onChange(next)).then(settle, settle);
    }
  }, []);

  const actions = useMemo<NativePullDownAction[]>(() => {
    if (!shortcut || !split) return [];
    const list: NativePullDownAction[] = [];
    if (shortcut.efforts.length >= 2) {
      list.push({
        id: 'effort',
        title: [t('models.options.reasoningEffort'), shortcut.hint].filter(Boolean).join(' · '),
        displayInline: true,
        subactions: [
          ...(shortcut.followOption
            ? [{
                id: FOLLOW_ACTION,
                title: shortcut.followOption.label,
                state: shownEffort === null ? 'on' as const : 'off' as const,
              }]
            : []),
          ...orderEffortsForDisplay(shortcut.efforts).map((effort) => {
            const subtitle = shortcut.descriptionOf?.(effort) ?? undefined;
            return {
              id: `${EFFORT_ACTION}${effort}`,
              title: effort === shortcut.recommended && shortcut.recommendedLabel
                ? `${shortcut.labelOf(effort)} · ${shortcut.recommendedLabel}`
                : shortcut.labelOf(effort),
              ...(subtitle ? { subtitle } : {}),
              state: effort === shownEffort ? 'on' as const : 'off' as const,
            };
          }),
        ],
      });
    }
    if (shortcut.speed) {
      const keys: SpeedKey[] = shortcut.speed.ultrafast ? ['standard', 'fast', 'ultrafast'] : ['standard', 'fast'];
      list.push({
        id: 'speed',
        title: t('models.options.speed.label'),
        displayInline: true,
        subactions: keys.map((key) => ({
          id: `${SPEED_ACTION}${key}`,
          title: t(`models.options.speed.${key}`),
          state: key === speedKeyOf(shownSpeed) ? 'on' : 'off',
        })),
      });
    }
    if (shortcut.resetAction) {
      list.push({
        id: RESET_ACTION,
        title: shortcut.resetAction.label,
      });
    }
    return list;
  }, [shortcut, shownEffort, shownSpeed, split, t]);

  const effortLabel = !shortcut
    ? ''
    : shortcut.efforts.length >= 2
      ? shownEffort !== null
        ? shownEffort === shortcut.effort ? shortcut.label : shortcut.labelOf(shownEffort)
        : shortcut.unselectedLabel ?? shortcut.label
      : t(`models.options.speed.${speedKeyOf(shownSpeed)}`);
  const speedMark = shortcut && shortcut.efforts.length >= 2 && shownSpeed ? shownSpeed : false;
  const inkColor = errorTone ? colors.errorText : colors.textTertiary;
  const nativeMenu = usesNativePullDownMenu();
  const effortAccessibilityLabel = t('models.options.reasoningEffortAccessibility', {
    label: effortLabel || t('models.options.speed.label'),
  });

  const effortHalf = (
    <Pressable
      accessibilityLabel={effortAccessibilityLabel}
      accessibilityRole="button"
      disabled={disabled}
      hitSlop={{ top: HIT_SLOP_Y, bottom: HIT_SLOP_Y, left: 0, right: HIT_SLOP_Y }}
      onPress={nativeMenu ? undefined : onPress}
      style={({ pressed }) => [styles.effortHalf, pressed && styles.pressed, disabled && styles.disabled]}
      testID={nativeMenu ? undefined : effortTestID}
    >
      {effortLabel ? (
        <Text numberOfLines={1} style={styles.effortText}>
          {effortLabel}
        </Text>
      ) : null}
      {speedMark ? <ModelSpeedIcon mode={speedMark} color={colors.textSecondary} size={iconSize.xs} /> : null}
      <ChevronDown color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
    </Pressable>
  );

  return (
    <View style={[styles.pill, style]}>
      <Pressable
        accessibilityLabel={accessibilityLabel}
        accessibilityRole="button"
        disabled={disabled}
        hitSlop={{ top: HIT_SLOP_Y, bottom: HIT_SLOP_Y, left: HIT_SLOP_Y, right: split ? 0 : HIT_SLOP_Y }}
        onPress={onPress}
        style={({ pressed }) => [
          styles.modelHalf,
          split ? styles.modelHalfSplit : styles.modelHalfWhole,
          pressed && styles.pressed,
          disabled && styles.disabled,
        ]}
        testID={testID}
      >
        {leading ?? null}
        <Text numberOfLines={1} style={[styles.modelText, errorTone && styles.modelTextError]}>
          {label}
          {secondaryLabel ? <Text style={styles.secondaryText}> {secondaryLabel}</Text> : null}
          {!split && fallbackSuffixLabel ? fallbackSuffixLabel : null}
        </Text>
        {!split && fallbackFastOn ? (
          <ModelSpeedIcon mode={fallbackFastOn} color={colors.textTertiary} size={iconSize.sm} />
        ) : null}
        {!split ? <ChevronDown color={inkColor} size={iconSize.sm} strokeWidth={iconStroke.regular} /> : null}
      </Pressable>
      {split ? (
        <>
          <View style={styles.divider} />
          <NativePullDownMenu
            accessibilityLabel={effortAccessibilityLabel}
            actions={actions}
            disabled={disabled}
            onAction={handleAction}
            testID={effortTestID}
          >
            {effortHalf}
          </NativePullDownMenu>
        </>
      ) : null}
    </View>
  );
}

const PILL_HEIGHT = 34;

const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    pill: {
      alignItems: 'center',
      backgroundColor: c.sheetActionSurface,
      borderColor: c.sheetActionBorder,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      flexShrink: 1,
      minHeight: PILL_HEIGHT,
      minWidth: 0,
    },
    modelHalf: {
      alignItems: 'center',
      flexDirection: 'row',
      flexShrink: 1,
      gap: spacing.xs,
      minHeight: PILL_HEIGHT,
      minWidth: 0,
    },
    modelHalfWhole: {
      paddingHorizontal: spacing.md,
    },
    modelHalfSplit: {
      paddingLeft: spacing.md,
      paddingRight: spacing.sm,
    },
    modelText: {
      color: c.textPrimary,
      flexShrink: 1,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
      minWidth: 0,
    },
    modelTextError: {
      color: c.errorText,
    },
    secondaryText: {
      color: c.textSecondary,
      fontWeight: fontWeight.regular,
    },
    divider: {
      backgroundColor: c.border,
      height: spacing.md,
      width: StyleSheet.hairlineWidth,
    },
    effortHalf: {
      alignItems: 'center',
      flexDirection: 'row',
      flexShrink: 0,
      gap: 3,
      minHeight: PILL_HEIGHT,
      paddingLeft: spacing.sm,
      paddingRight: spacing.md,
    },
    effortText: {
      color: c.textSecondary,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    pressed: {
      opacity: 0.6,
    },
    disabled: {
      opacity: 0.5,
    },
  });
