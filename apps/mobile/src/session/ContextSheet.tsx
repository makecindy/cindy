import { ErrorNotice } from '@/components/ErrorNotice';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight, Folder, Plus } from 'lucide-react-native';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Switch,
  View,
  useWindowDimensions,
} from 'react-native';
import { Text, TextInput } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MOBILE_COMPOSER_CONTROL_SIZE } from '@/session/composerVoiceButtonAnchor';
import { computeContextSheetSnapHeights, type ContextSheetSnap } from '@/session/contextSheetModel';
import { SheetModal } from '@/session/SheetModal';
import { SheetSurface } from '@/session/SheetSurface';
import { AnchoredPullDownMenu } from '@/platform/chrome/AnchoredPullDownMenu';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';

export interface ContextSheetProps {
  visible: boolean;
  onClose: () => void;
  title: string;
  onBack?: () => void;
  keyboardAvoidingBehavior: 'height' | 'padding' | undefined;
  children: ReactNode;
  media?: ReactNode;
  error?: string | null;
  footer?: ReactNode;
  testID?: string;
}

const DismissAction = createContext<(action: () => void) => void>((action) => action());

export function useContextSheetDismissAction() {
  return useContext(DismissAction);
}

export function ContextSheet({
  visible,
  onClose,
  title,
  onBack,
  keyboardAvoidingBehavior,
  children,
  media,
  error,
  footer,
  testID,
}: ContextSheetProps) {
  const styles = useThemedStyles(makeContextSheetStyles);
  const { t } = useTranslation();
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [snap, setSnap] = useState<ContextSheetSnap>('half');
  const pendingAfterClose = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!visible) return;
    setSnap('half');
    pendingAfterClose.current = null;
  }, [visible]);

  const heights = useMemo(() => computeContextSheetSnapHeights({
    safeAreaTopInset: insets.top,
    screenHeight: windowHeight,
  }), [insets.top, windowHeight]);

  return (
    <DismissAction.Provider
      value={(action) => {
        pendingAfterClose.current = action;
        onClose();
      }}
    >
      <SheetModal
        backdropTestID={testID ? `${testID}.backdrop` : undefined}
        keyboardAvoiding
        keyboardAvoidingBehavior={keyboardAvoidingBehavior}
        onBackdropPress={onClose}
        onClosed={() => {
          const action = pendingAfterClose.current;
          pendingAfterClose.current = null;
          action?.();
        }}
        onRequestClose={onBack ?? onClose}
        visible={visible}
      >
        <SheetSurface
          backAccessibilityLabel={t('interaction.contextSheet.backAccessibility')}
          bottomInset={insets.bottom}
          footer={footer}
          heights={heights}
          onBack={onBack}
          onClose={onClose}
          onSnapChange={setSnap}
          snap={snap}
          testID={testID}
          title={title}
        >
          {media}
          {children}
          {error ? <ErrorNotice message={error} /> : null}
        </SheetSurface>
      </SheetModal>
    </DismissAction.Provider>
  );
}

export interface ContextSheetGroupProps {
  label: string;
  children: ReactNode;
  footer?: string | null;
  footerTone?: 'secondary' | 'error';
  footerTestID?: string;
}

export function ContextSheetGroup({ label, children, footer, footerTone, footerTestID }: ContextSheetGroupProps) {
  const styles = useThemedStyles(makeContextSheetStyles);
  return (
    <View style={styles.group}>
      {label ? <Text style={styles.groupLabel}>{label}</Text> : null}
      <GroupRows>{children}</GroupRows>
      {footer ? <ContextSheetNote text={footer} tone={footerTone} testID={footerTestID} /> : null}
    </View>
  );
}

function GroupRows({ children }: { children: ReactNode }) {
  const styles = useThemedStyles(makeContextSheetStyles);
  const rows: ReactNode[] = [];
  let index = 0;
  for (const child of flattenChildren(children)) {
    if (index > 0) rows.push(<View key={`sep-${index}`} style={styles.separator} />);
    rows.push(child);
    index += 1;
  }
  return <>{rows}</>;
}

function flattenChildren(children: ReactNode): ReactNode[] {
  if (children === null || children === undefined || typeof children === 'boolean') return [];
  if (Array.isArray(children)) return children.flatMap(flattenChildren);
  return [children];
}

