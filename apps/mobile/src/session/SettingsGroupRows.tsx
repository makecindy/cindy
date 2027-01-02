import { Children, createContext, isValidElement, useContext, type ReactNode } from 'react';
import { Pressable, StyleSheet, View, type ViewStyle } from 'react-native';
import { ChevronDown, ChevronRight, ChevronUp } from 'lucide-react-native';
import { Text } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { NativeSwitch } from '@/platform/chrome';
import { useTheme, type ThemeColors } from '@/theme';
import { useReadingThemedStyles } from '@/theme/useReadingStyles';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';

import { DisclosureItem } from './listDisclosureTransition';

export const useSettingsRowStyles = () => useReadingThemedStyles(makeSettingsRowStyles);
export const SettingsCardFill = createContext<string | undefined>(undefined);

export type SettingsGroupMessage = { text: string; testID?: string } | null | undefined | false;

export type SettingsGroupFooterAction = {
  accessibilityLabel: string;
  accessibilityRole?: 'button' | 'link';
  label: string;
  onPress(): void;
  testID?: string;
};

export function SettingsGroup({
  cardStyle,
  children,
  footer,
  footerAction,
  footerTestID,
  messages,
  testID,
  title,
  titleAccessory,
}: {
  cardStyle?: ViewStyle;
  children: ReactNode;
  footer?: string | null;
  footerAction?: SettingsGroupFooterAction | null;
  footerTestID?: string;
  messages?: ReadonlyArray<SettingsGroupMessage>;
  testID?: string;
  title?: string;
  titleAccessory?: ReactNode;
}) {
  const styles = useSettingsRowStyles();
  const cardFill = useContext(SettingsCardFill);
  const rows = Children.toArray(children);
  return (
    <DisclosureItem style={styles.group} testID={testID}>
      {title ? (
        <View style={styles.groupTitleRow}>
          <Text accessibilityRole="header" style={styles.groupTitle}>{title}</Text>
          {titleAccessory}
        </View>
      ) : null}
      {rows.length > 0 ? (
        <DisclosureItem style={[styles.card, cardStyle, cardFill && { backgroundColor: cardFill }]}>
          {rows.map((row, index) => (
            <DisclosureItem exit key={isValidElement(row) && row.key != null ? row.key : index}>
              {index > 0 ? <View style={styles.divider} /> : null}
              {row}
            </DisclosureItem>
          ))}
        </DisclosureItem>
      ) : null}
      {rows.length > 0 ? (
        <SettingsGroupFooter
          footer={footer}
          footerAction={footerAction}
          messages={messages}
          testID={footerTestID}
        />
      ) : null}
    </DisclosureItem>
  );
}

