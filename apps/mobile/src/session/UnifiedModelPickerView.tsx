import type { LayoutRectangle, ScrollViewInstance, TextInputInstance } from 'react-native';
import { ModelSpeedIcon } from "./ModelSpeedIcon";
import { ModelQuotaBar } from "./ModelQuotaBar";
import { QuotaLeftPie } from "./QuotaLeftPie";
import { codexEffortDescription, quickSpeedFast, quickSpeedOf, subtitleWithoutEffort } from "./modelQuickConfig";
import { ErrorNotice, ErrorNoticeAction } from "@/components/ErrorNotice";
import type { ReactNode } from "react";
import { Fragment, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { FloatingSheetContext } from "@/platform/AdaptiveWindowContext";
import {
  Brain,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  ChevronUp,
  Check,
  LayoutGrid,
  Search,
  SlidersHorizontal,
  Sparkles,
  Star,
  X,
  Zap,
} from "lucide-react-native";
import { ActivityIndicator, Pressable, FlatList, Platform, ScrollView, StyleSheet, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import { Text, TextInput } from "@/components/AppText";
import { MobileAgentMark } from "@/components/MobileAgentMark";
import {
  NativePullDownMenu,
  NativeSwitch,
  usesNativePullDownMenu,
  type NativePullDownAction,
} from "@/platform/chrome";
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
} from "@/theme";
import { MobileModelIconMark, MobileProviderMark } from "./MobileProviderMark";
import { groupSourceFilters } from "./remoteSourceFilters";
import { modelPickerGroupLayout, pluginEngineRowDetails, type ModelPickerGroupLayout } from "./modelPickerGroupLayout";
import { SheetModal } from "./SheetModal";
import { SHEET_HORIZONTAL_PADDING, SheetSurface } from "./SheetSurface";
import {
  computeContextSheetSnapHeights,
  type ContextSheetSnap,
} from "./contextSheetModel";
import { mobileAgentLabel } from "./sessionAgentSwitch";
import type {
  UnifiedMobileModelGroupRow,
  UnifiedMobilePickerViewProps,
  UnifiedMobilePluginEngineGroup,
  UnifiedMobilePluginEngineRow,
  UnifiedMobileQuickOptions,
  UnifiedMobileQuota,
  UnifiedMobileRow,
  UnifiedMobileRowFavorite,
  UnifiedMobileSubTab,
} from "./UnifiedModelPickerSheet";
import { MODEL_GROUPS_FILTER_ID } from "./sourceRouteProviders";
import { PluginEngineMark } from "./PluginEngineMark";
import { mobileInteractionStyles } from "@/components/mobileInteractionStyles";

type MobileGroup = UnifiedMobilePickerViewProps["groups"][number];
type SourceFilter = UnifiedMobilePickerViewProps["filters"][number];

const EMPTY_MODEL_ITEMS: readonly never[] = [];
const extractModelItemKey = (item: { key: string }) => item.key;

type PickerStyles = ReturnType<typeof makeStyles>;

const MORE_SETTINGS = "more-settings";
const TOGGLE_FAVORITE = "toggle-favorite";

function favoriteActions<Row>(
  favorite: UnifiedMobileRowFavorite<Row> | undefined,
  row: Row,
  t: TFunction,
): NativePullDownAction[] {
  const saved = favorite?.savedOf(row) ?? null;
  return saved === null
    ? []
    : [{ id: TOGGLE_FAVORITE, title: t(saved ? "models.unified.removeFavorite" : "models.unified.addFavorite") }];
}

const AndroidModelRow = memo(function AndroidModelRow({
  row,
  mixed,
  showRowQuota,
  separator,
  busy,
  selecting,
  testIDPrefix,
  rowQuick,
  onSelect,
  onOptions,
  colors,
  styles,
  t,
}: {
  row: UnifiedMobileRow;
  mixed: boolean;
  showRowQuota: boolean;
  separator: boolean;
  busy: boolean;
  selecting: boolean;
  testIDPrefix: string;
  rowQuick?: UnifiedMobilePickerViewProps["rowQuick"];
  onSelect(row: UnifiedMobileRow): void;
  onOptions(row: UnifiedMobileRow): void;
  colors: ThemeColors;
  styles: PickerStyles;
  t: TFunction;
}) {
  const disabled = busy || row.disabled;
  const quick = rowQuick?.optionsOf(row) ?? null;
  const notice = [row.sourceUnavailableReason, row.windowNotice].filter(Boolean).join(" · ");
  const identity = subtitleWithoutEffort(row.subtitle, row.effortLabel);
  const origin = mixed
    ? [row.originLabel ?? row.providerMark.name, identity].filter(Boolean).join(" · ")
    : "";
  const quota = showRowQuota ? row.quotaLabel : null;
  const parts = quick
    ? row.effortLabel
      ? { text: row.effortLabel, fast: row.config.fast }
      : { text: t(`models.options.speed.${quickSpeedOf(row.config.fast)}`) }
    : { text: row.effortLabel, fast: row.config.fast };
  const testID = `${testIDPrefix}.model.${row.key}`;
  const quickLabel = [
    t("models.picker.configureAccessibility", { model: row.entry.displayName }),
    mobileAgentLabel(row.config.agent),
    row.effortLabel,
    row.config.fast ? t(`models.options.speed.${quickSpeedOf(row.config.fast)}`) : null,
  ].filter(Boolean).join(", ");
  const quickActions: NativePullDownAction[] | null = quick
    ? [
        ...(quick.efforts.length
          ? [{
              id: "effort",
              title: t("models.options.reasoningEffort"),
              displayInline: true,
              subactions: quick.efforts.map((effort) => {
                const subtitle = codexEffortDescription(t, row.config.agent, quick.efforts, effort, { topTiersOnly: true }) ?? undefined;
                return {
                  id: `effort:${effort}`,
                  title: t(`models.options.effortLevels.${effort}`, { defaultValue: effort }),
                  ...(subtitle ? { subtitle } : {}),
                  state: effort === row.config.effort ? ("on" as const) : ("off" as const),
                  disabled: busy,
                };
              }),
            }]
          : []),
        ...(quick.speeds.length
          ? [{
              id: "speed",
              title: t("models.options.speed.label"),
              displayInline: true,
              subactions: quick.speeds.map((speed) => ({
                id: `speed:${speed}`,
                title: t(`models.options.speed.${speed}`),
                state: quickSpeedOf(row.config.fast) === speed ? ("on" as const) : ("off" as const),
                disabled: busy,
              })),
            }]
          : []),
        ...favoriteActions(rowQuick?.favorite, row, t),
        { id: MORE_SETTINGS, title: t("models.unified.moreSettings") },
      ]
    : null;
  const applyQuick = (id: string) => {
    if (busy || !quick) return;
    if (id === MORE_SETTINGS) {
      onOptions(row);
      return;
    }
    if (id === TOGGLE_FAVORITE) {
      rowQuick?.favorite?.onToggle(row);
      return;
    }
    const [kind, value] = [id.slice(0, id.indexOf(":")), id.slice(id.indexOf(":") + 1)];
    if (kind === "effort" && quick.efforts.includes(value)) rowQuick?.onChange(row, { ...row.config, effort: value });
    const speed = quick.speeds.find((item) => item === value);
    if (kind === "speed" && speed) rowQuick?.onChange(row, { ...row.config, fast: quickSpeedFast(speed) });
  };
  return (
    <View>
      {separator ? <View style={styles.separator} /> : null}
      <View style={styles.modelRow}>
        <Pressable
          accessibilityLabel={[
            row.entry.displayName,
            row.remoteDevice?.name,
            mobileAgentLabel(row.config.agent),
            row.subtitle,
            notice,
            row.config.fast ? t("models.options.fastMode") : null,
            row.quotaLabel,
          ].filter(Boolean).join(", ")}
          accessibilityRole="button"
          accessibilityState={{ selected: row.selected, disabled, busy: selecting }}
          disabled={disabled}
          onPress={() => onSelect(row)}
          style={({ pressed }) => [
            styles.modelMain,
            disabled && styles.rowDisabled,
            pressed && styles.pressed,
          ]}
          testID={testID}
        >
          <View style={styles.leading}>
            <MobileModelIconMark
              icon={row.entry.icon}
              {...row.providerMark}
              color={colors.textSecondary}
              remote={row.remoteDevice != null}
            />
          </View>
          <View style={styles.rowMain}>
            <View style={styles.titleLine}>
              <Text
                numberOfLines={1}
                style={[styles.rowTitle, styles.titleText, row.selected && styles.rowTitleSelected]}
              >
                {row.entry.displayName}
              </Text>
              <MobileAgentMark
                agentKind={row.config.agent}
                color={colors.textTertiary}
              />
              {row.costMarks ? (
                <Text style={styles.costMarks}>{row.costMarks}</Text>
              ) : null}
            </View>
            {origin ? (
              <Text numberOfLines={1} style={styles.rowSubtitle}>
                {origin}
              </Text>
            ) : null}
            {notice ? (
              <Text numberOfLines={row.windowNotice ? undefined : 2} style={styles.rowNotice}>{notice}</Text>
            ) : null}
            {quota ? (
              <Text numberOfLines={1} style={styles.quotaText}>
                {quota}
              </Text>
            ) : null}
          </View>
          {selecting ? (
            <ActivityIndicator testID={`${testID}.selecting`} color={colors.textSecondary} />
          ) : row.selected ? (
            <Check color={colors.textPrimary} size={iconSize.md} strokeWidth={iconStroke.medium} />
          ) : null}
        </Pressable>
        {quick && quickActions ? (
          <NativePullDownMenu
            accessibilityLabel={quickLabel}
            actions={quickActions}
            disabled={disabled}
            keepMountedWhenDisabled
            onAction={applyQuick}
            testID={`${testID}.quickMenu`}
          >
            <Pressable
              accessibilityLabel={quickLabel}
              accessibilityRole="button"
              accessibilityState={{ disabled }}
              disabled={disabled}
              onPress={() => {
                if (!usesNativePullDownMenu()) onOptions(row);
              }}
              style={({ pressed }) => [styles.rowEnd, pressed && styles.pressed]}
              testID={`${testID}.quick`}
            >
              <View style={styles.quickChip}>
                {parts.text ? (
                  <Text numberOfLines={1} style={styles.quickChipLabel}>
                    {parts.text}
                  </Text>
                ) : null}
                {parts.fast ? <ModelSpeedIcon mode={parts.fast} color={colors.textPrimary} size={iconSize.xs} /> : null}
                <ChevronDown color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
              </View>
            </Pressable>
          </NativePullDownMenu>
        ) : (
          <Pressable
            accessibilityLabel={t("models.picker.configureAccessibility", { model: row.entry.displayName })}
            accessibilityRole="button"
            accessibilityState={{ disabled }}
            disabled={disabled}
            onPress={() => onOptions(row)}
            style={({ pressed }) => [styles.rowEnd, pressed && styles.pressed]}
            testID={`${testID}.optionsButton`}
          >
            {parts.text ? (
              <Text numberOfLines={1} style={styles.meta}>
                {parts.text}
              </Text>
            ) : null}
            {parts.fast ? <ModelSpeedIcon mode={parts.fast} color={colors.textSecondary} size={iconSize.xs} /> : null}
            <View style={styles.optionsChip}>
              <SlidersHorizontal color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
            </View>
          </Pressable>
        )}
      </View>
    </View>
  );
});

function modelGroupItems(group: MobileGroup, filters: UnifiedMobilePickerViewProps["filters"]) {
  const layout = modelPickerGroupLayout(group, filters);
  return [
    { kind: "header" as const, key: `header:${group.key}`, group, layout },
    ...group.rows.map((row, index) => ({
      kind: "model" as const, key: `${group.key}:${row.key}`, row, separator: index > 0, layout,
    })),
  ];
}

type Page = "harness" | null;

const ROW_END_CHIP = 30;
const SOURCE_TILE = 44;
const SOURCE_FILL = 40;

function Group({
  title,
  heading,
  children,
  testID,
}: {
  title?: string;
  heading?: ReactNode;
  children: ReactNode;
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const rows = flatten(children);
  return (
    <View style={styles.group} testID={testID}>
      {heading ?? (title ? <Text style={styles.groupLabel}>{title}</Text> : null)}
      {rows.map((row, index) => (
        <View key={index}>
          {index > 0 ? <View style={styles.separator} /> : null}
          {row}
        </View>
      ))}
    </View>
  );
}

function flatten(children: ReactNode): ReactNode[] {
  if (
    children === null ||
    children === undefined ||
    typeof children === "boolean"
  )
    return [];
  if (Array.isArray(children)) return children.flatMap(flatten);
  return [children];
}

function Row({
  title,
  subtitle,
  subtitleLines = 1,
  notice,
  value,
  leading,
  trailing,
  selected,
  disabled,
  onPress,
  accessibilityLabel,
  testID,
}: {
  title: string;
  subtitle?: string | null;
  subtitleLines?: number;
  notice?: string;
  value?: string | null;
  leading?: ReactNode;
  trailing?: ReactNode;
  selected?: boolean;
  disabled?: boolean;
  onPress(): void;
  accessibilityLabel?: string;
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  return (
    <Pressable
      accessibilityLabel={
        accessibilityLabel ??
        [title, subtitle, notice, value].filter(Boolean).join(", ")
      }
      accessibilityRole="button"
      accessibilityState={{ selected: !!selected, disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        disabled && styles.rowDisabled,
        pressed && styles.pressed,
      ]}
      testID={testID}
    >
      {leading ? <View style={styles.leading}>{leading}</View> : null}
      <View style={styles.rowMain}>
        <Text numberOfLines={1} style={styles.rowTitle}>
          {title}
        </Text>
        {subtitle ? (
          <Text numberOfLines={subtitleLines} style={styles.rowSubtitle}>
            {subtitle}
          </Text>
        ) : null}
        {notice ? <Text style={styles.rowNotice}>{notice}</Text> : null}
      </View>
      {value ? (
        <Text numberOfLines={1} style={styles.rowValue}>
          {value}
        </Text>
      ) : null}
      {trailing}
      {selected ? (
        <Check
          color={colors.textPrimary}
          size={iconSize.lg}
          strokeWidth={iconStroke.medium}
        />
      ) : null}
    </Pressable>
  );
}

function SecondarySheetLayer({ children }: { children: ReactNode }) {
  const styles = useThemedStyles(makeStyles);
  const floating = useContext(FloatingSheetContext);
  return (
    <View
      pointerEvents={floating ? "box-none" : "auto"}
      style={floating ? styles.secondaryLayerFloating : styles.secondaryLayer}
    >
      {children}
    </View>
  );
}

export const UnifiedModelPickerView = memo(function UnifiedModelPickerView(p: UnifiedMobilePickerViewProps) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const heights = useMemo(
    () =>
      computeContextSheetSnapHeights({
        screenHeight: height,
        safeAreaTopInset: insets.top,
      }),
    [height, insets.top],
  );
  const [snap, setSnap] = useState<ContextSheetSnap>("half");
  const [page, setPage] = useState<Page>(null);
  const [effortExpanded, setEffortExpanded] = useState(false);
  const [pendingFast, setPendingFast] = useState<boolean | "ultrafast" | null>(null);
  const [pendingAgent, setPendingAgent] = useState<UnifiedMobilePickerViewProps["options"] extends { agents: readonly (infer A)[] } | undefined ? A | null : null>(null);
  const [quotaOpen, setQuotaOpen] = useState<string | null>(null);
  useEffect(() => {
    setQuotaOpen(null);
  }, [p.visible, p.filter, p.query]);
  const searchRef = useRef<TextInputInstance>(null);
  const modelListRef = useRef<FlatList>(null);
  const pluginEngineGroupList = p.pluginEngines?.groups;
  const modelGroupList = p.modelGroups;
  const favoritesGroup = useMemo(
    () => p.groups.find((group) => group.key === "favorites"),
    [p.groups],
  );
  const otherGroups = useMemo(
    () => p.groups.filter((group) => group.key !== "favorites"),
    [p.groups],
  );
  const otherModels = p.otherModels;
  const fallbackOption = p.fallbackOption;
  const filters = p.filters;
  const favoritesLayout = useMemo(
    () => (favoritesGroup ? modelPickerGroupLayout(favoritesGroup, filters) : null),
    [favoritesGroup, filters],
  );
  const isAndroid = Platform.OS === "android";
  const modelItems = useMemo(
    () => (isAndroid ? [
      ...(fallbackOption ? [{ kind: "fallbackOption" as const, key: "fallback-option", option: fallbackOption }] : []),
      ...(favoritesGroup
        ? [
            { kind: "header" as const, key: `header:${favoritesGroup.key}`, group: favoritesGroup, layout: favoritesLayout! },
            ...(favoritesGroup.items ?? favoritesGroup.rows.map((row) => ({ kind: "model" as const, row }))).map(
              (item, index) =>
                item.kind === "pluginEngine"
                  ? {
                      kind: "pluginModel" as const,
                      key: `${favoritesGroup.key}:${item.row.key}`,
                      row: item.row,
                      separator: index > 0,
                      mixed: true,
                    }
                  : item.kind === "modelGroup"
                    ? {
                        kind: "favoriteModelGroup" as const,
                        key: `${favoritesGroup.key}:model-group:${item.row.id}`,
                        row: item.row,
                        separator: index > 0,
                      }
                    : {
                        kind: "model" as const,
                        key: `${favoritesGroup.key}:${item.row.key}`,
                        row: item.row,
                        separator: index > 0,
                        layout: favoritesLayout!,
                      },
            ),
          ]
        : []),
      ...(modelGroupList?.managedMeta
        ? [{ kind: "modelGroupManaged" as const, key: "model-group:managed", managedMeta: modelGroupList.managedMeta }]
        : []),
      ...(modelGroupList && (modelGroupList.rows.length || modelGroupList.unsupportedNotice)
        ? [
            ...(modelGroupList.title
              ? [{ kind: "modelGroupHeader" as const, key: "header:model-groups", title: modelGroupList.title }]
              : []),
            ...(modelGroupList.unsupportedNotice ? [{
              kind: "modelGroupNotice" as const, key: "model-group:unsupported", text: modelGroupList.unsupportedNotice,
            }] : []),
            ...modelGroupList.rows.map((row, index) => ({
              kind: "modelGroup" as const,
              key: `model-group:${row.id}`,
              row,
              separator: index > 0,
            })),
          ]
        : []),
      ...(pluginEngineGroupList ?? []).flatMap((group) => [
        { kind: "pluginHeader" as const, key: `header:${group.key}`, group },
        ...group.rows.map((row, index) => ({
          kind: "pluginModel" as const,
          key: `${group.key}:${row.key}`,
          row,
          separator: index > 0,
          mixed: false,
        })),
      ]),
      ...otherGroups.flatMap((group) => modelGroupItems(group, filters)),
      ...(otherModels
        ? [{ kind: "otherModels" as const, key: "otherModels" }, ...otherModels.groups.flatMap((group) => modelGroupItems(group, filters))]
        : []),
    ] : EMPTY_MODEL_ITEMS),
    [isAndroid, fallbackOption, favoritesGroup, favoritesLayout, filters, otherGroups, otherModels, pluginEngineGroupList, modelGroupList],
  );
  const activeSubTab = p.subTabs?.active;
  const initialScrollPending = useRef(true);
  const initialScrollCancelled = useRef(false);
  const initialScrollAttempts = useRef(0);
  const initialScrollTargetOffset = useRef(0);
  const initialScrollFrame = useRef<number | null>(null);
  const initialScrollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectedIndex = modelItems.findIndex(item =>
    (item.kind === "model" || item.kind === "pluginModel" || item.kind === "modelGroup" || item.kind === "favoriteModelGroup") && item.row.selected);
  const modelItemsLengthRef = useRef(modelItems.length);
  const selectedIndexRef = useRef(selectedIndex);
  const visibleRef = useRef(p.visible);
  modelItemsLengthRef.current = modelItems.length;
  selectedIndexRef.current = selectedIndex;
  visibleRef.current = p.visible;
  const cancelInitialScroll = () => {
    initialScrollCancelled.current = true;
    initialScrollPending.current = false;
    initialScrollTargetOffset.current = 0;
    if (initialScrollFrame.current !== null) cancelAnimationFrame(initialScrollFrame.current);
    initialScrollFrame.current = null;
    if (initialScrollTimer.current !== null) clearTimeout(initialScrollTimer.current);
    initialScrollTimer.current = null;
  };
  useEffect(() => {
    if (p.query.length > 0) cancelInitialScroll();
    modelListRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [p.query, p.filter, activeSubTab]);
  useEffect(() => {
    if (!p.error || p.errorDisclosure?.expanded) return;
    cancelInitialScroll();
    modelListRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [p.error, p.errorDisclosure?.expanded]);
  const scrollToSelected = () => {
    const targetIndex = selectedIndexRef.current;
    const itemCount = modelItemsLengthRef.current;
    if (!visibleRef.current || !initialScrollPending.current || targetIndex < 0 || targetIndex >= itemCount || !modelListRef.current) {
      return;
    }
    initialScrollPending.current = false;
    if (initialScrollTimer.current !== null) {
      clearTimeout(initialScrollTimer.current);
      initialScrollTimer.current = null;
    }
    try {
      modelListRef.current.scrollToIndex({ index: targetIndex, viewPosition: 0.5, animated: false });
    } catch {
      initialScrollPending.current = false;
    }
  };
  const scrollToSelectedRef = useRef(scrollToSelected);
  scrollToSelectedRef.current = scrollToSelected;
  const handleContentSizeChange = (_width: number, height: number) => {
    if (!initialScrollPending.current) return;
    if (initialScrollFrame.current !== null) return;
    if (initialScrollTargetOffset.current > 0 && height < initialScrollTargetOffset.current) return;
    scrollToSelectedRef.current();
  };
  useEffect(() => {
    initialScrollCancelled.current = false;
    initialScrollPending.current = true;
    initialScrollAttempts.current = 0;
    initialScrollTargetOffset.current = 0;
    return cancelInitialScroll;
  }, [p.visible]);
  useEffect(() => {
    if (!p.visible || initialScrollCancelled.current || p.query.length > 0) return;
    initialScrollPending.current = true;
    initialScrollAttempts.current = 0;
    initialScrollTargetOffset.current = 0;
    const frame = requestAnimationFrame(() => {
      initialScrollFrame.current = null;
      scrollToSelectedRef.current();
    });
    initialScrollFrame.current = frame;
    return () => {
      cancelAnimationFrame(frame);
      if (initialScrollFrame.current === frame) initialScrollFrame.current = null;
      if (initialScrollTimer.current !== null) clearTimeout(initialScrollTimer.current);
      initialScrollTimer.current = null;
    };
  }, [p.visible, selectedIndex, p.query, p.filter, activeSubTab]);
  useEffect(() => {
    setPage(null);
    setEffortExpanded(false);
    setPendingFast(null);
    setPendingAgent(null);
  }, [p.visible, p.options?.row.key, p.pluginEngineOptions?.row.key]);
  useEffect(() => {
    if (!p.busy && (pendingFast !== null || pendingAgent !== null)) {
      setPendingFast(null);
      setPendingAgent(null);
    }
  }, [p.busy, pendingFast, pendingAgent]);
  useEffect(() => {
    if (p.visible) setSnap("half");
  }, [p.visible]);

  const icon = (Icon: typeof Star, filled = false) => (
    <Icon
      color={colors.textSecondary}
      fill={filled ? colors.textSecondary : "none"}
      size={iconSize.action}
      strokeWidth={iconStroke.regular}
    />
  );
  const level = (id: string) =>
    t(`models.options.effortLevels.${id}`, { defaultValue: id });
  const options = p.options;
  const pluginOptions = p.pluginEngineOptions;
  const showSecondary = !!options || !!pluginOptions || !!page;
  useEffect(() => {
    if (showSecondary) searchRef.current?.blur();
  }, [showSecondary]);
  const isFavorite = options?.isFavorite ?? !!options?.row.favorite;
  const config = options?.row.config;
  const displayedAgent = config ? (pendingAgent ?? config.agent) : undefined;
  const displayedFast = config ? (pendingFast ?? config.fast) : false;
  const back = page ? () => setPage(null) : p.onBack;
  const title = page === "harness" ? t("models.unified.harness") : p.title;

  const searching = !!p.query.trim();
  const activeFilter = searching ? "all" : p.filter;
  const sources = groupSourceFilters(p.filters);
  const sourceMark = (item: SourceFilter, ink: string) =>
    item.id === MODEL_GROUPS_FILTER_ID ? (
      <Sparkles color={ink} size={iconSize.lg} strokeWidth={iconStroke.regular} />
    ) : item.pluginEngineMark ? (
      <PluginEngineMark
        glyphColor={ink}
        iconDataUrl={item.pluginEngineMark.iconDataUrl}
        remote={item.remote != null}
        routed={item.pluginEngineMark.routed}
        size={iconSize.action}
      />
    ) : item.providerMark ? (
      <MobileProviderMark {...item.providerMark} color={ink} remote={item.remote != null} />
    ) : (
      <LayoutGrid color={ink} size={iconSize.lg} strokeWidth={iconStroke.regular} />
    );
  const railRef = useRef<ScrollViewInstance>(null);
  const railViewport = useRef({ offset: 0, width: 0 });
  const tileFrames = useRef(new Map<string, LayoutRectangle>());
  const revealActiveSource = () => {
    const frame = tileFrames.current.get(activeFilter);
    const { offset, width } = railViewport.current;
    if (!frame || !width) return;
    const left = frame.x - SOURCE_TILE;
    const right = frame.x + frame.width + SOURCE_TILE;
    if (left < offset) railRef.current?.scrollTo({ x: Math.max(0, left), animated: true });
    else if (right > offset + width) railRef.current?.scrollTo({ x: right - width, animated: true });
  };
  useEffect(() => {
    revealActiveSource();
  }, [activeFilter]);
  const sourceTile = (item: SourceFilter, sourceLabel?: string) => {
    const selected = activeFilter === item.id;
    const remaining = item.quota?.remaining;
    return (
      <Pressable
        key={item.id}
        accessibilityLabel={[
          item.label,
          item.quota?.summary ?? item.quota?.label.split("\n")[0],
          item.sourceUnavailableReason,
        ].filter(Boolean).join(", ")}
        accessibilityRole="button"
        accessibilityState={{ selected }}
        onLayout={(event) => {
          tileFrames.current.set(item.id, event.nativeEvent.layout);
          if (selected) revealActiveSource();
        }}
        onPress={() => {
          cancelInitialScroll();
          if (searching) p.onQuery("");
          p.onFilter(item.id);
        }}
        style={({ pressed }) => [styles.sourceTile, sourceLabel && styles.sourceTileWithLabel, pressed && styles.pressed]}
        testID={`${p.testID}.source.${item.id}`}
      >
        {sourceLabel ? (
          <Text
            numberOfLines={1}
            style={styles.railDeviceName}
            testID={`${p.testID}.sources.device.${item.remote?.deviceId}`}
          >
            {sourceLabel}
          </Text>
        ) : null}
        <View style={[styles.sourceTileBody, selected && styles.sourceTileSelected]}>
          {sourceMark(item, selected ? colors.ctaText : colors.textPrimary)}
          {typeof remaining === "number" ? (
            <ModelQuotaBar
              cycleRemaining={item.quota?.cycleRemaining ?? item.quota?.mixed?.cycleRemaining}
              inverted={selected}
              label={item.quota?.label ?? ""}
              remaining={remaining}
              style={styles.sourceTileQuota}
              testID={`${p.testID}.source.${item.id}.quota`}
            />
          ) : null}
        </View>
      </Pressable>
    );
  };
  const sourceRail = (
    <ScrollView
      accessibilityLabel={t("models.unified.source")}
      contentContainerStyle={styles.railContent}
      horizontal
      keyboardShouldPersistTaps="handled"
      onLayout={(event) => {
        railViewport.current.width = event.nativeEvent.layout.width;
        revealActiveSource();
      }}
      onScroll={(event) => {
        railViewport.current.offset = event.nativeEvent.contentOffset.x;
      }}
      ref={railRef}
      scrollEventThrottle={32}
      showsHorizontalScrollIndicator={false}
      style={styles.rail}
      testID={`${p.testID}.sources`}
    >
      {[...sources.pinned, ...sources.routes, ...sources.local].map((item) => sourceTile(item))}
      {sources.devices.map((device) => (
        <Fragment key={device.deviceId}>
          <View style={styles.railDivider} />
          {device.filters.map((item, index) => sourceTile(item, index === 0 ? device.name : undefined))}
        </Fragment>
      ))}
    </ScrollView>
  );

  const subTabIcon = (tab: UnifiedMobileSubTab, ink: string, selected: boolean) =>
    tab.symbol === "all" ? (
      <LayoutGrid color={ink} size={iconSize.sm} strokeWidth={iconStroke.regular} />
    ) : tab.symbol === "favorites" ? (
      <Star color={ink} fill={selected ? ink : "none"} size={iconSize.sm} strokeWidth={iconStroke.regular} />
    ) : tab.symbol === "routes" ? (
      <Sparkles color={ink} size={iconSize.sm} strokeWidth={iconStroke.regular} />
    ) : tab.pluginEngineMark ? (
      <PluginEngineMark
        glyphColor={ink}
        iconDataUrl={tab.pluginEngineMark.iconDataUrl}
        routed={tab.pluginEngineMark.routed}
        size={iconSize.sm}
      />
    ) : tab.providerMark ? (
      <MobileProviderMark {...tab.providerMark} color={ink} />
    ) : null;
  const subTabRail = useRef<ScrollViewInstance>(null);
  const subTabViewport = useRef({ width: 0, offset: 0, contentWidth: 0 });
  const subTabFrames = useRef(new Map<string, LayoutRectangle>());
  const attachSubTabRail = useCallback((rail: ScrollViewInstance | null) => {
    subTabRail.current = rail;
    if (!rail) {
      subTabViewport.current = { width: 0, offset: 0, contentWidth: 0 };
      subTabFrames.current.clear();
    }
  }, []);
  const revealActiveSubTab = useCallback(() => {
    const frame = activeSubTab && subTabFrames.current.get(activeSubTab);
    const { width, offset, contentWidth } = subTabViewport.current;
    if (!isAndroid || !frame || !frame.width || !width) return;
    const start = Math.max(0, Math.min(offset, contentWidth - width));
    const x = Math.min(frame.x, Math.max(start, frame.x + frame.width - width));
    if (x !== start) subTabRail.current?.scrollTo({ x, animated: false });
  }, [activeSubTab, isAndroid]);
  useEffect(revealActiveSubTab, [activeFilter, revealActiveSubTab]);
  const subTabs = p.subTabs && !searching ? (
    <ScrollView
      ref={attachSubTabRail}
      onLayout={({ nativeEvent: { layout } }) => {
        if (subTabViewport.current.width === layout.width) return;
        subTabViewport.current.width = layout.width;
        revealActiveSubTab();
      }}
      onScroll={({ nativeEvent }) => {
        subTabViewport.current.offset = nativeEvent.contentOffset.x;
        subTabViewport.current.contentWidth = nativeEvent.contentSize.width;
      }}
      scrollEventThrottle={32}
      accessibilityLabel={p.subTabs.label}
      contentContainerStyle={styles.subTabs}
      horizontal
      keyboardShouldPersistTaps="handled"
      showsHorizontalScrollIndicator={false}
      style={styles.rail}
      testID={`${p.testID}.subTabs`}
    >
      {p.subTabs.tabs.map((tab) => {
        const selected = tab.key === p.subTabs!.active;
        const icon = subTabIcon(tab, selected ? colors.textPrimary : colors.textSecondary, selected);
        return (
          <Pressable
            key={tab.key}
            onLayout={({ nativeEvent: { layout } }) => {
              const previous = subTabFrames.current.get(tab.key);
              if (previous?.x === layout.x && previous.width === layout.width) return;
              subTabFrames.current.set(tab.key, layout);
              if (selected) revealActiveSubTab();
            }}
            accessibilityLabel={tab.label}
            accessibilityRole="button"
            accessibilityState={{ selected, disabled: p.busy }}
            disabled={p.busy}
            hitSlop={{ top: 7, bottom: 7 }}
            onPress={() => { cancelInitialScroll(); p.subTabs!.onSelect(tab.key); }}
            style={({ pressed }) => [
              styles.subTab,
              icon ? styles.subTabWithIcon : null,
              selected && styles.subTabSelected,
              pressed && styles.pressed,
            ]}
            testID={`${p.testID}.subTabs.${tab.key}`}
          >
            {icon}
            <Text numberOfLines={1} style={[styles.subTabLabel, selected && styles.subTabLabelSelected]}>{tab.label}</Text>
          </Pressable>
        );
      })}
    </ScrollView>
  ) : null;

  const listHeader = (
    <View style={styles.listHeader}>
      <View style={styles.searchField}>
        <Search
          color={colors.textSecondary}
          size={iconSize.md}
          strokeWidth={iconStroke.regular}
        />
        <TextInput
          accessibilityLabel={t("models.picker.searchAccessibility")}
          autoCapitalize="none"
          autoCorrect={false}
          onChangeText={(value) => { cancelInitialScroll(); p.onQuery(value); }}
          onFocus={() => setSnap("full")}
          placeholder={t("models.picker.searchPlaceholder")}
          placeholderTextColor={colors.textPlaceholder}
          ref={searchRef}
          returnKeyType="search"
          style={styles.searchInput}
          testID={`${p.testID}.search`}
          value={p.query}
        />
        {p.query ? (
          <Pressable
            accessibilityLabel={t("devices.detail.search.clearA11y")}
            accessibilityRole="button"
            hitSlop={4}
            onPress={() => p.onQuery("")}
            style={({ pressed }) => [
              styles.iconButton,
              pressed && styles.pressed,
            ]}
            testID={`${p.testID}.search.clear`}
          >
            <X
              color={colors.textTertiary}
              size={iconSize.md}
              strokeWidth={iconStroke.regular}
            />
          </Pressable>
        ) : null}
      </View>
      {sourceRail}
      {subTabs}
    </View>
  );

  const harnessPage =
    options && config ? (
      <>
        <Group testID={`${p.testID}.harnessPage`}>
          {options.agents.map((agent) => (
            <Row
              disabled={p.busy}
              key={agent}
              leading={
                <MobileAgentMark
                  agentKind={agent}
                  color={colors.textSecondary}
                  size={iconSize.action}
                />
              }
              onPress={() => {
                const cap = options.row.entry.capabilities[agent];
                if (!cap) return;
                setPendingAgent(agent);
                setPendingFast(false);
                options.onChange({
                  ...config,
                  agent,
                  modelId: cap.wireModelId,
                  effort: cap.defaultEffort ?? cap.efforts[0] ?? "",
                  fast: false,
                });
                setPage(null);
              }}
              selected={displayedAgent === agent && !(options.hostRoutedHarnesses?.some((h) => h.selected))}
              testID={`${p.testID}.harness.${agent}`}
              title={mobileAgentLabel(agent)}
            />
          ))}
        </Group>
        {options.hostRoutedHarnesses?.length ? (
          <Group
            testID={`${p.testID}.harnessPage.hostRouted`}
            title={t("models.unified.hostRoutedHarness")}
          >
            {options.hostRoutedHarnesses.map((harness) => (
              <Row
                disabled={p.busy}
                key={harness.key}
                leading={
                  <PluginEngineMark
                    iconDataUrl={harness.iconDataUrl}
                    size={iconSize.action}
                  />
                }
                onPress={() => {
                  harness.onSelect();
                  setPage(null);
                }}
                selected={harness.selected}
                testID={`${p.testID}.harness.plugin.${harness.key}`}
                title={harness.name}
              />
            ))}
          </Group>
        ) : null}
      </>
    ) : null;

  const efforts =
    options && config
      ? (options.row.entry.capabilities[config.agent]?.efforts ?? [])
      : [];
  const nativeMenu = usesNativePullDownMenu();
  const effortRow =
    options && config && efforts.length ? (
      <View>
        <NativePullDownMenu
          disabled={p.busy}
          actions={efforts.map((effort) => {
            const subtitle = codexEffortDescription(t, config.agent, efforts, effort, { topTiersOnly: true }) ?? undefined;
            return {
              id: effort,
              title: level(effort),
              ...(subtitle ? { subtitle } : {}),
              state: effort === config.effort ? "on" : "off",
              disabled: p.busy,
            };
          })}
          onAction={(id) => {
            const effort = efforts.find((item) => item === id);
            if (p.busy || !effort) return;
            options.onChange({ ...config, effort });
          }}
          testID={`${p.testID}.effortMenu`}
        >
          <Row
            accessibilityLabel={`${t("models.options.reasoningEffort")}, ${level(config.effort)}`}
            disabled={p.busy}
            onPress={() => {
              if (!nativeMenu) setEffortExpanded((open) => !open);
            }}
            leading={icon(Brain)}
            testID={`${p.testID}.effort`}
            title={t("models.options.reasoningEffort")}
            trailing={
              <ChevronsUpDown
                color={colors.textTertiary}
                size={iconSize.sm}
                strokeWidth={iconStroke.regular}
              />
            }
            value={config.effort ? level(config.effort) : null}
          />
        </NativePullDownMenu>
        {!nativeMenu && effortExpanded
          ? efforts.map((effort) => (
              <Row
                disabled={p.busy}
                key={effort}
                onPress={() => {
                  options.onChange({ ...config, effort });
                  setEffortExpanded(false);
                }}
                selected={effort === config.effort}
                subtitle={codexEffortDescription(t, config.agent, efforts, effort, { topTiersOnly: true })}
                subtitleLines={2}
                testID={`${p.testID}.effort.${effort}`}
                title={level(effort)}
              />
            ))
          : null}
      </View>
    ) : null;

  const settingsPage =
    options && config ? (
      <>
        {options.context ? (
          <Text style={styles.footnote} testID={`${p.testID}.context`}>
            {options.context}
          </Text>
        ) : null}
        {options.onEditFavorite ? (
          <Group>
            <Row
              title={t("models.unified.editFavorite")}
              onPress={options.onEditFavorite}
              disabled={p.busy || options.favoritesDisabled}
              testID={`${p.testID}.editFavorite`}
            />
          </Group>
        ) : null}
        {options.editingFavorite ? (
          <Text style={styles.footnote}>
            {t("models.unified.editFavoriteHint")}
          </Text>
        ) : null}
        <Group>
          <Row
            disabled={p.busy}
            leading={
              <MobileAgentMark
                agentKind={displayedAgent ?? config.agent}
                color={colors.textSecondary}
                size={iconSize.action}
              />
            }
            onPress={() => setPage("harness")}
            testID={`${p.testID}.harness`}
            title={t("models.unified.harness")}
            trailing={
              <ChevronRight
                color={colors.textTertiary}
                size={iconSize.md}
                strokeWidth={iconStroke.regular}
              />
            }
            value={mobileAgentLabel(displayedAgent ?? config.agent)}
          />
          {effortRow}
          {options.fastCapable &&
          !options.row.entry.capabilities[config.agent]
            ?.supportsUltrafastMode ? (
            <View style={styles.row}>
              <View style={styles.leading}>{icon(Zap, true)}</View>
              <Text numberOfLines={1} style={[styles.rowTitle, styles.rowMain]}>
                {t("models.options.fastMode")}
              </Text>
              <NativeSwitch
                accessibilityLabel={t("models.options.fastMode")}
                disabled={p.busy}
                onValueChange={(fast) => {
                  setPendingFast(fast);
                  options.onChange({ ...config, fast });
                }}
                seedColor={colors.inputCaret}
                testID={`${p.testID}.fast`}
                value={!!displayedFast}
              />
            </View>
          ) : null}
        </Group>
        {options.fastCapable &&
        options.row.entry.capabilities[config.agent]?.supportsUltrafastMode ? (
          <Group title={t("models.options.speed.label")}>
            {(["standard", "fast", "ultrafast"] as const).map((speed) => {
              const value =
                speed === "ultrafast" ? "ultrafast" : speed === "fast";
              return (
                <Row
                  key={speed}
                  disabled={p.busy}
                  selected={displayedFast === value}
                  testID={`${p.testID}.speed.${speed}`}
                  title={t(`models.options.speed.${speed}`)}
                  onPress={() => {
                    setPendingFast(value);
                    options.onChange({ ...config, fast: value });
                  }}
                />
              );
            })}
          </Group>
        ) : null}
        {!options.editingFavorite ? (
          <>
            <Text style={styles.footnote} testID={`${p.testID}.configState`}>
              {t(
                options.canReset
                  ? "models.unified.customized"
                  : "models.unified.usingRecommended",
              )}
            </Text>
            {options.canReset ? (
              <>
                <Group>
                  <Row
                    title={t("models.unified.restoreRecommended")}
                    onPress={options.onReset}
                    disabled={p.busy}
                    testID={`${p.testID}.reset`}
                  />
                </Group>
                <Text style={styles.footnote}>
                  {t("models.unified.resetScopeHint")}
                </Text>
              </>
            ) : null}
          </>
        ) : null}
        {options.price ? (
          <Text
            style={[styles.footnote, styles.price]}
            testID={`${p.testID}.price`}
          >
            {options.price}
          </Text>
        ) : null}
        {options.editingFavorite ? (
          <Group>
            <Row
              title={t("models.unified.saveFavorite")}
              onPress={() => options.onSaveEdit?.()}
              disabled={p.busy || options.favoritesDisabled}
              testID={`${p.testID}.saveFavorite`}
            />
            <Row
              title={t("models.unified.cancelEdit")}
              onPress={() => options.onCancelEdit?.()}
              disabled={p.busy}
              testID={`${p.testID}.cancelEdit`}
            />
          </Group>
        ) : (
          <>
            <Group title={t("models.unified.currentConfiguration")}>
              <Row
                disabled={p.busy || options.favoritesDisabled}
                leading={icon(Star, isFavorite)}
                onPress={options.onFavorite}
                testID={`${p.testID}.favorite`}
                title={t(
                  isFavorite
                    ? "models.unified.savedConfiguration"
                    : "models.unified.favoriteConfiguration",
                )}
                subtitle={options.configurationSummary}
              />
            </Group>
            <Text style={styles.footnote}>
              {t(
                isFavorite
                  ? "models.unified.removeFavoriteHint"
                  : "models.unified.saveFavoriteHint",
              )}
            </Text>
          </>
        )}
        {options.notice ? (
          <Text
            style={styles.footnote}
            accessibilityLiveRegion="polite"
            testID={`${p.testID}.notice`}
          >
            {options.notice}
          </Text>
        ) : null}
      </>
    ) : null;

  const pluginEngineSettingsPage = pluginOptions ? (
    <>
      {pluginOptions.context ? (
        <Text style={styles.footnote} testID={`${p.testID}.context`}>
          {pluginOptions.context}
        </Text>
      ) : null}
      {pluginOptions.onEditFavorite ? (
        <Group>
          <Row
            title={t("models.unified.editFavorite")}
            onPress={pluginOptions.onEditFavorite}
            disabled={p.busy || pluginOptions.favoritesDisabled}
            testID={`${p.testID}.editFavorite`}
          />
        </Group>
      ) : null}
      {pluginOptions.editingFavorite ? (
        <Text style={styles.footnote}>
          {t("models.unified.editFavoriteHint")}
        </Text>
      ) : null}
      {pluginOptions.efforts.length > 1 ? (
        <Group>
          <View>
            <NativePullDownMenu
              disabled={p.busy}
              actions={pluginOptions.efforts.map((effort) => ({
                id: effort,
                title: level(effort),
                state: effort === pluginOptions.effort ? "on" : "off",
                disabled: p.busy,
              }))}
              onAction={(id) => {
                const next = pluginOptions.efforts.find((item) => item === id);
                if (!p.busy && next) pluginOptions.onChangeEffort(next);
              }}
              testID={`${p.testID}.effortMenu`}
            >
              <Row
                accessibilityLabel={`${t("models.options.reasoningEffort")}, ${pluginOptions.effort ? level(pluginOptions.effort) : ""}`}
                disabled={p.busy}
                onPress={() => {
                  if (!nativeMenu) setEffortExpanded((open) => !open);
                }}
                leading={icon(Brain)}
                testID={`${p.testID}.effort`}
                title={t("models.options.reasoningEffort")}
                trailing={
                  <ChevronsUpDown
                    color={colors.textTertiary}
                    size={iconSize.sm}
                    strokeWidth={iconStroke.regular}
                  />
                }
                value={pluginOptions.effort ? level(pluginOptions.effort) : null}
              />
            </NativePullDownMenu>
            {!nativeMenu && effortExpanded
              ? pluginOptions.efforts.map((effort) => (
                  <Row
                    disabled={p.busy}
                    key={effort}
                    onPress={() => {
                      pluginOptions.onChangeEffort(effort);
                      setEffortExpanded(false);
                    }}
                    selected={effort === pluginOptions.effort}
                    testID={`${p.testID}.effort.${effort}`}
                    title={level(effort)}
                  />
                ))
              : null}
          </View>
        </Group>
      ) : null}
      {pluginOptions.editingFavorite ? (
        <Group>
          <Row
            title={t("models.unified.saveFavorite")}
            onPress={() => pluginOptions.onSaveEdit?.()}
            disabled={p.busy || pluginOptions.favoritesDisabled}
            testID={`${p.testID}.saveFavorite`}
          />
          <Row
            title={t("models.unified.cancelEdit")}
            onPress={() => pluginOptions.onCancelEdit?.()}
            disabled={p.busy}
            testID={`${p.testID}.cancelEdit`}
          />
        </Group>
      ) : (
        <>
          <Group title={t("models.unified.currentConfiguration")}>
            <Row
              disabled={p.busy || pluginOptions.favoritesDisabled}
              leading={icon(Star, pluginOptions.isFavorite)}
              onPress={pluginOptions.onFavorite}
              testID={`${p.testID}.favorite`}
              title={t(
                pluginOptions.isFavorite
                  ? "models.unified.savedConfiguration"
                  : "models.unified.favoriteConfiguration",
              )}
              subtitle={pluginOptions.configurationSummary}
            />
          </Group>
          <Text style={styles.footnote}>
            {t(
              pluginOptions.isFavorite
                ? "models.unified.removeFavoriteHint"
                : "models.unified.saveFavoriteHint",
            )}
          </Text>
        </>
      )}
      {pluginOptions.notice ? (
        <Text
          style={styles.footnote}
          accessibilityLiveRegion="polite"
          testID={`${p.testID}.notice`}
        >
          {pluginOptions.notice}
        </Text>
      ) : null}
    </>
  ) : null;

  const modelGroupManagedRow = p.modelGroups?.managedMeta ? (
    <View style={styles.managedBanner} testID={`${p.testID}.modelGroupManaged`}>
      <View style={styles.leading}>
        <Sparkles color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.regular} />
      </View>
      <Text numberOfLines={2} style={[styles.rowSubtitle, styles.rowMain]}>
        {t("models.modelGroups.picker.managedBy", { name: p.modelGroups.managedMeta.routeName })}
      </Text>
      {p.modelGroups.onDetach ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: p.busy }}
          disabled={p.busy}
          onPress={p.modelGroups.onDetach}
          style={({ pressed }) => [styles.detachButton, p.busy && styles.rowDisabled, pressed && styles.pressed]}
          testID={`${p.testID}.modelGroupDetach`}
        >
          <Text style={styles.detachButtonText}>{t("models.modelGroups.picker.detach")}</Text>
        </Pressable>
      ) : null}
    </View>
  ) : null;

  const trailingChip = (parts: { text?: string; fast?: boolean | "ultrafast" }, kind: "menu" | "detail") =>
    kind === "menu" ? (
      <View style={styles.quickChip}>
        {parts.text ? (
          <Text numberOfLines={1} style={styles.quickChipLabel}>
            {parts.text}
          </Text>
        ) : null}
        {parts.fast ? <ModelSpeedIcon mode={parts.fast} color={colors.textPrimary} size={iconSize.xs} /> : null}
        <ChevronDown color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
      </View>
    ) : (
      <>
        {parts.text ? (
          <Text numberOfLines={1} style={styles.meta}>
            {parts.text}
          </Text>
        ) : null}
        {parts.fast ? <ModelSpeedIcon mode={parts.fast} color={colors.textSecondary} size={iconSize.xs} /> : null}
        <View style={styles.optionsChip}>
          <SlidersHorizontal color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
        </View>
      </>
    );
  const moreSettingsAction: NativePullDownAction = {
    id: MORE_SETTINGS,
    title: t("models.unified.moreSettings"),
  };
  const selectedCheck = (
    <Check color={colors.textPrimary} size={iconSize.md} strokeWidth={iconStroke.medium} />
  );

  const modelGroupRow = (row: UnifiedMobileModelGroupRow, inFavorites = false) => {
    const quickEffort = !inFavorites && row.selected && p.modelGroups?.quickEffort && p.modelGroups.quickEffort.efforts.length >= 2
      ? p.modelGroups.quickEffort
      : null;
    const rowEffort = !inFavorites && !row.selected && row.effort && row.effortLabel && p.modelGroups?.rowEffort
      ? p.modelGroups.rowEffort
      : null;
    const effortMenu = quickEffort
      ? {
          label: quickEffort.effortLabel || level(quickEffort.efforts[0]!),
          efforts: quickEffort.efforts,
          checked: quickEffort.effort,
          recommended: quickEffort.recommendedEffort,
          hint: quickEffort.hint,
          followLabel: quickEffort.customOption?.label,
          onFollow: () => quickEffort.customOption?.onSelect(),
          onChange: (effort: string) => quickEffort.onChange(effort),
        }
      : rowEffort
        ? {
            label: row.effortLabel!,
            efforts: rowEffort.efforts,
            checked: row.followRouteLabel ? "" : row.effort!,
            recommended: row.effort,
            hint: rowEffort.hint,
            followLabel: row.followRouteLabel,
            onFollow: () => rowEffort.onPick(row.id, null),
            onChange: (effort: string) => rowEffort.onPick(row.id, effort),
          }
        : null;
    const onToggleFav = p.modelGroups?.onToggleFavorite;
    const favoriteLabel = t(row.favorited ? "models.unified.removeFavorite" : "models.unified.addFavorite");
    const quickA11yLabel = effortMenu
      ? `${t("models.options.reasoningEffortAccessibility", { label: effortMenu.label })}, ${row.title}`
      : "";
    return (
      <View key={inFavorites ? `fav:${row.id}` : row.id} style={styles.modelRow}>
        <Pressable
          accessibilityLabel={[row.title, row.subtitle, effortMenu?.label].filter(Boolean).join(", ")}
          accessibilityRole="button"
          accessibilityState={{ selected: row.selected, disabled: p.busy }}
          disabled={p.busy}
          onPress={() => p.modelGroups?.onSelect(row.id)}
          style={({ pressed }) => [styles.modelMain, p.busy && styles.rowDisabled, pressed && styles.pressed]}
          testID={inFavorites ? `${p.testID}.favorite.modelGroup.${row.id}` : `${p.testID}.modelGroup.${row.id}`}
        >
          <View style={styles.leading}>
            <Sparkles color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.regular} />
          </View>
          <View style={styles.rowMain}>
            <Text numberOfLines={1} style={[styles.rowTitle, styles.titleText, row.selected && styles.rowTitleSelected]}>{row.title}</Text>
            {row.subtitle ? <Text numberOfLines={1} style={styles.rowSubtitle}>{row.subtitle}</Text> : null}
          </View>
          {p.selectingModelKey === `modelGroup:${row.id}` ? (
            <ActivityIndicator size="small" color={colors.textSecondary} />
          ) : row.selected ? selectedCheck : null}
        </Pressable>
        {effortMenu ? (
          <NativePullDownMenu
            accessibilityLabel={quickA11yLabel}
            keepMountedWhenDisabled
            actions={[
              {
                id: "effort",
                title: effortMenu.hint
                  ? `${t("models.options.reasoningEffort")} · ${effortMenu.hint}`
                  : t("models.options.reasoningEffort"),
                displayInline: true,
                subactions: [
                  ...(effortMenu.followLabel
                    ? [{
                        id: "__custom__",
                        title: effortMenu.followLabel,
                        state: !effortMenu.checked ? "on" as const : "off" as const,
                        keepPresented: true,
                      }]
                    : []),
                  ...effortMenu.efforts.map((effort) => ({
                    id: effort,
                    title: level(effort),
                    ...(effort === effortMenu.recommended
                      ? { subtitle: t("models.modelGroups.picker.routeDefault") }
                      : {}),
                    state: effort === effortMenu.checked ? "on" as const : "off" as const,
                    keepPresented: true,
                  })),
                ],
              },
              ...(onToggleFav
                ? [{
                    id: TOGGLE_FAVORITE,
                    title: favoriteLabel,
                  }]
                : []),
            ]}
            disabled={p.busy}
            onAction={(id) => {
              if (p.busy) return;
              if (id === TOGGLE_FAVORITE) {
                onToggleFav?.(row.id);
                return;
              }
              if (id === "__custom__") {
                effortMenu.onFollow();
                return;
              }
              const next = effortMenu.efforts.find((item) => item === id);
              if (next) effortMenu.onChange(next);
            }}
            testID={`${p.testID}.modelGroup.${row.id}.quickMenu`}
          >
            <Pressable
              accessibilityLabel={quickA11yLabel}
              accessibilityRole="button"
              accessibilityState={{ disabled: p.busy }}
              disabled={p.busy}
              style={({ pressed }) => [styles.rowEnd, pressed && styles.pressed]}
              testID={`${p.testID}.modelGroup.${row.id}.quick`}
            >
              {trailingChip({ text: effortMenu.label }, "menu")}
            </Pressable>
          </NativePullDownMenu>
        ) : onToggleFav ? (
          <Pressable
            accessibilityLabel={favoriteLabel}
            accessibilityRole="button"
            accessibilityState={{ selected: !!row.favorited, disabled: p.busy }}
            disabled={p.busy}
            onPress={() => onToggleFav(row.id)}
            style={({ pressed }) => [styles.rowEnd, pressed && styles.pressed]}
            testID={`${p.testID}.modelGroup.${row.id}.favorite`}
          >
            <View style={styles.optionsChip}>
              <Star
                color={row.favorited ? colors.textPrimary : colors.textSecondary}
                fill={row.favorited ? colors.textPrimary : "none"}
                size={iconSize.sm}
                strokeWidth={iconStroke.regular}
              />
            </View>
          </Pressable>
        ) : null}
      </View>
    );
  };

  const pluginEngineRow = (row: UnifiedMobilePluginEngineRow, mixed = false) => {
    const disabled = p.busy || row.disabled;
    const onPluginOptions = !row.disabled ? p.pluginEngines?.onOptions : undefined;
    const onQuickEffort = !row.disabled && !row.favorite && row.efforts.length >= 2 ? p.pluginEngines?.onQuickEffort : undefined;
    const details = pluginEngineRowDetails(row, mixed);
    const testID = `${p.testID}.pluginEngine.${row.key}`;
    const configureLabel = t("models.picker.configureAccessibility", { model: row.title });
    const quickA11yLabel = `${t("models.options.reasoningEffortAccessibility", { label: row.effortLabel })}, ${row.title}`;
    return (
      <View key={row.key}>
        <View style={styles.modelRow}>
          <Pressable
            accessibilityLabel={[row.title, row.remoteDevice?.name, row.effortLabel, row.subtitle, row.quotaLabel, row.notice].filter(Boolean).join(", ")}
            accessibilityRole="button"
            accessibilityState={{ selected: row.selected, disabled }}
            disabled={disabled}
            onPress={() => p.pluginEngines?.onSelect(row)}
            style={({ pressed }) => [styles.modelMain, disabled && styles.rowDisabled, pressed && styles.pressed]}
            testID={testID}
          >
            <View style={styles.leading}>
              <PluginEngineMark iconDataUrl={row.iconDataUrl} remote={row.remoteDevice != null} routed={row.routed} size={iconSize.action} />
            </View>
            <View style={styles.rowMain}>
              <Text numberOfLines={1} style={[styles.rowTitle, styles.titleText, row.selected && styles.rowTitleSelected]}>{row.title}</Text>
              {details ? <Text numberOfLines={1} style={styles.rowSubtitle}>{details}</Text> : null}
              {row.quotaLabel ? <Text numberOfLines={1} style={styles.quotaText}>{row.quotaLabel}</Text> : null}
              {row.notice ? <Text numberOfLines={2} style={styles.rowNotice}>{row.notice}</Text> : null}
            </View>
            {p.selectingModelKey === `pluginEngine:${row.key}` ? (
              <ActivityIndicator size="small" color={colors.textSecondary} />
            ) : row.selected ? selectedCheck : null}
          </Pressable>
          {onQuickEffort ? (
            <NativePullDownMenu
              accessibilityLabel={quickA11yLabel}
              keepMountedWhenDisabled
              actions={[
                {
                  id: "effort",
                  title: t("models.options.reasoningEffort"),
                  displayInline: true,
                  subactions: row.efforts.map((effort) => ({
                    id: `effort:${effort}`,
                    title: level(effort),
                    state: effort === (row.effort ?? row.efforts[0]) ? "on" as const : "off" as const,
                    keepPresented: true,
                  })),
                },
                ...favoriteActions(p.pluginEngines?.favorite, row, t),
                ...(onPluginOptions ? [moreSettingsAction] : []),
              ]}
              disabled={disabled}
              onAction={(id) => {
                if (p.busy) return;
                if (id === MORE_SETTINGS) {
                  onPluginOptions?.(row);
                  return;
                }
                if (id === TOGGLE_FAVORITE) {
                  p.pluginEngines?.favorite?.onToggle(row);
                  return;
                }
                const effort = row.efforts.find((item) => `effort:${item}` === id);
                if (effort) onQuickEffort(row, effort);
              }}
              testID={`${testID}.quickMenu`}
            >
              <Pressable
                accessibilityLabel={quickA11yLabel}
                accessibilityRole="button"
                accessibilityState={{ disabled }}
                disabled={disabled}
                style={({ pressed }) => [styles.rowEnd, pressed && styles.pressed]}
                testID={`${testID}.quick`}
              >
                {trailingChip({ text: row.effortLabel || level(row.efforts[0]!) }, "menu")}
              </Pressable>
            </NativePullDownMenu>
          ) : onPluginOptions ? (
            <Pressable
              accessibilityLabel={configureLabel}
              accessibilityRole="button"
              accessibilityState={{ disabled }}
              disabled={disabled}
              onPress={() => onPluginOptions(row)}
              style={({ pressed }) => [styles.rowEnd, pressed && styles.pressed]}
              testID={`${testID}.optionsButton`}
            >
              {trailingChip({ text: row.effortLabel }, "detail")}
            </Pressable>
          ) : row.effortLabel ? (
            <Text numberOfLines={1} style={[styles.meta, styles.rowEndText]}>{row.effortLabel}</Text>
          ) : null}
        </View>
        {!row.disabled && !onPluginOptions && !onQuickEffort && row.selected && !row.favorite && row.efforts.length ? (
          <NativePullDownMenu
            disabled={p.busy}
            actions={row.efforts.map((effort) => ({
              id: effort,
              title: level(effort),
              state: effort === row.effort ? "on" : "off",
              disabled: p.busy,
            }))}
            onAction={(id) => {
              const effort = row.efforts.find((item) => item === id);
              if (!p.busy && effort) p.pluginEngines?.onSelect(row, effort);
            }}
            testID={`${testID}.effortMenu`}
          >
            <Row
              accessibilityLabel={`${t("models.options.reasoningEffort")}, ${row.effortLabel}`}
              disabled={p.busy}
              onPress={() => {
                if (!usesNativePullDownMenu()) {
                  const next = row.efforts[(row.efforts.indexOf(row.effort ?? row.efforts[0]!) + 1) % row.efforts.length];
                  if (next) p.pluginEngines?.onSelect(row, next);
                }
              }}
              leading={icon(Brain)}
              testID={`${testID}.effort`}
              title={t("models.options.reasoningEffort")}
              trailing={<ChevronsUpDown color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />}
              value={row.effortLabel || null}
            />
          </NativePullDownMenu>
        ) : null}
      </View>
    );
  };
  const pluginEngineGroups = p.pluginEngines?.groups ?? [];

  const quickActions = (row: UnifiedMobileRow, quick: UnifiedMobileQuickOptions): NativePullDownAction[] => [
    ...(quick.efforts.length ? [{
      id: "effort", title: t("models.options.reasoningEffort"), displayInline: true,
      subactions: quick.efforts.map((effort) => {
        const subtitle = codexEffortDescription(t, row.config.agent, quick.efforts, effort, { topTiersOnly: true }) ?? undefined;
        return {
          id: `effort:${effort}`,
          title: level(effort),
          ...(subtitle ? { subtitle } : {}),
          state: effort === row.config.effort ? "on" as const : "off" as const,
          keepPresented: true,
        };
      }),
    }] : []),
    ...(quick.speeds.length ? [{
      id: "speed", title: t("models.options.speed.label"), displayInline: true,
      subactions: quick.speeds.map((speed) => ({
        id: `speed:${speed}`,
        title: t(`models.options.speed.${speed}`),
        state: quickSpeedOf(row.config.fast) === speed ? "on" as const : "off" as const,
        keepPresented: true,
      })),
    }] : []),
    ...favoriteActions(p.rowQuick?.favorite, row, t),
    moreSettingsAction,
  ];
  const quickLabel = (row: UnifiedMobileRow) => [
    t("models.picker.configureAccessibility", { model: row.entry.displayName }),
    mobileAgentLabel(row.config.agent),
    row.effortLabel,
    row.config.fast ? t(`models.options.speed.${quickSpeedOf(row.config.fast)}`) : null,
  ].filter(Boolean).join(", ");
  const applyQuick = (row: UnifiedMobileRow, quick: UnifiedMobileQuickOptions, id: string) => {
    if (p.busy) return;
    if (id === MORE_SETTINGS) {
      p.onOptions(row);
      return;
    }
    if (id === TOGGLE_FAVORITE) {
      p.rowQuick?.favorite?.onToggle(row);
      return;
    }
    const [kind, value] = [id.slice(0, id.indexOf(":")), id.slice(id.indexOf(":") + 1)];
    if (kind === "effort" && quick.efforts.includes(value)) p.rowQuick?.onChange(row, { ...row.config, effort: value });
    const speed = quick.speeds.find((item) => item === value);
    if (kind === "speed" && speed) p.rowQuick?.onChange(row, { ...row.config, fast: quickSpeedFast(speed) });
  };

  const modelRow = (row: UnifiedMobileRow, layout: Pick<ModelPickerGroupLayout, "mixed" | "showRowQuota">) => {
    const disabled = p.busy || row.disabled;
    const quick = p.rowQuick?.optionsOf(row) ?? null;
    const notice = [row.sourceUnavailableReason, row.windowNotice].filter(Boolean).join(" · ");
    const identity = subtitleWithoutEffort(row.subtitle, row.effortLabel);
    const origin = layout.mixed
      ? [row.originLabel ?? row.providerMark.name, identity].filter(Boolean).join(" · ")
      : "";
    const quota = layout.showRowQuota ? row.quotaLabel : null;
    const parts = quick
      ? row.effortLabel
        ? { text: row.effortLabel, fast: row.config.fast }
        : { text: t(`models.options.speed.${quickSpeedOf(row.config.fast)}`) }
      : { text: row.effortLabel, fast: row.config.fast };
    const testID = `${p.testID}.model.${row.key}`;
    return (
      <View key={row.key} style={styles.modelRow}>
        <Pressable
          accessibilityLabel={[
            row.entry.displayName,
            row.remoteDevice?.name,
            mobileAgentLabel(row.config.agent),
            row.subtitle,
            notice,
            row.config.fast ? t("models.options.fastMode") : null,
            row.quotaLabel,
          ]
            .filter(Boolean)
            .join(", ")}
          accessibilityRole="button"
          accessibilityState={{ selected: row.selected, disabled, busy: p.selectingModelKey === row.key }}
          disabled={disabled}
          onPress={() => p.onSelect(row)}
          style={({ pressed }) => [
            styles.modelMain,
            disabled && styles.rowDisabled,
            pressed && styles.pressed,
          ]}
          testID={testID}
        >
          <View style={styles.leading}>
            <MobileModelIconMark
              icon={row.entry.icon}
              {...row.providerMark}
              color={colors.textSecondary}
              remote={row.remoteDevice != null}
            />
          </View>
          <View style={styles.rowMain}>
            <View style={styles.titleLine}>
              <Text
                numberOfLines={1}
                style={[styles.rowTitle, styles.titleText, row.selected && styles.rowTitleSelected]}
              >
                {row.entry.displayName}
              </Text>
              <MobileAgentMark
                agentKind={row.config.agent}
                color={colors.textTertiary}
              />
              {row.costMarks ? (
                <Text style={styles.costMarks}>{row.costMarks}</Text>
              ) : null}
            </View>
            {origin ? (
              <Text numberOfLines={1} style={styles.rowSubtitle}>
                {origin}
              </Text>
            ) : null}
            {notice ? (
              <Text numberOfLines={row.windowNotice ? undefined : 2} style={styles.rowNotice}>{notice}</Text>
            ) : null}
            {quota ? (
              <Text numberOfLines={1} style={styles.quotaText}>
                {quota}
              </Text>
            ) : null}
          </View>
          {p.selectingModelKey === row.key ? (
            <ActivityIndicator testID={`${testID}.selecting`} color={colors.textSecondary} />
          ) : row.selected ? selectedCheck : null}
        </Pressable>
        {quick ? (
          <NativePullDownMenu
            accessibilityLabel={quickLabel(row)}
            actions={quickActions(row, quick)}
            disabled={disabled}
            keepMountedWhenDisabled
            onAction={(id) => applyQuick(row, quick, id)}
            testID={`${testID}.quickMenu`}
          >
            <Pressable
              accessibilityLabel={quickLabel(row)}
              accessibilityRole="button"
              accessibilityState={{ disabled }}
              disabled={disabled}
              onPress={() => {
                if (!usesNativePullDownMenu()) p.onOptions(row);
              }}
              style={({ pressed }) => [styles.rowEnd, pressed && styles.pressed]}
              testID={`${testID}.quick`}
            >
              {trailingChip(parts, "menu")}
            </Pressable>
          </NativePullDownMenu>
        ) : (
          <Pressable
            accessibilityLabel={t("models.picker.configureAccessibility", { model: row.entry.displayName })}
            accessibilityRole="button"
            accessibilityState={{ disabled }}
            disabled={disabled}
            onPress={() => p.onOptions(row)}
            style={({ pressed }) => [styles.rowEnd, pressed && styles.pressed]}
            testID={`${testID}.optionsButton`}
          >
            {trailingChip(parts, "detail")}
          </Pressable>
        )}
      </View>
    );
  };

  const resetTone = (tone: "normal" | "warn" | "crit" | undefined) =>
    tone === "crit" ? styles.quotaResetCrit : tone === "warn" ? styles.quotaResetWarn : null;
  const heading = (
    group: { key: string; title: string },
    extra: { identity?: string; trailing?: ReactNode; details?: boolean; accessibility?: string },
  ) => {
    const open = quotaOpen === group.key;
    const Chevron = open ? ChevronUp : ChevronDown;
    return (
      <View style={styles.quotaHeading}>
        <View style={styles.headingTitle}>
          <Text numberOfLines={1} style={styles.headingGroupLabel}>{group.title}</Text>
          {extra.identity ? <Text numberOfLines={1} style={styles.headingIdentity}>{extra.identity}</Text> : null}
        </View>
        {extra.trailing && extra.details ? (
          <Pressable
            accessibilityLabel={extra.accessibility ?? group.title}
            accessibilityRole="button"
            accessibilityState={{ expanded: open }}
            hitSlop={8}
            onPress={() => setQuotaOpen(open ? null : group.key)}
            style={({ pressed }) => [styles.headingTrailing, pressed && styles.pressed]}
            testID={`${p.testID}.group.${group.key}.quota`}
          >
            {extra.trailing}
            <Chevron color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
          </Pressable>
        ) : extra.trailing ? (
          <View
            accessible
            accessibilityLabel={extra.accessibility}
            style={styles.headingTrailing}
            testID={`${p.testID}.group.${group.key}.quota`}
          >
            {extra.trailing}
          </View>
        ) : null}
      </View>
    );
  };
  const quotaDetails = (key: string, lines: string[], members?: UnifiedMobileQuota["members"]) => (
    <View style={styles.quotaDetails} testID={`${p.testID}.group.${key}.quotaDetails`}>
      {members?.map((member, index) => (
        <View key={index} style={styles.quotaDetailMember}>
          <Text numberOfLines={1} style={[styles.quotaDetailText, styles.rowMain]}>{member.label}</Text>
          {typeof member.remaining === "number" ? (
            <ModelQuotaBar
              cycleRemaining={member.cycleRemaining}
              label={member.label}
              remaining={member.remaining}
              style={styles.quotaDetailBar}
              testID={`${p.testID}.group.${key}.quota.member.${index}`}
            />
          ) : null}
        </View>
      ))}
      {lines.map((line, index) => (
        <Text key={index} style={[styles.quotaDetailText, members?.length ? styles.quotaDetailMuted : null]}>{line}</Text>
      ))}
    </View>
  );
  const groupHeading = (group: MobileGroup, layout: ModelPickerGroupLayout) => {
    const quota = layout.quota;
    return (
      <>
        {heading(group, {
          identity: layout.identity ? `· ${layout.identity}` : undefined,
          details: layout.hasDetails,
          accessibility: quota
            ? [quota.sourceName, quota.summary ?? layout.summary, quota.resetSoon ? t("models.unified.quotaResetSoon") : null, quota.resetDescription].filter(Boolean).join(" · ")
            : undefined,
          trailing: quota ? (
            <>
              {quota.sourceName ? <Text numberOfLines={1} style={styles.quotaText}>{quota.sourceName}</Text> : null}
              {typeof quota.remaining === "number" ? (
                <ModelQuotaBar
                  cycleRemaining={quota.cycleRemaining ?? quota.mixed?.cycleRemaining}
                  label={quota.label}
                  remaining={quota.remaining}
                  style={styles.headingQuotaBar}
                />
              ) : null}
              <Text style={styles.quotaText}>{layout.summary}</Text>
              {quota.mixed?.expiringLeft !== undefined ? (
                <QuotaLeftPie percent={quota.mixed.expiringLeft} testID={`${p.testID}.group.${group.key}.quota.expiring`} />
              ) : null}
              {quota.reset ? (
                <>
                  <Text style={styles.quotaText}>· {quota.reset.remaining}%</Text>
                  {quota.resetParts?.[0] ? <Text style={styles.quotaText}>{quota.resetParts[0]}</Text> : null}
                  <Text style={[styles.quotaText, quota.reset.level !== "normal" ? styles.quotaResetSpare : null]}>{quota.reset.time}</Text>
                  {quota.resetParts?.[1] ? <Text style={styles.quotaText}>{quota.resetParts[1]}</Text> : null}
                </>
              ) : null}
            </>
          ) : undefined,
        })}
        {layout.hasDetails && quotaOpen === group.key ? quotaDetails(group.key, layout.detailLines, quota?.members) : null}
      </>
    );
  };
  const pluginGroupHeading = (group: UnifiedMobilePluginEngineGroup) => {
    const quota = group.quota;
    return heading(group, {
      accessibility: quota?.accessibilityLabel,
      trailing: quota?.isMultiGroup && quota.groups?.length ? (
        <>
          {quota.groups.map((item, index) => (
            <View key={item.id} style={styles.pluginQuotaPart}>
              {index > 0 ? <Text style={styles.quotaText}>·</Text> : null}
              <Text style={styles.quotaText}>{item.label}</Text>
              {item.statusText ? (
                <Text style={styles.quotaText}>{item.statusText}</Text>
              ) : (
                <Text style={[styles.quotaText, resetTone(item.level === "crit" ? "crit" : item.level === "warn" ? "warn" : "normal")]}>
                  {`${item.remaining}%`}
                </Text>
              )}
            </View>
          ))}
        </>
      ) : quota?.summary ? (
        <>
          {!quota.statusText && typeof quota.remaining === "number" ? (
            <ModelQuotaBar label={quota.summary} remaining={quota.remaining} style={styles.headingQuotaBar} />
          ) : null}
          <Text style={styles.quotaText}>
            {quota.statusText
              ? quota.statusText
              : typeof quota.remaining === "number"
                ? `${quota.remaining}%`
                : quota.summary}
          </Text>
          {quota.expiringLeft !== undefined ? (
            <QuotaLeftPie percent={quota.expiringLeft} testID={`${p.testID}.group.${group.key}.quota.expiring`} />
          ) : null}
          {!quota.statusText && quota.reset ? (
            <>
              <Text style={styles.quotaText}>· {quota.reset.remaining}%</Text>
              {quota.resetParts?.[0] ? <Text style={styles.quotaText}>{quota.resetParts[0]}</Text> : null}
              <Text style={[styles.quotaText, quota.reset.level !== "normal" ? styles.quotaResetSpare : null]}>{quota.reset.time}</Text>
              {quota.resetParts?.[1] ? <Text style={styles.quotaText}>{quota.resetParts[1]}</Text> : null}
            </>
          ) : null}
        </>
      ) : undefined,
    });
  };

  const renderModelGroup = (group: MobileGroup) => {
    const layout = modelPickerGroupLayout(group, p.filters);
    return (
      <Group key={group.key} testID={`${p.testID}.group.${group.key}`} heading={groupHeading(group, layout)}>
        {(group.items ?? group.rows.map((row) => ({ kind: "model" as const, row }))).map((item) =>
          item.kind === "pluginEngine"
            ? pluginEngineRow(item.row, true)
            : item.kind === "modelGroup"
              ? modelGroupRow(item.row, true)
              : modelRow(item.row, layout),
        )}
      </Group>
    );
  };
  const fallbackOptionRow = fallbackOption ? (
    <Group>
      <Row
        disabled={p.busy}
        onPress={fallbackOption.onSelect}
        selected={fallbackOption.selected}
        subtitle={fallbackOption.subtitle}
        testID={`${p.testID}.fallbackOption`}
        title={fallbackOption.title}
      />
    </Group>
  ) : null;
  const failureNotice = p.error ? (
    <ErrorNotice message={p.error} actions={p.errorDisclosure ? (
      <ErrorNoticeAction label={p.errorDisclosure.label} onPress={p.errorDisclosure.onPress} testID="picker.errorDetails" />
    ) : undefined} />
  ) : null;
  const warningNoticeBanner = p.warningNotice ? (
    <Text style={styles.warningNoticeText} testID={`${p.testID}.warningNotice`}>
      {p.warningNotice}
    </Text>
  ) : null;
  const catalogDeviceFooter = p.catalogDeviceLabel ? (
    <Text style={styles.catalogDeviceFooter} testID={`${p.testID}.catalogDevice`}>
      {t("models.unified.catalogDevice", { device: p.catalogDeviceLabel })}
    </Text>
  ) : null;
  const otherDisclosure = otherModels && (
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: otherModels.expanded }} onPress={otherModels.onToggle}
      style={styles.row} testID={`${p.testID}.otherModels`}>
      <Text style={[styles.rowTitle, styles.rowMain]}>
        {t("models.picker.hiddenModels", {
          count: otherModels.count,
          defaultValue: t("models.picker.otherModels", { count: otherModels.count }),
        })}
      </Text>
      {icon(otherModels.expanded ? ChevronDown : ChevronRight)}
    </Pressable>
  );
  const listPage =
    Platform.OS === "android" ? null : (
      <>
        {warningNoticeBanner}
        {fallbackOptionRow}
        {favoritesGroup ? renderModelGroup(favoritesGroup) : null}
        {modelGroupManagedRow}
        {p.modelGroups && (p.modelGroups.rows.length || p.modelGroups.unsupportedNotice) ? (
          <Group testID={`${p.testID}.group.model-groups`} title={p.modelGroups.title}>
            {p.modelGroups.unsupportedNotice ? (
              <Text style={styles.empty}>{p.modelGroups.unsupportedNotice}</Text>
            ) : null}
            {p.modelGroups.rows.map((row) => modelGroupRow(row))}
          </Group>
        ) : null}
        {pluginEngineGroups.map((group) => (
          <Group key={group.key} testID={`${p.testID}.group.${group.key}`} heading={pluginGroupHeading(group)}>
            {group.rows.map((row) => pluginEngineRow(row))}
          </Group>
        ))}
        {otherGroups.map(renderModelGroup)}
        {otherDisclosure}
        {otherModels?.groups.map(renderModelGroup)}
        {!fallbackOption && !otherModels && !p.groups.length && !pluginEngineGroups.length && !p.modelGroups?.rows.length && !p.modelGroups?.managedMeta && !p.modelGroups?.unsupportedNotice ? (
          <Text style={styles.empty} testID={`${p.testID}.empty`}>
            {p.loading ? t("models.picker.loadingDefault") : p.emptyHint}
          </Text>
        ) : null}
        {catalogDeviceFooter}
      </>
    );

  const flatListRenderersRef = useRef({
    fallbackOptionRow,
    modelGroupRow,
    otherDisclosure,
    modelGroupManagedRow,
    pluginGroupHeading,
    pluginEngineRow,
    groupHeading,
    testID: p.testID,
  });
  flatListRenderersRef.current = {
    fallbackOptionRow,
    modelGroupRow,
    otherDisclosure,
    modelGroupManagedRow,
    pluginGroupHeading,
    pluginEngineRow,
    groupHeading,
    testID: p.testID,
  };
  const renderFlatListItem = useCallback(
    ({ item }: { item: (typeof modelItems)[number] }) => {
      const r = flatListRenderersRef.current;
      if (item.kind === "fallbackOption") return r.fallbackOptionRow;
      if (item.kind === "favoriteModelGroup") {
        return (
          <View>
            {item.separator ? <View style={styles.separator} /> : null}
            {r.modelGroupRow(item.row, true)}
          </View>
        );
      }
      if (item.kind === "otherModels") return r.otherDisclosure;
      if (item.kind === "modelGroupManaged") return r.modelGroupManagedRow;
      if (item.kind === "modelGroupHeader") {
        return (
          <View style={styles.group} testID={`${r.testID}.group.model-groups`}>
            <Text style={styles.groupLabel}>{item.title}</Text>
          </View>
        );
      }
      if (item.kind === "modelGroupNotice") {
        return <Text style={styles.empty}>{item.text}</Text>;
      }
      if (item.kind === "modelGroup") {
        return (
          <View>
            {item.separator ? <View style={styles.separator} /> : null}
            {r.modelGroupRow(item.row)}
          </View>
        );
      }
      if (item.kind === "pluginHeader") {
        return (
          <View style={styles.group} testID={`${r.testID}.group.${item.group.key}`}>
            {r.pluginGroupHeading(item.group)}
          </View>
        );
      }
      if (item.kind === "pluginModel") {
        return (
          <View>
            {item.separator ? <View style={styles.separator} /> : null}
            {r.pluginEngineRow(item.row, item.mixed)}
          </View>
        );
      }
      if (item.kind === "header") {
        return (
          <View style={styles.group} testID={`${r.testID}.group.${item.group.key}`}>
            {r.groupHeading(item.group, item.layout)}
          </View>
        );
      }
      return (
        <AndroidModelRow
          row={item.row}
          mixed={item.layout.mixed}
          showRowQuota={item.layout.showRowQuota}
          separator={item.separator}
          busy={p.busy}
          selecting={p.selectingModelKey === item.row.key}
          testIDPrefix={r.testID}
          rowQuick={p.rowQuick}
          onSelect={p.onSelect}
          onOptions={p.onOptions}
          colors={colors}
          styles={styles}
          t={t}
        />
      );
    },
    [colors, p.busy, p.selectingModelKey, p.onOptions, p.onSelect, p.rowQuick, styles, t],
  );

  return (
    <SheetModal
      keyboardAvoiding
      onBackdropPress={p.onClose}
      onClosed={p.onClosed}
      onRequestClose={back ?? p.onClose}
      visible={p.visible}
    >
      <View
        pointerEvents={showSecondary ? "none" : "auto"}
        accessibilityElementsHidden={showSecondary}
        importantForAccessibility={
          showSecondary ? "no-hide-descendants" : "auto"
        }
        style={showSecondary ? styles.hiddenList : undefined}
      >
        <SheetSurface
          bottomInset={insets.bottom}
          heights={heights}
          onClose={p.onClose}
          onSnapChange={(next) => {
            if (next === "half") searchRef.current?.blur();
            setSnap(next);
          }}
          pinnedTop={listHeader}
          snap={snap}
          testID={showSecondary ? `${p.testID}.list` : p.testID}
          title={t("models.picker.title")}
          renderScrollContent={
            isAndroid
              ? (scrollProps) => (
                  <FlatList
                    {...scrollProps}
                    ref={modelListRef}
                    data={modelItems}
                    extraData={quotaOpen}
                    onScrollBeginDrag={cancelInitialScroll}
                    onContentSizeChange={handleContentSizeChange}
                    onScrollToIndexFailed={({ index, averageItemLength }) => {
                      if (index < 0 || index >= modelItemsLengthRef.current || ++initialScrollAttempts.current > 5) return;
                      const targetOffset = averageItemLength * index;
                      initialScrollPending.current = true;
                      initialScrollTargetOffset.current = targetOffset;
                      modelListRef.current?.scrollToOffset({ offset: targetOffset, animated: false });
                      if (initialScrollTimer.current !== null) clearTimeout(initialScrollTimer.current);
                      initialScrollTimer.current = setTimeout(() => scrollToSelectedRef.current(), 50);
                    }}
                    keyExtractor={extractModelItemKey}
                    initialNumToRender={8}
                    maxToRenderPerBatch={4}
                    windowSize={3}
                    removeClippedSubviews={false}
                    ListHeaderComponent={
                      p.error || p.warningNotice ? (
                        <View>
                          {failureNotice}
                          {warningNoticeBanner}
                        </View>
                      ) : undefined
                    }
                    ListFooterComponent={catalogDeviceFooter ?? undefined}
                    ListEmptyComponent={
                      <Text style={styles.empty} testID={`${p.testID}.empty`}>
                        {p.loading
                          ? t("models.picker.loadingDefault")
                          : p.emptyHint}
                      </Text>
                    }
                    renderItem={renderFlatListItem}
                  />
                )
              : undefined
          }
        >
          {!showSecondary ? failureNotice : null}
          {listPage}
        </SheetSurface>
      </View>
      {showSecondary ? (
        <SecondarySheetLayer>
          <SheetSurface
            backAccessibilityLabel={
              page ? undefined : t("models.picker.backToModels")
            }
            bottomInset={insets.bottom}
            heights={heights}
            onBack={back}
            onClose={p.onClose}
            onSnapChange={(next) => {
              if (next === "half") searchRef.current?.blur();
              setSnap(next);
            }}
            snap={snap}
            testID={p.testID}
            title={title}
          >
            {failureNotice}
            {page === "harness" && options
                ? harnessPage
                : options
                  ? settingsPage
                  : pluginOptions
                    ? pluginEngineSettingsPage
                    : null}
          </SheetSurface>
        </SecondarySheetLayer>
      ) : null}
    </SheetModal>
  );
});