export interface ContextSheetRowTrailingAction {
  icon: ReactNode;
  iosSystemName?: string;
  accessibilityLabel: string;
  onPress: () => void;
  disabled?: boolean;
  testID?: string;
}

export interface ContextSheetRowProps {
  dismissBeforePress?: boolean;
  icon?: ReactNode;
  label: string;
  value?: string;
  valueTone?: 'secondary' | 'error';
  valueTestID?: string;
  onPress: () => void;
  onLongPress?: () => void;
  trailing?: 'chevron' | ReactNode;
  trailingSize?: number;
  trailingAction?: ContextSheetRowTrailingAction;
  disabled?: boolean;
  busy?: boolean;
  accessibilityHint?: string;
  testID?: string;
  destructive?: boolean;
  detail?: string;
  detailLines?: number;
}

export function ContextSheetRow({
  dismissBeforePress = false,
  icon,
  label,
  value,
  valueTone,
  valueTestID,
  onPress,
  onLongPress,
  trailing,
  trailingSize,
  trailingAction,
  disabled,
  busy,
  accessibilityHint,
  testID,
  destructive = false,
  detail,
  detailLines = 1,
}: ContextSheetRowProps) {
  const styles = useThemedStyles(makeContextSheetStyles);
  const { colors } = useTheme();
  const dismiss = useContext(DismissAction);
  return (
    <Pressable
      accessibilityHint={accessibilityHint}
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ disabled: disabled || busy }}
      disabled={disabled || busy}
      onLongPress={onLongPress}
      onPress={() => (dismissBeforePress ? dismiss(onPress) : onPress())}
      style={({ pressed }) => [styles.row, detail ? styles.rowWithDetail : undefined, pressed && styles.rowPressed, disabled && styles.rowDisabled]}
      testID={testID}
    >
      <View style={styles.rowLeft}>
        {icon}
        {detail ? (
          <View style={styles.rowTextColumn}>
            <Text numberOfLines={1} style={[styles.rowLabel, destructive && { color: colors.destructive }]}>{label}</Text>
            <Text numberOfLines={detailLines} style={styles.rowDetail}>{detail}</Text>
          </View>
        ) : (
          <Text style={[styles.rowLabel, destructive && { color: colors.destructive }]}>{label}</Text>
        )}
      </View>
      <View style={[
        styles.rowTrailing,
        (!value || trailingAction) && styles.rowTrailingFixed,
        !busy && !trailingAction && trailing && trailing !== 'chevron' && trailingSize != null
          ? { width: trailingSize, height: trailingSize, justifyContent: 'center' as const }
          : undefined,
      ]}>
        {busy ? (
          <ActivityIndicator color={colors.textSecondary} size="small" />
        ) : (
          <>
            {value ? (
              <Text
                numberOfLines={1}
                style={[
                  valueTone ? styles.rowStatusValue : styles.rowValue,
                  valueTone === 'error' && styles.rowValueError,
                ]}
                testID={valueTestID}
              >
                {value}
              </Text>
            ) : null}
            {trailingAction ? (
              <Pressable
                accessibilityLabel={trailingAction.accessibilityLabel}
                accessibilityRole="button"
                disabled={disabled || busy || trailingAction.disabled}
                hitSlop={10}
                onPress={(event) => {
                  event.stopPropagation?.();
                  trailingAction.onPress();
                }}
                style={({ pressed }) => [styles.rowTrailingAction, pressed && styles.rowTrailingActionPressed]}
                testID={trailingAction.testID}
              >
                {trailingAction.icon}
              </Pressable>
            ) : trailing === 'chevron' ? (
              <ChevronRight color={colors.textTertiary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
            ) : (
              trailing ?? null
            )}
          </>
        )}
      </View>
    </Pressable>
  );
}

export interface ContextSheetToggleRowProps {
  icon?: ReactNode;
  label: string;
  value: boolean;
  onValueChange: (value: boolean) => void;
  disabled?: boolean;
  testID?: string;
}