function SettingsGroupFooter({
  footer,
  footerAction,
  messages,
  testID,
}: {
  footer?: string | null;
  footerAction?: SettingsGroupFooterAction | null;
  messages?: ReadonlyArray<SettingsGroupMessage>;
  testID?: string;
}) {
  const styles = useSettingsRowStyles();
  const lines = messages?.filter((message): message is { text: string; testID?: string } => Boolean(message)) ?? [];
  if (!footer && lines.length === 0 && !footerAction) return null;
  return (
    <View style={styles.groupFooterStack}>
      {footer ? <Text style={styles.groupFooter} testID={testID}>{footer}</Text> : null}
      {lines.map((message, index) => (
        <Text accessibilityLiveRegion="polite" key={message.testID ?? index} style={styles.groupFooter} testID={message.testID}>
          {message.text}
        </Text>
      ))}
      {footerAction ? (
        <Pressable
          accessibilityLabel={footerAction.accessibilityLabel}
          accessibilityRole={footerAction.accessibilityRole ?? 'link'}
          hitSlop={{ top: 6, bottom: 8, left: 4, right: 8 }}
          onPress={footerAction.onPress}
          style={({ pressed }) => [styles.groupFooterActionRow, pressed && styles.pressed]}
          testID={footerAction.testID}
        >
          <Text style={styles.groupFooterAction}>{footerAction.label}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function ChoicePickerRow({
  disabled = false,
  expanded,
  label,
  onPress,
  testID,
  value,
}: {
  disabled?: boolean;
  expanded: boolean;
  label: string;
  onPress(): void;
  testID?: string;
  value: string;
}) {
  const styles = useSettingsRowStyles();
  const { colors } = useTheme();
  const Chevron = expanded ? ChevronUp : ChevronDown;
  return (
    <Pressable
      accessibilityLabel={`${label}: ${value}`}
      accessibilityRole="button"
      accessibilityState={disabled ? { disabled, expanded } : { expanded }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.row, (pressed || disabled) && styles.pressed]}
      testID={testID}
    >
      <View style={styles.rowLine}>
        <Text style={styles.rowLabel}>{label}</Text>
        <Text style={styles.rowValue} numberOfLines={1}>{value}</Text>
        <Chevron color={colors.textTertiary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
      </View>
    </Pressable>
  );
}

export function InfoRow({
  label,
  testID,
  value,
}: {
  label: string;
  testID?: string;
  value: string;
}) {
  const styles = useSettingsRowStyles();
  return (
    <View style={styles.row} testID={testID}>
      <View style={styles.rowLine}>
        <Text style={styles.rowLabel}>{label}</Text>
        <Text style={styles.rowValue} numberOfLines={1}>{value}</Text>
      </View>
    </View>
  );
}

export function ActionInfoRow({
  accessibilityLabel,
  accessibilityRole = 'button',
  chevron = true,
  destructive = false,
  disabled = false,
  label,
  lead,
  onPress,
  selected,
  testID,
  trailing,
  value = '',
}: {
  accessibilityLabel: string;
  accessibilityRole?: 'button' | 'link';
  chevron?: boolean;
  destructive?: boolean;
  disabled?: boolean;
  label: string;
  lead?: ReactNode;
  onPress?(): void;
  selected?: boolean;
  testID?: string;
  trailing?: ReactNode;
  value?: string;
}) {
  const styles = useSettingsRowStyles();
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole={accessibilityRole}
      accessibilityState={selected === undefined ? { disabled } : { disabled, selected }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.row, lead ? styles.mediaRow : null, selected && styles.selected,
        (pressed || disabled) && styles.pressed]}
      testID={testID}
    >
      <View style={styles.rowLine}>
        {lead}
        <Text style={[styles.rowLabel, destructive && { color: colors.destructive }]}>{label}</Text>
        {trailing}
        {value ? <Text style={styles.rowValue} numberOfLines={1}>{value}</Text> : null}
        {chevron ? <ChevronRight color={colors.textTertiary} size={iconSize.lg} strokeWidth={iconStroke.regular} /> : null}
      </View>
    </Pressable>
  );
}

export function SettingsSwitchRow({
  accessibilityLabel,
  disabled,
  label,
  onValueChange,
  switchTestID,
  testID,
  value,
}: {
  accessibilityLabel?: string;
  disabled?: boolean;
  label: string;
  onValueChange(value: boolean): void;
  switchTestID?: string;
  testID?: string;
  value: boolean;
}) {
  const styles = useSettingsRowStyles();
  const { colors } = useTheme();
  return (
    <View style={styles.switchRow} testID={testID}>
      <Text style={styles.rowLabel}>{label}</Text>
      <NativeSwitch
        accessibilityLabel={accessibilityLabel ?? label}
        disabled={disabled}
        onValueChange={onValueChange}
        seedColor={colors.inputCaret}
        testID={switchTestID}
        value={value}
      />
    </View>
  );
}

const makeSettingsRowStyles = (colors: ThemeColors) => StyleSheet.create({
  group: { gap: spacing.sm },
  groupTitleRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
    minHeight: spacing.xl,
    paddingHorizontal: spacing.md,
  },
  groupTitle: { color: colors.textTertiary, flex: 1, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.semibold },
  groupFooterStack: { gap: spacing.xs },
  groupFooter: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    paddingHorizontal: spacing.md,
  },
  groupFooterActionRow: {
    alignSelf: 'flex-start',
    paddingHorizontal: spacing.md,
  },
  groupFooterAction: {
    color: colors.textTertiary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  card: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  divider: { backgroundColor: colors.border, height: StyleSheet.hairlineWidth, marginLeft: spacing.lg },
  row: { gap: spacing.xs, justifyContent: 'center', minHeight: 52, paddingHorizontal: spacing.lg, paddingVertical: spacing.md },
  mediaRow: { paddingVertical: spacing.sm },
  selected: { backgroundColor: colors.surfaceChip },
  rowLine: { alignItems: 'center', flexDirection: 'row', gap: spacing.md },
  rowLabel: { color: colors.textPrimary, flex: 1, flexShrink: 1, fontSize: typeScale.body, fontWeight: fontWeight.medium, lineHeight: lineHeight.body, minWidth: 0 },
  rowValue: { color: colors.textSecondary, flexShrink: 0, fontSize: typeScale.body, fontWeight: fontWeight.regular, lineHeight: lineHeight.body, maxWidth: '60%', textAlign: 'right' },
  rowDetail: { color: colors.textSecondary, fontSize: typeScale.footnote, fontWeight: fontWeight.regular, lineHeight: lineHeight.caption },
  switchRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    minHeight: 52,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  pressed: mobileInteractionStyles.pressed,
});
