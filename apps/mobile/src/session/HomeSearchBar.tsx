/**
 * 首页任务搜索条。对齐桌面 SidebarInlineSearch 展开态:
 * 圆角 pill、左侧放大镜、占位「搜索标题或内容…」、有字时清空、右侧筛选钮。
 */
import { LoaderCircle, Search, SlidersHorizontal, X } from "lucide-react-native";
import { ActivityIndicator, Keyboard, Pressable, StyleSheet, View } from "react-native";
import { useTranslation } from "react-i18next";
import { Text, TextInput } from "@/components/AppText";
import { FilterReminderDot } from "@/components/FilterReminderDot";
import { mobileInteractionStyles } from "@/components/mobileInteractionStyles";
import { useReduceMotionEnabled } from "@/hooks/useReduceMotion";
import {
  NativePullDownMenu,
  type NativePullDownAction,
} from "@/platform/chrome";
import { useTheme, useThemedStyles, type ThemeColors } from "@/theme";
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
} from "@/theme/tokens";

export function HomeSearchBar({
  autoFocus,
  filterA11y,
  filterActions,
  filterActive,
  onChangeQuery,
  onDismiss,
  onFilterAction,
  onOpenFilter,
  padded = true,
  query,
  searching = false,
  poolCapped = false,
  testIDs,
}: {
  autoFocus: boolean;
  filterA11y?: string;
  filterActions?: readonly NativePullDownAction[];
  filterActive: boolean;
  onChangeQuery(value: string): void;
  onDismiss?: () => void;
  onFilterAction?(id: string): void;
  onOpenFilter(): void;
  padded?: boolean;
  query: string;
  searching?: boolean;
  poolCapped?: boolean;
  testIDs?: {
    clear?: string;
    filter?: string;
    input?: string;
    row?: string;
  };
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const reduceMotion = useReduceMotionEnabled();
  const trimmed = query.trim();
  const nativeFilter = Boolean(filterActions && onFilterAction);
  const filterButton = (
    <Pressable
      accessibilityLabel={filterA11y ?? t("devices.list.search.filterA11y")}
      accessibilityRole="button"
      accessibilityState={{ selected: filterActive }}
      hitSlop={6}
      onPress={nativeFilter ? () => undefined : onOpenFilter}
      style={({ pressed }) => [styles.iconButton, pressed && styles.pressed]}
      testID={testIDs?.filter ?? "home.searchFilterButton"}
    >
      <SlidersHorizontal
        color={filterActive ? colors.textPrimary : colors.textSecondary}
        size={iconSize.md}
        strokeWidth={iconStroke.regular}
      />
      {filterActive ? <FilterReminderDot offset={styles.filterDotOffset} /> : null}
    </Pressable>
  );
  return (
    <View
      style={[styles.row, !padded && styles.rowFlush]}
      testID={testIDs?.row ?? "home.searchRow"}
    >
      <View style={styles.pill}>
        {searching ? (
          <View
            accessible
            accessibilityLabel={t("devices.resources.loading")}
            accessibilityRole="progressbar"
            accessibilityState={{ busy: true }}
            style={{ width: iconSize.md, height: iconSize.md }}
          >
            {reduceMotion !== false ? (
              <LoaderCircle color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
            ) : (
              <ActivityIndicator color={colors.textSecondary} size="small" style={{ width: iconSize.md, height: iconSize.md }} />
            )}
          </View>
        ) : (
          <Search
            color={colors.textSecondary}
            size={iconSize.md}
            strokeWidth={iconStroke.regular}
          />
        )}
        <TextInput
          accessibilityLabel={t("devices.list.search.placeholder")}
          autoCapitalize="none"
          autoCorrect={false}
          autoFocus={autoFocus}
          onChangeText={onChangeQuery}
          placeholder={t("devices.list.search.placeholder")}
          placeholderTextColor={colors.textPlaceholder}
          style={styles.input}
          testID={testIDs?.input ?? "home.searchInput"}
          value={query}
        />
        {trimmed || onDismiss ? (
          <Pressable
            accessibilityLabel={
              trimmed
                ? t("devices.detail.search.clearA11y")
                : t("devices.detail.search.closeInputA11y")
            }
            accessibilityRole="button"
            hitSlop={6}
            onPress={() => {
              if (trimmed) {
                onChangeQuery("");
                return;
              }
              Keyboard.dismiss();
              onDismiss?.();
            }}
            style={({ pressed }) => [
              styles.iconButton,
              pressed && styles.pressed,
            ]}
            testID={testIDs?.clear ?? "home.searchClearButton"}
          >
            <X
              color={colors.textTertiary}
              size={iconSize.md}
              strokeWidth={iconStroke.regular}
            />
          </Pressable>
        ) : null}
        {filterActions && onFilterAction ? (
          <NativePullDownMenu actions={filterActions} onAction={onFilterAction}>
            {filterButton}
          </NativePullDownMenu>
        ) : (
          filterButton
        )}
      </View>
      {poolCapped && !searching ? <Text style={styles.partial}>{t("devices.list.search.partial")}</Text> : null}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    partial: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      marginTop: spacing.xs,
    },
    row: {
      paddingBottom: spacing.sm,
      paddingHorizontal: spacing.lg,
    },
    rowFlush: {
      paddingBottom: 0,
      paddingHorizontal: 0,
    },
    pill: {
      alignItems: "center",
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: "row",
      gap: spacing.sm,
      minHeight: 44,
      paddingLeft: spacing.lg,
      paddingRight: spacing.xs,
    },
    // §3「次级正文 · 搜索框」15;单行输入框不设行高(iOS 占位字 / 光标偏位)。
    input: {
      color: colors.textPrimary,
      flex: 1,
      fontSize: typeScale.bodySmall,
      minWidth: 0,
      paddingVertical: spacing.sm,
    },
    iconButton: {
      alignItems: "center",
      height: 36,
      justifyContent: "center",
      position: "relative",
      width: 36,
    },
    filterDotOffset: { right: 7, top: 7 },
    pressed: mobileInteractionStyles.pressed,
  });
