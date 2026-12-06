/**
 * 输入框上的模型胶囊。
 *
 * 能就地调推理强度或速度时，是连在一起的两半：
 *   - 左半：来源标 + 模型名，点开完整的模型面板；
 *   - 右半：现在的档位(开了快速带一个速度标)和一个向下的小箭头，点开系统菜单，就地换推理强度和速度，选完菜单自己收起。
 * 不能就地调(不足两档又不能调速、来源断开)时是一整枚胶囊，档位照旧写在模型名后面。
 *
 * 菜单是系统的(iOS 的 UIMenu、Android 的下拉菜单，见 `NativePullDownMenu`)：贴着按钮弹出、读屏和键盘都认，
 * 不自己画浮层。还没编进系统菜单的 iOS 旧包上，右半和左半一样打开模型面板(在那里调)。
 * 规则见 docs/product-rules/model-selector-unified.md。
 */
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
  /** 这个模型多一档「超快」。 */
  ultrafast: boolean;
  onChange(value: SpeedValue): WriteResult;
}

/** 输入框上能就地调的那一份：哪几档强度、现在哪一档、能不能调速，以及怎么写回去。 */
export interface ComposerEffortShortcut {
  kind: 'model' | 'engine' | 'route';
  /** 右半上写的字：现在的档位名；没有强度可调、只能调速的模型写速度那一档。 */
  label: string;
  efforts: readonly string[];
  effort: string | null;
  recommended?: string | null;
  recommendedLabel?: string;
  /** 一档都没选中时(路由里各模型各用各的档)右半上写的字。 */
  unselectedLabel?: string | null;
  labelOf(effort: string): string;
  onEffortChange(effort: string): WriteResult;
  speed?: ComposerEffortSpeed | null;
  /** 这一档管多大范围的一句话(如「只对这个任务」)，写在菜单里「推理强度」那一节的标题上。 */
  hint?: string | null;
  /** 路由上统一选了一档以后，回到各模型各用各的档。 */
  resetAction?: { label: string; onClick(): void } | null;
  /**
   * 路由里有来源单独设了档时，强度那一节最前面多一项「跟随路由」：没给任务定档(effort 为 null)时勾着它，
   * 胶囊上仍写路由默认档(label)，不写「自定义」。
   */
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
  /** 选中的来源连不上：整枚胶囊用报错的字色，不拆出右半。 */
  errorTone?: boolean;
  /** 没拆出右半时，模型名后面的速度标。 */
  fallbackFastOn?: SpeedValue;
  /** 没拆出右半时，跟在模型名后面的字(如 ` · 超高`)。 */
  fallbackSuffixLabel?: string;
  label: string;
  /** 模型名前面的来源标。 */
  leading?: ReactNode;
  /** 点左半(没拆时是整枚)：打开模型面板。 */
  onPress(): void;
  /** 次要信息(如自定义路由名后面括号里的模型短名)。 */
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

  // 选完马上按新的显示；写回去要等执行端确认，确认(或失败)以后以它报回来的为准。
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
          ...shortcut.efforts.map((effort) => ({
            id: `${EFFORT_ACTION}${effort}`,
            title: effort === shortcut.recommended && shortcut.recommendedLabel
              ? `${shortcut.labelOf(effort)} · ${shortcut.recommendedLabel}`
              : shortcut.labelOf(effort),
            state: effort === shownEffort ? 'on' as const : 'off' as const,
          })),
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
      // 只写字，与 Desktop 的「恢复推荐」一致(iOS 系统菜单画不了 lucide 图形，不拿 SF Symbol 顶替)。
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
  // 档位和速度都能调时，右半只写档位，快速用一个小标带过；只能调速的模型已经把速度写成字了。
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
      // 有系统菜单时点按归菜单；没有时退回打开模型面板。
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
    // 不设 maxWidth：模型名尽量写全，工具排放不下时才收缩截断；右半不收缩，档位永远看得全。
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