function makeStyles(colors: ThemeColors) {
  return StyleSheet.create({
    hiddenList: { opacity: 0 },
    warningNoticeText: {
      color: colors.errorText,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
    },
    catalogDeviceFooter: {
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      textAlign: "center",
    },
    secondaryLayer: {
      position: "absolute",
      left: 0,
      right: 0,
      bottom: 0,
    },
    secondaryLayerFloating: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      justifyContent: "center",
    },
    listHeader: {
      gap: spacing.sm,
      paddingBottom: spacing.sm,
    },
    searchField: {
      alignItems: "center",
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: "row",
      gap: spacing.sm,
      minHeight: 44,
      paddingLeft: spacing.md,
      paddingRight: spacing.xs,
    },
    searchInput: {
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
      width: 36,
    },
    rail: {
      flexGrow: 0,
      marginHorizontal: -SHEET_HORIZONTAL_PADDING,
    },
    railContent: {
      alignItems: "center",
      gap: 2,
      paddingHorizontal: SHEET_HORIZONTAL_PADDING - (SOURCE_TILE - SOURCE_FILL) / 2,
    },
    railDivider: {
      backgroundColor: colors.border,
      height: 20,
      marginHorizontal: spacing.sm,
      width: StyleSheet.hairlineWidth,
    },
    railDeviceName: {
      color: colors.textTertiary,
      fontSize: typeScale.micro,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.micro,
      maxWidth: 88,
      paddingRight: spacing.xs,
    },
    sourceTile: {
      alignItems: "center",
      height: SOURCE_TILE,
      justifyContent: "center",
      width: SOURCE_TILE,
    },
    sourceTileWithLabel: {
      flexDirection: "row",
      minWidth: SOURCE_TILE,
      width: "auto",
    },
    sourceTileBody: {
      alignItems: "center",
      borderRadius: radius.container,
      height: SOURCE_FILL,
      justifyContent: "center",
      width: SOURCE_FILL,
    },
    sourceTileSelected: {
      backgroundColor: colors.cta,
    },
    sourceTileQuota: {
      bottom: spacing.xs,
      position: "absolute",
      width: 20,
    },
    group: {
      paddingTop: spacing.lg,
    },
    quotaHeading: {
      alignItems: "center",
      flexDirection: "row",
      gap: spacing.sm,
      justifyContent: "space-between",
      paddingBottom: spacing.xs,
    },
    headingTitle: {
      alignItems: "center",
      flexDirection: "row",
      flexShrink: 1,
      gap: spacing.xs,
      minWidth: 0,
    },
    headingGroupLabel: {
      color: colors.textTertiary,
      flexShrink: 0,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.caption,
    },
    headingIdentity: {
      color: colors.textTertiary,
      flexShrink: 1,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    headingTrailing: {
      alignItems: "center",
      flexDirection: "row",
      flexShrink: 0,
      gap: spacing.xs,
    },
    headingQuotaBar: {
      width: 28,
    },
    pluginQuotaPart: {
      alignItems: "center",
      flexDirection: "row",
      gap: spacing.xs,
    },
    quotaDetails: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.control,
      borderWidth: StyleSheet.hairlineWidth,
      gap: spacing.xs,
      marginBottom: spacing.xs,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    quotaDetailMember: {
      alignItems: "center",
      flexDirection: "row",
      gap: spacing.sm,
    },
    quotaDetailText: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    quotaDetailMuted: {
      color: colors.textTertiary,
    },
    quotaDetailBar: {
      width: 44,
    },
    groupLabel: {
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.caption,
      paddingBottom: spacing.xs,
    },
    separator: {
      backgroundColor: colors.border,
      height: StyleSheet.hairlineWidth,
    },
    row: {
      alignItems: "center",
      flexDirection: "row",
      gap: spacing.md,
      minHeight: 48,
      paddingVertical: spacing.xs,
    },
    rowDisabled: {
      opacity: 0.4,
    },
    pressed: mobileInteractionStyles.pressed,
    leading: {
      alignItems: "center",
      justifyContent: "center",
      minHeight: 28,
      width: 28,
    },
    rowMain: {
      flex: 1,
      minWidth: 0,
    },
    rowTitle: {
      color: colors.textPrimary,
      fontSize: typeScale.body,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.body,
    },
    rowTitleSelected: {
      fontWeight: fontWeight.semibold,
    },
    rowSubtitle: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    rowNotice: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    rowValue: {
      color: colors.textSecondary,
      flexShrink: 1,
      fontSize: typeScale.body,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.body,
      maxWidth: "50%",
    },
    subTabs: {
      alignItems: "center",
      gap: 2,
      paddingHorizontal: SHEET_HORIZONTAL_PADDING,
    },
    subTab: {
      alignItems: "center",
      borderRadius: radius.pill,
      flexDirection: "row",
      gap: spacing.xs,
      justifyContent: "center",
      minHeight: ROW_END_CHIP,
      paddingHorizontal: spacing.md,
    },
    subTabWithIcon: { paddingLeft: spacing.sm },
    subTabSelected: { backgroundColor: colors.surfaceChip },
    subTabLabel: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    subTabLabelSelected: { color: colors.textPrimary, fontWeight: fontWeight.semibold },
    modelRow: {
      alignItems: "center",
      flexDirection: "row",
    },
    modelMain: {
      alignItems: "center",
      flex: 1,
      flexDirection: "row",
      gap: spacing.md,
      minHeight: 56,
      minWidth: 0,
      paddingVertical: spacing.sm,
    },
    titleLine: {
      alignItems: "center",
      flexDirection: "row",
      gap: spacing.xs,
      minWidth: 0,
    },
    titleText: {
      flexShrink: 1,
    },
    meta: {
      color: colors.textSecondary,
      flexShrink: 0,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    costMarks: {
      color: colors.textTertiary,
      flexShrink: 0,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    quotaResetWarn: { color: colors.quotaBarWarn },
    quotaResetCrit: { color: colors.quotaBarCrit },
    quotaResetSpare: { color: colors.quotaBarSpare },
    quotaText: {
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    rowEnd: {
      alignItems: "center",
      flexDirection: "row",
      gap: spacing.sm,
      justifyContent: "flex-end",
      minHeight: 44,
      minWidth: 44,
      paddingLeft: spacing.sm,
    },
    rowEndText: {
      paddingLeft: spacing.sm,
    },
    quickChip: {
      alignItems: "center",
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      flexDirection: "row",
      gap: spacing.xs,
      minHeight: ROW_END_CHIP,
      paddingLeft: spacing.md,
      paddingRight: spacing.sm,
    },
    optionsChip: {
      alignItems: "center",
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      height: ROW_END_CHIP,
      justifyContent: "center",
      width: ROW_END_CHIP,
    },
    quickChipLabel: {
      color: colors.textPrimary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    footnote: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
      paddingTop: spacing.md,
    },
    price: {
      paddingTop: spacing.lg,
    },
    empty: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      paddingVertical: spacing.lg,
      textAlign: "center",
    },
    managedBanner: {
      alignItems: "center",
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.control,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: "row",
      gap: spacing.sm,
      marginTop: spacing.sm,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.sm,
    },
    detachButton: {
      borderColor: colors.borderStrong,
      borderRadius: radius.control,
      borderWidth: StyleSheet.hairlineWidth,
      justifyContent: "center",
      minHeight: 32,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
    },
    detachButtonText: {
      color: colors.textPrimary,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
    },
    error: {
      color: colors.errorText,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      paddingTop: spacing.md,
    },
  });
}