export function ContextSheetToggleRow({
  icon,
  label,
  value,
  onValueChange,
  disabled,
  testID,
}: ContextSheetToggleRowProps) {
  const styles = useThemedStyles(makeContextSheetStyles);
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled: !!disabled }}
      disabled={disabled}
      onPress={() => onValueChange(!value)}
      style={({ pressed }) => [styles.row, pressed && styles.rowPressed, disabled && styles.rowDisabled]}
      testID={testID}
    >
      <View style={styles.rowLeft}>
        {icon}
        <Text style={styles.rowLabel}>{label}</Text>
      </View>
      <Switch
        accessibilityElementsHidden
        disabled={disabled}
        importantForAccessibility="no"
        onValueChange={onValueChange}
        thumbColor={value ? colors.ctaText : colors.textSecondary}
        trackColor={{ false: colors.surfaceChip, true: colors.cta }}
        value={value}
      />
    </Pressable>
  );
}

export interface ContextSheetFooterButtonProps {
  label: string;
  onPress: () => void;
  busy?: boolean;
  disabled?: boolean;
  testID?: string;
}

export function ContextSheetFooterButton({
  label,
  onPress,
  busy,
  disabled,
  testID,
}: ContextSheetFooterButtonProps) {
  return (
    <MainWindowActionButton
      action={{ busy, disabled, label, onPress, testID, tone: 'primary' }}
    />
  );
}

export function ContextSheetNote({ text, tone = 'secondary', testID }: {
  text: string;
  tone?: 'secondary' | 'error';
  testID?: string;
}) {
  const styles = useThemedStyles(makeContextSheetStyles);
  return (
    <Text style={[styles.note, tone === 'error' && styles.noteError]} testID={testID}>{text}</Text>
  );
}

export function ContextSheetError({ text, testID }: { text: string; testID?: string }) {
  return <ErrorNotice message={text} messageTestID={testID} />;
}

export interface ContextSheetInfoCardProps {
  icon?: ReactNode;
  title: string;
  badge?: string;
  badgeTone?: 'secondary' | 'error';
  subtitle?: string | null;
  path?: string | null;
  testID?: string;
}

export function ContextSheetInfoCard({
  icon,
  title,
  badge,
  badgeTone = 'secondary',
  subtitle,
  path,
  testID,
}: ContextSheetInfoCardProps) {
  const styles = useThemedStyles(makeContextSheetStyles);
  const { colors } = useTheme();
  return (
    <View style={styles.infoCard} testID={testID}>
      <View style={styles.infoHeader}>
        <View style={styles.infoTitleWrap}>
          {icon}
          <Text numberOfLines={1} style={styles.infoTitle}>{title}</Text>
        </View>
        {badge ? (
          <Text
            numberOfLines={1}
            style={[styles.infoBadge, badgeTone === 'error' && styles.infoBadgeError]}
          >
            {badge}
          </Text>
        ) : null}
      </View>
      {subtitle ? (
        <Text numberOfLines={1} style={styles.infoSubtitle}>{subtitle}</Text>
      ) : null}
      {path ? (
        <View style={styles.infoPathRow}>
          <Folder color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
          <Text ellipsizeMode="middle" numberOfLines={1} style={styles.infoPath}>{path}</Text>
        </View>
      ) : null}
    </View>
  );
}

export interface ContextSheetChoiceRowProps<T extends string> {
  label: string;
  options: readonly { id: T; label: string }[];
  value: T | null;
  onChange: (value: T) => void;
  disabled?: boolean;
  testID?: string;
}

export interface ContextSheetSelectRowProps {
  label: string;
  options: readonly { id: string; label: string; detail?: string; disabled?: boolean }[];
  value: string;
  onChange(value: string): void;
  disabled?: boolean;
  testID?: string;
}

export function ContextSheetSelectRow(props: ContextSheetSelectRowProps) {
  const { colors } = useTheme();
  const row = (
    <ContextSheetRow
      icon={null}
      disabled={props.disabled}
      label={props.options.find((option) => option.id === props.value)?.label ?? props.label}
      onPress={() => undefined}
      trailing={<ChevronDown color={colors.textSecondary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
    />
  );
  if (props.disabled) return row;
  return (
    <AnchoredPullDownMenu
      accessibilityLabel={props.label}
      actions={props.options.map((option) => ({
        id: option.id,
        title: option.label,
        subtitle: option.detail,
        disabled: props.disabled || option.disabled,
        state: option.id === props.value ? 'on' : 'off',
      }))}
      onAction={(id) => {
        if (!props.disabled && props.options.some((option) => option.id === id && !option.disabled)) {
          props.onChange(id);
        }
      }}
      testID={props.testID}
    >
      {row}
    </AnchoredPullDownMenu>
  );
}

export function ContextSheetChoiceRow<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled,
  testID,
}: ContextSheetChoiceRowProps<T>) {
  const styles = useThemedStyles(makeContextSheetStyles);
  return (
    <View accessibilityLabel={label} accessibilityRole="radiogroup" style={styles.choiceRow} testID={testID}>
      <View style={styles.choicePills}>
        {options.map((option) => {
          const selected = option.id === value;
          return (
            <Pressable
              accessibilityLabel={option.label}
              accessibilityRole="radio"
              accessibilityState={{ checked: selected, disabled }}
              disabled={disabled}
              key={option.id}
              onPress={() => onChange(option.id)}
              style={styles.choiceHitArea}
              testID={testID ? `${testID}.${option.id}` : undefined}
            >
              {({ pressed }) => (
                <View
                  style={[
                    styles.choicePill,
                    selected && styles.choicePillSelected,
                    pressed && styles.rowPressed,
                    disabled && styles.rowDisabled,
                  ]}
                >
                  <Text style={[styles.choicePillText, selected && styles.choicePillTextSelected]}>{option.label}</Text>
                </View>
              )}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export interface ContextSheetChipRowProps {
  label: string;
  chips: readonly { id: string; label: string }[];
  value: string | null;
  onChange: (id: string) => void;
  onLongPress?: (id: string) => void;
  longPressHint?: string;
  add?: { label: string; selected: boolean; onPress: () => void };
  disabled?: boolean;
  testID?: string;
}

export function ContextSheetChipRow({
  label,
  chips,
  value,
  onChange,
  onLongPress,
  longPressHint,
  add,
  disabled,
  testID,
}: ContextSheetChipRowProps) {
  const styles = useThemedStyles(makeContextSheetStyles);
  const { colors } = useTheme();
  return (
    <View accessibilityLabel={label} accessibilityRole="radiogroup" style={styles.choiceRow} testID={testID}>
      <View style={styles.choicePills}>
        {chips.map((chip) => {
          const selected = chip.id === value;
          return (
            <Pressable
              accessibilityHint={onLongPress ? longPressHint : undefined}
              accessibilityLabel={chip.label}
              accessibilityRole="radio"
              accessibilityState={{ checked: selected, disabled }}
              disabled={disabled}
              key={chip.id}
              onLongPress={onLongPress ? () => onLongPress(chip.id) : undefined}
              onPress={() => onChange(chip.id)}
              style={styles.choiceHitArea}
              testID={testID ? `${testID}.${chip.id}` : undefined}
            >
              {({ pressed }) => (
                <View
                  style={[
                    styles.choicePill,
                    selected && styles.choicePillSelected,
                    pressed && styles.rowPressed,
                    disabled && styles.rowDisabled,
                  ]}
                >
                  <Text numberOfLines={1} style={[styles.choicePillText, selected && styles.choicePillTextSelected]}>{chip.label}</Text>
                </View>
              )}
            </Pressable>
          );
        })}
        {add ? (
          <Pressable
            accessibilityLabel={add.label}
            accessibilityRole="button"
            accessibilityState={{ selected: add.selected, disabled }}
            disabled={disabled}
            onPress={add.onPress}
            style={styles.choiceHitArea}
            testID={testID ? `${testID}.add` : undefined}
          >
            {({ pressed }) => (
              <View
                style={[
                  styles.choicePill,
                  styles.choicePillIcon,
                  add.selected && styles.choicePillSelected,
                  pressed && styles.rowPressed,
                  disabled && styles.rowDisabled,
                ]}
              >
                <Plus
                  color={add.selected ? colors.ctaText : colors.textPrimary}
                  size={iconSize.md}
                  strokeWidth={iconStroke.regular}
                />
              </View>
            )}
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

export interface ContextSheetToolbarRowProps {
  menu?: {
    accessibilityLabel: string;
    icon: ReactNode;
    value: string;
    options: readonly { id: string; label: string }[];
    onChange: (id: string) => void;
    testID?: string;
  } | null;
  action: {
    label: string;
    accessibilityLabel: string;
    onPress: () => void;
    dismissBeforePress?: boolean;
    testID?: string;
  };
  disabled?: boolean;
}

function ContextSheetToolbarRow({ menu, action, disabled }: ContextSheetToolbarRowProps) {
  const styles = useThemedStyles(makeContextSheetStyles);
  const { colors } = useTheme();
  const dismiss = useContext(DismissAction);
  const menuButton = menu ? (
    <View style={[styles.toolbarIconButton, disabled && styles.rowDisabled]}>{menu.icon}</View>
  ) : null;
  return (
    <View style={styles.toolbarRow}>
      {menu && menuButton ? (
        disabled ? menuButton : (
          <AnchoredPullDownMenu
            accessibilityLabel={menu.accessibilityLabel}
            actions={menu.options.map((option) => ({
              id: option.id,
              title: option.label,
              state: option.id === menu.value ? 'on' as const : 'off' as const,
            }))}
            onAction={(id) => {
              if (menu.options.some((option) => option.id === id)) menu.onChange(id);
            }}
            testID={menu.testID}
          >
            {menuButton}
          </AnchoredPullDownMenu>
        )
      ) : null}
      <View style={styles.toolbarSpacer} />
      <Pressable
        accessibilityLabel={action.accessibilityLabel}
        accessibilityRole="button"
        accessibilityState={{ disabled }}
        disabled={disabled}
        hitSlop={8}
        onPress={() => (action.dismissBeforePress ? dismiss(action.onPress) : action.onPress())}
        style={({ pressed }) => [styles.toolbarAction, pressed && styles.rowPressed, disabled && styles.rowDisabled]}
        testID={action.testID}
      >
        <Text numberOfLines={1} style={styles.toolbarActionText}>{action.label}</Text>
        <ChevronDown color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
      </Pressable>
    </View>
  );
}

export interface ContextSheetTextFieldProps {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  accessibilityLabel: string;
  multiline?: boolean;
  disabled?: boolean;
  maxLength?: number;
  autoFocus?: boolean;
  testID?: string;
  toolbar?: ContextSheetToolbarRowProps;
}

export function ContextSheetTextField({
  value,
  onChange,
  placeholder,
  accessibilityLabel,
  multiline,
  disabled,
  maxLength,
  autoFocus,
  testID,
  toolbar,
}: ContextSheetTextFieldProps) {
  const styles = useThemedStyles(makeContextSheetStyles);
  const { colors } = useTheme();
  const input = (
    <TextInput
      accessibilityLabel={accessibilityLabel}
      autoFocus={autoFocus}
      editable={!disabled}
      maxLength={maxLength}
      multiline={multiline}
      onChangeText={onChange}
      placeholder={placeholder}
      placeholderTextColor={colors.textTertiary}
      style={[styles.textField, multiline && styles.textFieldMultiline, toolbar && styles.textFieldInBox]}
      testID={testID}
      value={value}
    />
  );
  if (!toolbar) return input;
  return (
    <View style={styles.textFieldBox}>
      {input}
      <ContextSheetToolbarRow {...toolbar} disabled={toolbar.disabled ?? disabled} />
    </View>
  );
}

const ROW_HEIGHT = 48;

function makeContextSheetStyles(colors: ThemeColors) {
  return {
    errorText: {
      color: colors.errorText,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    group: {
      paddingTop: spacing.lg,
    },
    groupLabel: {
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.semibold,
    },
    separator: {
      backgroundColor: colors.border,
      height: StyleSheet.hairlineWidth,
    },
    row: {
      alignItems: 'center' as const,
      flexDirection: 'row' as const,
      minHeight: ROW_HEIGHT,
      justifyContent: 'space-between' as const,
    },
    rowWithDetail: {
      paddingVertical: spacing.sm + 2,
    },
    rowPressed: mobileInteractionStyles.pressed,
    rowDisabled: {
      opacity: 0.4,
    },
    rowLeft: {
      alignItems: 'center' as const,
      flexDirection: 'row' as const,
      flexShrink: 1,
      gap: spacing.md,
    },
    rowLabel: {
      color: colors.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
    },
    rowValue: {
      color: colors.textSecondary,
      flexShrink: 1,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.regular,
      maxWidth: '60%' as const,
    },
    rowStatusValue: {
      color: colors.textSecondary,
      flexShrink: 0,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    rowValueError: {
      color: colors.errorText,
    },
    rowTrailingAction: {
      alignItems: 'center' as const,
      borderRadius: radius.pill,
      flexShrink: 0,
      height: 32,
      justifyContent: 'center' as const,
      width: 32,
    },
    rowTrailingActionPressed: {
      backgroundColor: colors.surfaceChip,
    },
    rowTextColumn: {
      flexShrink: 1,
      gap: 2,
    },
    rowDetail: {
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    note: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      paddingVertical: spacing.sm,
    },
    noteError: {
      color: colors.errorText,
    },
    choiceRow: {
      gap: spacing.sm,
      paddingVertical: spacing.sm,
    },
    choicePills: {
      columnGap: spacing.sm,
      flexDirection: 'row' as const,
      flexWrap: 'wrap' as const,
    },
    choiceHitArea: {
      height: 44,
      justifyContent: 'center' as const,
    },
    choicePill: {
      alignItems: 'center' as const,
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      height: 32,
      justifyContent: 'center' as const,
      paddingHorizontal: spacing.md,
    },
    choicePillSelected: {
      backgroundColor: colors.cta,
    },
    choicePillText: {
      color: colors.textPrimary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    choicePillTextSelected: {
      color: colors.ctaText,
    },
    choicePillIcon: {
      paddingHorizontal: 0,
      width: 32,
    },
    textFieldBox: {
      backgroundColor: colors.surface,
      borderColor: colors.border,
      borderRadius: radius.control,
      borderWidth: StyleSheet.hairlineWidth,
      marginVertical: spacing.sm,
    },
    textFieldInBox: {
      backgroundColor: 'transparent',
      borderWidth: 0,
      marginVertical: 0,
    },
    toolbarRow: {
      alignItems: 'center' as const,
      flexDirection: 'row' as const,
      gap: spacing.sm,
      minHeight: 44,
      paddingHorizontal: spacing.sm,
    },
    toolbarSpacer: {
      flex: 1,
    },
    toolbarIconButton: {
      alignItems: 'center' as const,
      backgroundColor: colors.sheetActionSurface,
      borderColor: colors.sheetActionBorder,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      height: MOBILE_COMPOSER_CONTROL_SIZE,
      justifyContent: 'center' as const,
      width: MOBILE_COMPOSER_CONTROL_SIZE,
    },
    toolbarAction: {
      alignItems: 'center' as const,
      backgroundColor: colors.sheetActionSurface,
      borderColor: colors.sheetActionBorder,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row' as const,
      flexShrink: 1,
      gap: spacing.xs,
      minHeight: MOBILE_COMPOSER_CONTROL_SIZE,
      minWidth: 0,
      paddingHorizontal: spacing.md,
    },
    toolbarActionText: {
      color: colors.textPrimary,
      flexShrink: 1,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
      minWidth: 0,
    },
    textField: {
      backgroundColor: colors.surface,
      borderColor: colors.border,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      color: colors.textPrimary,
      fontSize: typeScale.body,
      marginVertical: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm + 2,
    },
    textFieldMultiline: {
      borderRadius: radius.control,
      minHeight: 96,
      textAlignVertical: 'top' as const,
    },
    rowTrailing: {
      alignItems: 'center' as const,
      flexDirection: 'row' as const,
      flexShrink: 1,
      gap: spacing.sm,
      marginLeft: spacing.sm,
    },
    rowTrailingFixed: {
      flexShrink: 0,
    },
    infoCard: {
      backgroundColor: colors.surface,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      gap: spacing.xs,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm + 2,
    },
    infoHeader: {
      alignItems: 'center' as const,
      flexDirection: 'row' as const,
      gap: spacing.sm,
      justifyContent: 'space-between' as const,
    },
    infoTitleWrap: {
      alignItems: 'center' as const,
      flexDirection: 'row' as const,
      flexShrink: 1,
      gap: spacing.sm,
    },
    infoTitle: {
      color: colors.textPrimary,
      flexShrink: 1,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.medium,
    },
    infoBadge: {
      color: colors.textSecondary,
      flexShrink: 0,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    infoBadgeError: {
      color: colors.errorText,
    },
    infoSubtitle: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    infoPathRow: {
      alignItems: 'center' as const,
      flexDirection: 'row' as const,
      gap: spacing.xs,
    },
    infoPath: {
      color: colors.textTertiary,
      flexShrink: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
  };
}
