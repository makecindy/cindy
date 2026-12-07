/**
 * 手机模型面板(iOS，原生 SwiftUI)。和 Desktop 的选择器同一副骨架，按手机的手指和屏幕重排：
 *
 * - 顶上固定三层：搜索框 → 来源栏(横向一排，对应 Desktop 左边那一列：全部、智能路由、各来源，图标下是额度条，
 *   选中的一格反色) → 页签(全部 / 收藏、智能路由里的各条路由、按厂商分)。换来源一下就到，不再进一页「来源」。
 * - 每行只有一个行尾控件：能就地调的行是一枚只写档位的胶囊，点开是系统菜单，就地调推理强度和速度，最后一项是「更多设置」
 *   (引擎、收藏、恢复推荐在详情页)。不能就地调的行(收藏的副本、没有档位的模型)行尾是一枚圆，直接进详情页。
 *   引擎小标跟在模型名字后面，不进行尾。
 * - 分组标题右边是这一来源的额度，点开就地展开账号明细，不跳页。
 *
 * 规则见 docs/product-rules/model-selector-unified.md。
 */
import { NativeErrorNotice } from "@/components/NativeErrorNotice.ios";
import { quotaLevelFromRemaining } from "@cindy/maker-shared/quota-level";
import { ModelSpeedIcon } from "./ModelSpeedIcon";
import { QuotaLeftPie } from "./QuotaLeftPie";
import { quickSpeedFast, quickSpeedOf, subtitleWithoutEffort } from "./modelQuickConfig";
import {
  Button,
  Capsule,
  Divider,
  HStack,
  Image,
  Menu,
  Picker,
  RNHostView,
  ScrollView,
  Section as MenuSection,
  Spacer,
  VStack,
  Text,
  TextField,
  Toggle,
  ZStack,
  useNativeState,
} from "@expo/ui/swift-ui";
import {
  accessibilityAddTraits,
  accessibilityElement,
  accessibilityHidden,
  accessibilityLabel,
  background,
  buttonStyle,
  contentShape,
  disabled,
  shapes,
  font,
  foregroundStyle,
  frame,
  pickerStyle,
  tint,
  tag,
  padding,
  autocorrectionDisabled,
  textInputAutocapitalization,
  lineLimit,
  listRowBackground,
  listRowInsets,
  listRowSeparator,
  multilineTextAlignment,
  onScrollPhaseChange,
  opacity,
  scrollPosition,
  scrollTargetLayout,
  submitLabel,
  id,
} from "@expo/ui/swift-ui/modifiers";
import type { ReactNode } from "react";
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Keyboard, Platform, View } from "react-native";
import type { TFunction } from "i18next";
import { iconSize, iconStroke, radius, useTheme, type ThemeColors } from "@/theme";
import {
  LayoutGrid,
  Sparkles,
  Star,
  type LucideIcon,
} from "lucide-react-native";
import { MobileAgentMark } from "@/components/MobileAgentMark";
import { ComposerSheet } from "./ComposerSheet";
import { ComposerNativeSection as Section } from "./ComposerNativeSection";
import { ComposerNativeRow } from "./ComposerNativeRow";
import { MobileModelIconMark, MobileProviderMark } from "./MobileProviderMark";
import { groupSourceFilters } from "./remoteSourceFilters";
import { modelPickerGroupLayout, pluginEngineRowDetails } from "./modelPickerGroupLayout";
import { mobileAgentLabel } from "./sessionAgentSwitch";
import type {
  UnifiedMobileGroup,
  UnifiedMobileModelGroupRow,
  UnifiedMobilePickerViewProps,
  UnifiedMobilePluginEngineRow,
  UnifiedMobileQuota,
  UnifiedMobileRow,
  UnifiedMobileSubTab,
} from "./UnifiedModelPickerSheet";
import { MODEL_GROUPS_FILTER_ID } from "./sourceRouteProviders";
import { PluginEngineMark } from "./PluginEngineMark";

type SourceFilter = UnifiedMobilePickerViewProps["filters"][number];

/** 来源栏一格的边长(点按范围 44)；里面那块底 40×40，选中时反色，图标和额度条都不挪位。 */
const SOURCE_TILE = 44;
const SOURCE_FILL = 40;
/** 页签上品牌标占的方块(与供应商标的盒子同大，字形本身 13)。 */
const SUB_TAB_MARK = 18;
/** 行高：一行字的模型行。带说明的行自己撑高。 */
const ROW_MIN_HEIGHT = 50;
/** 行首图标占的宽度：各行的名字从同一条线起。 */
const ROW_LEADING = 24;
const QUOTA_BAR_HEIGHT = 3;
/** 行尾那枚控件看得见的高度(点按范围仍是整行高)。 */
const ROW_END_CHIP = 30;

const RowLeading = memo(function RowLeading({ children }: { children: ReactNode }) {
  return (
    <RNHostView matchContents>
      <View
        pointerEvents="none"
        style={{ width: ROW_LEADING, height: ROW_LEADING, alignItems: "center", justifyContent: "center" }}
      >
        {children}
      </View>
    </RNHostView>
  );
});

/** 行内的小标(引擎、速度)：跟着旁边那行字的大小，不撑高这一行。 */
const InlineMark = memo(function InlineMark({ children, size }: { children: ReactNode; size: number }) {
  return (
    <RNHostView matchContents>
      <View pointerEvents="none" style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
        {children}
      </View>
    </RNHostView>
  );
});

/**
 * 与 Desktop 同一份 lucide 图形(DESIGN「Cross-platform action icons must match exactly」)：「全部」的格子、
 * 智能路由的星光、收藏的星用同名 lucide glyph；行内高频纯 UI 符号(箭头、对勾、滑杆、搜索、清除)走原生
 * SwiftUI SF Symbol，避免每行额外挂载多个 RNHostView matchContents。
 */
const Glyph = memo(function Glyph({ icon: Icon, size, color, filled = false, strokeWidth = iconStroke.regular }: {
  icon: LucideIcon;
  size: number;
  color: string;
  filled?: boolean;
  strokeWidth?: number;
}) {
  return (
    <InlineMark size={size}>
      <Icon color={color} size={size} strokeWidth={strokeWidth} fill={filled ? color : "none"} />
    </InlineMark>
  );
});

type ChromeSymbolName =
  | "checkmark"
  | "chevron.down"
  | "chevron.right"
  | "chevron.up"
  | "magnifyingglass"
  | "slider.horizontal.3"
  | "xmark";

const ChromeSymbol = memo(function ChromeSymbol({
  systemName,
  size,
  color,
}: {
  systemName: ChromeSymbolName;
  size: number;
  color: string;
}) {
  return <Image systemName={systemName} size={size} color={color} />;
});

/**
 * 额度条(原生画的)：真实的剩余比例，不设最小宽度(和 `ModelQuotaBar` 同口径)。30% 以下黄、10% 以下红，
 * 其余跟着所在位置的文字色(`fill`)。底槽用文字色压淡：面板是半透明玻璃，深色下底色随位置变，
 * 固定的描边色会在偏亮的地方看不见，只剩一个孤零零的色点。
 */
const QUOTA_TRACK_OPACITY = 0.28;
const QUOTA_CYCLE_OPACITY = 0.38;
const QuotaBar = memo(function QuotaBar({
  remaining,
  cycleRemaining,
  width,
  fill,
  track,
  warn,
  crit,
  testID,
}: {
  remaining: number;
  cycleRemaining?: number | null;
  width: number;
  fill: string;
  track: string;
  warn: string;
  crit: string;
  testID?: string;
}) {
  const now = Math.max(0, Math.min(100, remaining));
  const cycle =
    typeof cycleRemaining === "number" && Number.isFinite(cycleRemaining)
      ? Math.max(0, Math.min(100, cycleRemaining))
      : null;
  const showCycle = cycle !== null && cycle > now + 1;
  const level = quotaLevelFromRemaining(now);
  return (
    <ZStack alignment="leading" modifiers={[frame({ width, height: QUOTA_BAR_HEIGHT }), accessibilityHidden(true)]} testID={testID}>
      <Capsule modifiers={[foregroundStyle(track), opacity(QUOTA_TRACK_OPACITY), frame({ width, height: QUOTA_BAR_HEIGHT })]} />
      {showCycle ? (
        <Capsule
          modifiers={[
            foregroundStyle(fill),
            opacity(QUOTA_CYCLE_OPACITY),
            frame({ width: (width * cycle) / 100, height: QUOTA_BAR_HEIGHT }),
          ]}
        />
      ) : null}
      {now > 0 ? (
        <Capsule
          modifiers={[
            foregroundStyle(level === "crit" ? crit : level === "warn" ? warn : fill),
            frame({ width: (width * now) / 100, height: QUOTA_BAR_HEIGHT }),
          ]}
        />
      ) : null}
    </ZStack>
  );
});

/** 来源格的供应商 mark；另一台电脑上的供应商带远程标记(右上角一道波纹加一个点)。 */
const ProviderSourceMark = memo(function ProviderSourceMark({ filter, color }: { filter: SourceFilter; color: string }) {
  if (filter.pluginEngineMark) {
    return (
      <PluginEngineMark
        iconDataUrl={filter.pluginEngineMark.iconDataUrl}
        glyphColor={color}
        remote={filter.remote != null}
        routed={filter.pluginEngineMark.routed}
        size={iconSize.action}
      />
    );
  }
  return (
    <MobileProviderMark
      {...filter.providerMark}
      name={filter.providerMark?.name ?? filter.label}
      color={color}
      remote={filter.remote != null}
    />
  );
});

const ROW_INSETS = listRowInsets({ top: 0, bottom: 0, leading: 16, trailing: 6 });

const IosModelRow = memo(function IosModelRow({
  groupKey,
  row,
  mixed,
  showQuota,
  busy,
  testIDPrefix,
  rowQuick,
  onSelect,
  onOptions,
  colors,
  t,
}: {
  groupKey: string;
  row: UnifiedMobileRow;
  mixed: boolean;
  showQuota: boolean;
  busy: boolean;
  testIDPrefix: string;
  rowQuick?: UnifiedMobilePickerViewProps["rowQuick"];
  onSelect(row: UnifiedMobileRow): void;
  onOptions(row: UnifiedMobileRow): void;
  colors: ThemeColors;
  t: TFunction;
}) {
  const quick = rowQuick?.optionsOf(row) ?? null;
  const identity = subtitleWithoutEffort(row.subtitle, row.effortLabel);
  const origin = mixed
    ? [row.originLabel ?? row.providerMark.name, identity].filter(Boolean).join(" · ")
    : "";
  const quota = showQuota ? row.quotaLabel : null;
  const hasDetails = !!(origin || row.sourceUnavailableReason || quota);
  const parts = quick
    ? row.effortLabel
      ? { text: row.effortLabel, fast: row.config.fast }
      : { text: t(`models.options.speed.${quickSpeedOf(row.config.fast)}`) }
    : { text: row.effortLabel, fast: row.config.fast };
  const rowDisabled = busy || row.disabled;
  const testID = `${testIDPrefix}.model.${row.key}`;
  const accessibility = [
    row.entry.displayName,
    mobileAgentLabel(row.config.agent),
    row.subtitle,
    row.sourceUnavailableReason,
    row.quotaLabel,
  ].filter(Boolean).join(", ");
  const trailingContent = quick ? (
    <HStack
      spacing={8}
      modifiers={[
        frame({ minWidth: 44, minHeight: ROW_MIN_HEIGHT, alignment: "trailing" }),
        padding({ leading: 8, trailing: 10 }),
        contentShape(shapes.rectangle()),
      ]}
    >
      <HStack
        spacing={4}
        modifiers={[
          padding({ leading: 11, trailing: 9 }),
          frame({ height: ROW_END_CHIP }),
          background(colors.surfaceChip, shapes.capsule()),
        ]}
      >
        {parts.text ? (
          <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textPrimary), lineLimit(1)]}>
            {parts.text}
          </Text>
        ) : null}
        {parts.fast ? (
          <InlineMark size={iconSize.xs}>
            <ModelSpeedIcon mode={parts.fast} color={colors.textPrimary} size={iconSize.xs} />
          </InlineMark>
        ) : null}
        <ChromeSymbol systemName="chevron.down" size={iconSize.xs} color={colors.textTertiary} />
      </HStack>
    </HStack>
  ) : (
    <HStack
      spacing={8}
      modifiers={[
        frame({ minWidth: 44, minHeight: ROW_MIN_HEIGHT, alignment: "trailing" }),
        padding({ leading: 8, trailing: 10 }),
        contentShape(shapes.rectangle()),
      ]}
    >
      {parts.text ? (
        <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textSecondary), lineLimit(1)]}>
          {parts.text}
        </Text>
      ) : null}
      {parts.fast ? (
        <InlineMark size={iconSize.xs}>
          <ModelSpeedIcon mode={parts.fast} color={colors.textSecondary} size={iconSize.xs} />
        </InlineMark>
      ) : null}
      <HStack modifiers={[frame({ width: ROW_END_CHIP, height: ROW_END_CHIP }), background(colors.surfaceChip, shapes.circle())]}>
        <ChromeSymbol systemName="slider.horizontal.3" size={iconSize.md} color={colors.textSecondary} />
      </HStack>
    </HStack>
  );
  return (
    <HStack spacing={0} modifiers={[ROW_INSETS, id(`${groupKey}:${row.key}`)]}>
      <Button
        onPress={() => onSelect(row)}
        testID={testID}
        modifiers={[
          buttonStyle("plain"),
          disabled(rowDisabled),
          frame({ maxWidth: Infinity }),
          accessibilityLabel(accessibility),
          accessibilityAddTraits(row.selected ? ["isSelected"] : []),
        ]}
      >
        <HStack
          spacing={12}
          modifiers={[
            frame({ maxWidth: Infinity, minHeight: ROW_MIN_HEIGHT }),
            contentShape(shapes.rectangle()),
          ]}
        >
          <RowLeading>
            <MobileModelIconMark
              icon={row.entry.icon}
              {...row.providerMark}
              color={colors.textSecondary}
              remote={row.remoteDevice != null}
            />
          </RowLeading>
          <VStack alignment="leading" spacing={2} modifiers={[padding({ vertical: hasDetails ? 8 : 0 })]}>
            <HStack spacing={6}>
              <Text modifiers={[font({ textStyle: "body", weight: row.selected ? "semibold" : "regular" }), lineLimit(1)]}>
                {row.entry.displayName}
              </Text>
              <InlineMark size={iconSize.sm}>
                <MobileAgentMark agentKind={row.config.agent} color={colors.textTertiary} />
              </InlineMark>
              {row.costMarks ? (
                <Text modifiers={[font({ textStyle: "caption" }), foregroundStyle(colors.textTertiary)]}>{row.costMarks}</Text>
              ) : null}
            </HStack>
            {hasDetails ? (
              <VStack alignment="leading" spacing={2}>
                {origin ? (
                  <Text
                    modifiers={[
                      font({ textStyle: "caption" }),
                      foregroundStyle(colors.textSecondary),
                      lineLimit(1),
                      multilineTextAlignment("leading"),
                    ]}
                  >
                    {origin}
                  </Text>
                ) : null}
                {row.sourceUnavailableReason ? (
                  <Text
                    modifiers={[
                      font({ textStyle: "caption" }),
                      foregroundStyle(colors.textSecondary),
                      lineLimit(2),
                      multilineTextAlignment("leading"),
                    ]}
                  >
                    {row.sourceUnavailableReason}
                  </Text>
                ) : null}
                {quota ? (
                  <Text modifiers={[font({ textStyle: "caption" }), foregroundStyle(colors.textTertiary)]}>{quota}</Text>
                ) : null}
              </VStack>
            ) : null}
          </VStack>
          <Spacer />
          {row.selected ? (
            <ChromeSymbol systemName="checkmark" size={iconSize.md} color={colors.textPrimary} />
          ) : null}
        </HStack>
      </Button>
      {quick ? (
        <Menu
          testID={`${testID}.quick`}
          label={trailingContent}
          modifiers={[
            disabled(rowDisabled),
            accessibilityLabel([
              t("models.picker.configureAccessibility", { model: row.entry.displayName }),
              mobileAgentLabel(row.config.agent),
              row.effortLabel,
            ].filter(Boolean).join(", ")),
          ]}
        >
          {quick.efforts.length ? (
            <MenuSection title={t("models.options.reasoningEffort")}>
              <Picker
                label={t("models.options.reasoningEffort")}
                selection={row.config.effort}
                onSelectionChange={(effort: string) => {
                  if (quick.efforts.includes(effort)) rowQuick?.onChange(row, { ...row.config, effort });
                }}
                modifiers={[pickerStyle("inline")]}
                testID={`${testID}.quick.effort`}
              >
                {quick.efforts.map((effort) => (
                  <Text key={effort} modifiers={[tag(effort)]}>
                    {t(`models.options.effortLevels.${effort}`, { defaultValue: effort })}
                  </Text>
                ))}
              </Picker>
            </MenuSection>
          ) : null}
          {quick.speeds.length ? (
            <MenuSection title={t("models.options.speed.label")}>
              <Picker
                label={t("models.options.speed.label")}
                selection={quickSpeedOf(row.config.fast)}
                onSelectionChange={(speed: string) => {
                  const next = quick.speeds.find((item) => item === speed);
                  if (next) rowQuick?.onChange(row, { ...row.config, fast: quickSpeedFast(next) });
                }}
                modifiers={[pickerStyle("inline")]}
                testID={`${testID}.quick.speed`}
              >
                {quick.speeds.map((speed) => (
                  <Text key={speed} modifiers={[tag(speed)]}>
                    {t(`models.options.speed.${speed}`)}
                  </Text>
                ))}
              </Picker>
            </MenuSection>
          ) : null}
          <MenuSection>
            <Button
              label={t("models.unified.moreSettings")}
              onPress={() => onOptions(row)}
              testID={`${testID}.optionsButton`}
            />
          </MenuSection>
        </Menu>
      ) : (
        <Button
          onPress={() => onOptions(row)}
          testID={`${testID}.optionsButton`}
          modifiers={[
            buttonStyle("plain"),
            disabled(rowDisabled),
            accessibilityLabel(t("models.picker.configureAccessibility", { model: row.entry.displayName })),
          ]}
        >
          {trailingContent}
        </Button>
      )}
    </HStack>
  );
});

const IosModelGroupSection = memo(function IosModelGroupSection({
  group,
  filters,
  quotaExpanded,
  onToggleQuota,
  busy,
  testIDPrefix,
  rowQuick,
  onSelect,
  onOptions,
  colors,
  t,
}: {
  group: UnifiedMobileGroup;
  filters: UnifiedMobilePickerViewProps["filters"];
  quotaExpanded: boolean;
  onToggleQuota(groupKey: string): void;
  busy: boolean;
  testIDPrefix: string;
  rowQuick?: UnifiedMobilePickerViewProps["rowQuick"];
  onSelect(row: UnifiedMobileRow): void;
  onOptions(row: UnifiedMobileRow): void;
  colors: ThemeColors;
  t: TFunction;
}) {
  const { mixed, identity, quota, summary, showRowQuota, detailLines: memberLines, hasDetails } = useMemo(
    () => modelPickerGroupLayout(group, filters),
    [group, filters],
  );
  const headerText = (value: string, emphasized = false) => (
    <Text
      modifiers={[
        font({ textStyle: "footnote", weight: emphasized ? "medium" : "regular" }),
        foregroundStyle(emphasized ? colors.textSecondary : colors.textTertiary),
        lineLimit(1),
      ]}
    >
      {value}
    </Text>
  );
  const trailing = quota ? (
    <HStack spacing={5}>
      <HStack spacing={5}>
        {quota.sourceName ? headerText(quota.sourceName) : null}
        {typeof quota.remaining === "number" ? (
          <QuotaBar
            remaining={quota.remaining}
            cycleRemaining={quota.cycleRemaining ?? quota.mixed?.cycleRemaining}
            width={28}
            fill={colors.textSecondary}
            track={colors.textTertiary}
            warn={colors.quotaBarWarn}
            crit={colors.quotaBarCrit}
          />
        ) : null}
        {headerText(summary)}
        {quota.mixed?.expiringLeft !== undefined ? (
          <RNHostView matchContents>
            <QuotaLeftPie percent={quota.mixed.expiringLeft} testID={`${testIDPrefix}.group.${group.key}.quota.expiring`} />
          </RNHostView>
        ) : null}
        {quota.reset ? (
          <HStack spacing={3}>
            {headerText(`· ${quota.reset.remaining}%`)}
            {quota.resetParts?.[0] ? headerText(quota.resetParts[0]) : null}
            <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(quota.reset.level !== "normal" ? colors.quotaBarSpare : colors.textTertiary)]}>
              {quota.reset.time}
            </Text>
            {quota.resetParts?.[1] ? headerText(quota.resetParts[1]) : null}
          </HStack>
        ) : null}
      </HStack>
      {hasDetails ? (
        <ChromeSymbol systemName={quotaExpanded ? "chevron.up" : "chevron.down"} size={iconSize.xs} color={colors.textTertiary} />
      ) : null}
    </HStack>
  ) : null;
  const accessibility = quota
    ? [quota.sourceName, quota.summary ?? summary, quota.resetSoon ? t("models.unified.quotaResetSoon") : null, quota.resetDescription].filter(Boolean).join(" · ")
    : undefined;
  return (
    <Section
      title={group.title}
      header={
        <HStack spacing={6}>
          {headerText(group.title, true)}
          {identity ? headerText(`· ${identity}`) : null}
          <Spacer />
          {trailing && hasDetails ? (
            <Button
              onPress={() => onToggleQuota(group.key)}
              testID={`${testIDPrefix}.group.${group.key}.quota`}
              modifiers={[
                buttonStyle("plain"),
                accessibilityLabel(accessibility ?? group.title),
                accessibilityAddTraits(quotaExpanded ? ["isSelected"] : []),
              ]}
            >
              {trailing}
            </Button>
          ) : trailing ? (
            <HStack
              testID={`${testIDPrefix}.group.${group.key}.quota`}
              modifiers={accessibility ? [accessibilityElement("ignore"), accessibilityLabel(accessibility)] : []}
            >
              {trailing}
            </HStack>
          ) : null}
        </HStack>
      }
    >
      {hasDetails && quotaExpanded ? (
        <VStack
          key={`${group.key}:quota`}
          alignment="leading"
          spacing={6}
          modifiers={[listRowInsets({ top: 12, bottom: 12, leading: 20, trailing: 20 }), frame({ maxWidth: Infinity, alignment: "leading" })]}
          testID={`${testIDPrefix}.group.${group.key}.quotaDetails`}
        >
          {quota?.members?.length
            ? quota.members.map((member, index) => (
                <HStack key={index} spacing={8}>
                  <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textSecondary), lineLimit(1)]}>
                    {member.label}
                  </Text>
                  <Spacer />
                  {typeof member.remaining === "number" ? (
                    <QuotaBar
                      testID={`${testIDPrefix}.group.${group.key}.quota.member.${index}`}
                      remaining={member.remaining}
                      cycleRemaining={member.cycleRemaining}
                      width={44}
                      fill={colors.textSecondary}
                      track={colors.textTertiary}
                      warn={colors.quotaBarWarn}
                      crit={colors.quotaBarCrit}
                    />
                  ) : null}
                </HStack>
              ))
            : null}
          {memberLines.map((line, index) => (
            <Text key={index} modifiers={[font({ textStyle: "footnote" }), foregroundStyle(quota?.members?.length ? colors.textTertiary : colors.textSecondary)]}>
              {line}
            </Text>
          ))}
        </VStack>
      ) : null}
      {group.rows.map((row) => (
        <IosModelRow
          key={row.key}
          groupKey={group.key}
          row={row}
          mixed={mixed}
          showQuota={showRowQuota}
          busy={busy}
          testIDPrefix={testIDPrefix}
          rowQuick={rowQuick}
          onSelect={onSelect}
          onOptions={onOptions}
          colors={colors}
          t={t}
        />
      ))}
    </Section>
  );
});

export const UnifiedModelPickerView = memo(function UnifiedModelPickerView(p: UnifiedMobilePickerViewProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const [page, setPage] = useState<"harness" | null>(null);
  const [pendingFast, setPendingFast] = useState<boolean | "ultrafast" | null>(null);
  const [pendingAgent, setPendingAgent] = useState<UnifiedMobilePickerViewProps["options"] extends { agents: readonly (infer A)[] } | undefined ? A | null : null>(null);
  /** 哪一组的额度明细展开着(分组 key)；换来源、搜索时收起。 */
  const [quotaOpen, setQuotaOpen] = useState<string | null>(null);
  useEffect(() => {
    setPage(null);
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
    setQuotaOpen(null);
  }, [p.visible, p.filter, p.query]);
  /** 打开以后用户自己换过来源、页签或搜过没有。没换过才滚到选中的那一行；换过以后每个视图都从头看。 */
  const [navigated, setNavigated] = useState(false);
  useEffect(() => {
    setNavigated(false);
  }, [p.visible]);
  const search = useNativeState(p.query);
  useEffect(() => {
    if (search.get() !== p.query) search.set(p.query);
  }, [p.query, search]);
  const options = p.options;
  const pluginOptions = p.pluginEngineOptions;
  const isFavorite = options?.isFavorite ?? !!options?.row.favorite;
  const config = options?.row.config;
  const displayedAgent = config ? (pendingAgent ?? config.agent) : undefined;
  const displayedFast = config ? (pendingFast ?? config.fast) : false;
  const searching = !!p.query.trim();
  const rootActive = !options && !pluginOptions && !page;
  const wasVisibleRef = useRef(p.visible);
  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = p.visible;
    // 仅在面板可见且进入详情页，或从可见切回隐藏时收起键盘；
    // 隐藏态挂载（如异步能力就绪后挂载的 worker picker）不得误收起输入区键盘。
    if ((p.visible && !rootActive) || (wasVisible && !p.visible)) {
      Keyboard.dismiss();
    }
  }, [rootActive, p.visible]);
  const favoritesGroup = useMemo(
    () => p.groups.find((group) => group.key === "favorites"),
    [p.groups],
  );
  const otherGroups = useMemo(
    () => p.groups.filter((group) => group.key !== "favorites"),
    [p.groups],
  );
  const level = useCallback(
    (value: string) => t(`models.options.effortLevels.${value}`, { defaultValue: value }),
    [t],
  );
  /** 行里的说明字。身份、来源这类一行写完；「为什么用不了」这类要读完的话给两行。 */
  const secondary = (value: string, key?: string, lines = 1) => (
    <Text
      key={key}
      modifiers={[
        font({ textStyle: "caption" }),
        foregroundStyle(colors.textSecondary),
        lineLimit(lines),
        multilineTextAlignment("leading"),
      ]}
    >
      {value}
    </Text>
  );
  const quotaBar = (remaining: number, width: number, testID?: string, inverted = false, cycleRemaining?: number | null) => (
    <QuotaBar
      testID={testID}
      remaining={remaining}
      cycleRemaining={cycleRemaining}
      width={width}
      fill={inverted ? colors.ctaText : colors.textSecondary}
      track={inverted ? colors.ctaText : colors.textTertiary}
      warn={colors.quotaBarWarn}
      crit={colors.quotaBarCrit}
    />
  );

  // ── 顶上固定的三层：搜索框、来源栏、页签 ───────────────────────────────────────────────
  // 搜索跨所有来源：有搜索词时来源栏停在「全部」上；这时点某一格 = 不搜了，去看那个来源。
  const activeFilter = searching ? "all" : p.filter;
  const railPosition = useNativeState<string | null>(activeFilter);
  useEffect(() => {
    if (!p.visible) return;
    if (railPosition.get() !== activeFilter) railPosition.set(activeFilter);
  }, [p.visible, activeFilter, railPosition]);
  const sources = useMemo(() => groupSourceFilters(p.filters), [p.filters]);
  const sourceIcon = (item: SourceFilter, ink: string) =>
    item.id === "all" ? (
      <Glyph icon={LayoutGrid} size={iconSize.lg} color={ink} />
    ) : item.id === MODEL_GROUPS_FILTER_ID ? (
      <Glyph icon={Sparkles} size={iconSize.lg} color={ink} />
    ) : (
      <InlineMark size={iconSize.action}>
        <ProviderSourceMark filter={item} color={ink} />
      </InlineMark>
    );
  const sourceTile = (item: SourceFilter) => {
    const selected = activeFilter === item.id;
    const remaining = item.quota?.remaining;
    return (
      <Button
        key={item.id}
        onPress={() => {
          setNavigated(true);
          if (searching) {
            search.set("");
            p.onQuery("");
          }
          p.onFilter(item.id);
        }}
        testID={`${p.testID}.source.${item.id}`}
        modifiers={[
          id(item.id),
          buttonStyle("plain"),
          accessibilityLabel([item.label, item.quota?.summary ?? item.quota?.label.split("\n")[0], item.sourceUnavailableReason].filter(Boolean).join(", ")),
          accessibilityAddTraits(selected ? ["isSelected"] : []),
        ]}
      >
        {/* 图标永远在格子正中；额度条贴在格子下沿，选中只反色不出名字、不挪位置。 */}
        <HStack modifiers={[frame({ width: SOURCE_TILE, height: SOURCE_TILE }), contentShape(shapes.rectangle())]}>
          <ZStack
            alignment="bottom"
            modifiers={[
              frame({ width: SOURCE_FILL, height: SOURCE_FILL }),
              ...(selected
                ? [background(colors.cta, shapes.roundedRectangle({ cornerRadius: radius.container, roundedCornerStyle: "continuous" }))]
                : []),
            ]}
          >
            <HStack modifiers={[frame({ width: SOURCE_FILL, height: SOURCE_FILL })]}>
              {sourceIcon(item, selected ? colors.ctaText : colors.textPrimary)}
            </HStack>
            {typeof remaining === "number" ? (
              <HStack modifiers={[padding({ bottom: 4 })]}>
                {quotaBar(
                  remaining,
                  20,
                  `${p.testID}.source.${item.id}.quota`,
                  selected,
                  item.quota?.cycleRemaining ?? item.quota?.mixed?.cycleRemaining,
                )}
              </HStack>
            ) : null}
          </ZStack>
        </HStack>
      </Button>
    );
  };
  const sourceRail = (
    <ScrollView
      axes="horizontal"
      showsIndicators={false}
      modifiers={[scrollPosition(railPosition, { anchor: "center" })]}
    >
      <HStack spacing={2} modifiers={[padding({ horizontal: 14 }), frame({ height: SOURCE_TILE }), scrollTargetLayout()]}>
        {[...sources.pinned, ...sources.routes, ...sources.local].map(sourceTile)}
        {/* 其他电脑的来源：每台电脑一小段，段首写电脑名。 */}
        {sources.devices.map((device) => (
          <Fragment key={device.deviceId}>
            <Divider modifiers={[frame({ height: 20 }), padding({ horizontal: 8 })]} />
            <Text
              modifiers={[
                font({ textStyle: "caption2" }),
                foregroundStyle(colors.textTertiary),
                lineLimit(1),
                frame({ maxWidth: 88 }),
                padding({ trailing: 4 }),
              ]}
            >
              {device.name}
            </Text>
            {device.filters.map(sourceTile)}
          </Fragment>
        ))}
      </HStack>
    </ScrollView>
  );
  /** 页签名字前的图标(与 Desktop 同一套)：格子、星、星光，或 App 里的品牌标。 */
  const subTabIcon = (tab: UnifiedMobileSubTab, ink: string, active: boolean) =>
    tab.symbol === "all" ? (
      <Glyph icon={LayoutGrid} size={iconSize.sm} color={ink} />
    ) : tab.symbol === "favorites" ? (
      <Glyph icon={Star} size={iconSize.sm} color={ink} filled={active} />
    ) : tab.symbol === "routes" ? (
      <Glyph icon={Sparkles} size={iconSize.sm} color={ink} />
    ) : tab.pluginEngineMark ? (
      <InlineMark size={SUB_TAB_MARK}>
        <PluginEngineMark
          iconDataUrl={tab.pluginEngineMark.iconDataUrl}
          glyphColor={ink}
          routed={tab.pluginEngineMark.routed}
          size={iconSize.sm}
        />
      </InlineMark>
    ) : tab.providerMark ? (
      <InlineMark size={SUB_TAB_MARK}>
        <MobileProviderMark {...tab.providerMark} color={ink} />
      </InlineMark>
    ) : null;
  const subTabs = p.subTabs && !searching ? (
    <ScrollView axes="horizontal" showsIndicators={false}>
      <HStack spacing={2} modifiers={[padding({ horizontal: 14 }), frame({ height: 36 })]}>
        {p.subTabs.tabs.map((tab) => {
          const active = tab.key === p.subTabs?.active;
          const ink = active ? colors.textPrimary : colors.textSecondary;
          const icon = subTabIcon(tab, ink, active);
          return (
            <Button
              key={tab.key}
              onPress={() => {
                setNavigated(true);
                p.subTabs?.onSelect(tab.key);
              }}
              testID={`${p.testID}.subTabs.${tab.key}`}
              modifiers={[
                buttonStyle("plain"),
                disabled(p.busy),
                accessibilityLabel(tab.label),
                accessibilityAddTraits(active ? ["isSelected"] : []),
              ]}
            >
              <HStack
                spacing={5}
                modifiers={[
                  padding({ leading: icon ? 9 : 12, trailing: 12 }),
                  frame({ height: 30 }),
                  ...(active ? [background(colors.surfaceChip, shapes.capsule())] : []),
                  contentShape(shapes.capsule()),
                ]}
              >
                {icon}
                <Text
                  modifiers={[
                    font({ textStyle: "footnote", weight: active ? "semibold" : "regular" }),
                    foregroundStyle(ink),
                    lineLimit(1),
                  ]}
                >
                  {tab.label}
                </Text>
              </HStack>
            </Button>
          );
        })}
      </HStack>
    </ScrollView>
  ) : null;
  const listHeader = (
    <VStack spacing={8} modifiers={[padding({ top: p.onBack ? 0 : 22, bottom: 6 })]}>
      <HStack
        spacing={8}
        modifiers={[
          padding({ leading: 12, trailing: 4 }),
          frame({ height: 40 }),
          background(colors.surfaceChip, shapes.roundedRectangle({ cornerRadius: radius.container, roundedCornerStyle: "continuous" })),
          padding({ horizontal: 16 }),
        ]}
      >
        <ChromeSymbol systemName="magnifyingglass" size={iconSize.md} color={colors.textTertiary} />
        <TextField
          text={search}
          onTextChange={(value) => {
            if (value !== p.query) setNavigated(true);
            p.onQuery(value);
          }}
          placeholder={t("models.picker.searchPlaceholder")}
          modifiers={[
            frame({ maxWidth: Infinity, minHeight: 40 }),
            autocorrectionDisabled(),
            textInputAutocapitalization("never"),
            submitLabel("search"),
          ]}
          testID={`${p.testID}.search`}
        />
        {p.query ? (
          <Button
            onPress={() => {
              search.set("");
              p.onQuery("");
            }}
            testID={`${p.testID}.search.clear`}
            modifiers={[buttonStyle("plain"), accessibilityLabel(t("devices.detail.search.clearA11y"))]}
          >
            <HStack modifiers={[frame({ width: 40, height: 40 }), contentShape(shapes.rectangle())]}>
              <ChromeSymbol systemName="xmark" size={iconSize.md} color={colors.textTertiary} />
            </HStack>
          </Button>
        ) : (
          <Spacer modifiers={[frame({ width: 8 })]} />
        )}
      </HStack>
      {sourceRail}
      {subTabs}
    </VStack>
  );

  // ── 行 ─────────────────────────────────────────────────────────────────────────
  const rowInsets = listRowInsets({ top: 0, bottom: 0, leading: 16, trailing: 6 });
  /**
   * 行尾那一枚控件。能就地调的行(`menu`)是一枚浅色胶囊，只写档位(开了快速再跟一个速度标)和一个向下的小箭头，点开是系统菜单；
   * 只能进详情页的行(`detail`)是同一种底、同一个高度的一枚圆，档位(有的话)写在它左边，不进圆里。
   * 引擎小标不在这里，跟在模型名字后面：一串「引擎 · 档位 · 箭头 · 对勾」挤在行尾很乱。
   */
  const speedMark = (fast: boolean | "ultrafast", color: string) => (
    <InlineMark size={iconSize.xs}>
      <ModelSpeedIcon mode={fast} color={color} size={iconSize.xs} />
    </InlineMark>
  );
  /** 行尾的一枚圆：和胶囊同底同高，里面一个小图标。 */
  const chipIcon = (icon: LucideIcon, color: string, filled = false) => (
    <HStack modifiers={[frame({ width: ROW_END_CHIP, height: ROW_END_CHIP }), background(colors.surfaceChip, shapes.circle())]}>
      <Glyph icon={icon} size={iconSize.md} color={color} filled={filled} />
    </HStack>
  );
  const chipSymbol = (systemName: ChromeSymbolName, color: string) => (
    <HStack modifiers={[frame({ width: ROW_END_CHIP, height: ROW_END_CHIP }), background(colors.surfaceChip, shapes.circle())]}>
      <ChromeSymbol systemName={systemName} size={iconSize.md} color={color} />
    </HStack>
  );
  const trailingChip = (parts: { text?: string; fast?: boolean | "ultrafast" }, kind: "menu" | "detail") => (
    <HStack
      spacing={8}
      modifiers={[
        frame({ minWidth: 44, minHeight: ROW_MIN_HEIGHT, alignment: "trailing" }),
        padding({ leading: 8, trailing: 10 }),
        contentShape(shapes.rectangle()),
      ]}
    >
      {kind === "menu" ? (
        <HStack
          spacing={4}
          modifiers={[
            padding({ leading: 11, trailing: 9 }),
            frame({ height: ROW_END_CHIP }),
            background(colors.surfaceChip, shapes.capsule()),
          ]}
        >
          {parts.text ? (
            <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textPrimary), lineLimit(1)]}>
              {parts.text}
            </Text>
          ) : null}
          {parts.fast ? speedMark(parts.fast, colors.textPrimary) : null}
          <ChromeSymbol systemName="chevron.down" size={iconSize.xs} color={colors.textTertiary} />
        </HStack>
      ) : (
        <>
          {parts.text ? (
            <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textSecondary), lineLimit(1)]}>
              {parts.text}
            </Text>
          ) : null}
          {parts.fast ? speedMark(parts.fast, colors.textSecondary) : null}
          {/* 进详情页 = Desktop 行尾的「自定义」按钮，同一个滑杆图形。 */}
          {chipSymbol("slider.horizontal.3", colors.textSecondary)}
        </>
      )}
    </HStack>
  );
  /** 一行的主体：图标、名字(选中的加粗)、可有可无的说明；点它 = 选这一行。行尾控件另给，不跟着这一下点按。 */
  const pickerRow = (row: {
    key: string;
    scrollId?: string;
    leading?: ReactNode;
    title: string;
    titleAccessory?: ReactNode;
    details?: ReactNode;
    accessibility: string;
    selected: boolean;
    disabled: boolean;
    onPress(): void;
    trailing?: ReactNode;
    testID: string;
  }) => (
    <HStack key={row.key} spacing={0} modifiers={[rowInsets, ...(row.scrollId ? [id(row.scrollId)] : [])]}>
      <Button
        onPress={row.onPress}
        testID={row.testID}
        modifiers={[
          buttonStyle("plain"),
          disabled(row.disabled),
          frame({ maxWidth: Infinity }),
          accessibilityLabel(row.accessibility),
          accessibilityAddTraits(row.selected ? ["isSelected"] : []),
        ]}
      >
        <HStack
          spacing={12}
          modifiers={[
            frame({ maxWidth: Infinity, minHeight: ROW_MIN_HEIGHT }),
            contentShape(shapes.rectangle()),
          ]}
        >
          {row.leading}
          <VStack alignment="leading" spacing={2} modifiers={[padding({ vertical: row.details ? 8 : 0 })]}>
            <HStack spacing={6}>
              <Text modifiers={[font({ textStyle: "body", weight: row.selected ? "semibold" : "regular" }), lineLimit(1)]}>
                {row.title}
              </Text>
              {row.titleAccessory}
            </HStack>
            {row.details}
          </VStack>
          <Spacer />
          {row.selected ? (
            <ChromeSymbol systemName="checkmark" size={iconSize.md} color={colors.textPrimary} />
          ) : null}
        </HStack>
      </Button>
      {row.trailing ?? <Spacer modifiers={[frame({ width: 10 })]} />}
    </HStack>
  );
  const moreSettingsItem = (onPress: () => void, testID: string) => (
    // 系统菜单画不了 lucide 图形，不拿 SF Symbol 顶替：只写字(Desktop 的菜单项也只有字)。
    <Button
      label={t("models.unified.moreSettings")}
      onPress={onPress}
      testID={testID}
    />
  );
  const renderPluginEngineRow = (groupKey: string, row: UnifiedMobilePluginEngineRow, mixed = false) => {
    const onPluginOptions = !row.disabled ? p.pluginEngines?.onOptions : undefined;
    // 行尾就地调：插件引擎的模型只有强度；至少两档、不是收藏那一行才给。
    const onQuickEffort = !row.disabled && !row.favorite && row.efforts.length >= 2 ? p.pluginEngines?.onQuickEffort : undefined;
    const details = pluginEngineRowDetails(row, mixed);
    const testID = `${p.testID}.pluginEngine.${row.key}`;
    const parts = { text: row.effortLabel };
    return pickerRow({
      key: row.key,
      scrollId: `${groupKey}:${row.key}`,
      testID,
      title: row.title,
      details: details || row.quotaLabel || row.notice ? (
        <VStack alignment="leading" spacing={2}>
          {details ? secondary(details) : null}
          {row.quotaLabel ? (
            <Text modifiers={[font({ textStyle: "caption" }), foregroundStyle(colors.textTertiary)]}>{row.quotaLabel}</Text>
          ) : null}
          {row.notice ? secondary(row.notice, undefined, 2) : null}
        </VStack>
      ) : undefined,
      accessibility: [row.title, row.remoteDevice?.name, row.effortLabel, row.subtitle, row.quotaLabel, row.notice].filter(Boolean).join(", "),
      leading: (
        <RowLeading>
          <PluginEngineMark iconDataUrl={row.iconDataUrl} remote={row.remoteDevice != null} routed={row.routed} size={iconSize.action} />
        </RowLeading>
      ),
      selected: row.selected,
      disabled: p.busy || row.disabled,
      onPress: () => p.pluginEngines?.onSelect(row),
      trailing: onQuickEffort ? (
        <Menu
          testID={`${testID}.quick`}
          label={trailingChip(parts, "menu")}
          modifiers={[
            disabled(p.busy),
            accessibilityLabel(`${t("models.options.reasoningEffortAccessibility", { label: row.effortLabel })}, ${row.title}`),
          ]}
        >
          <MenuSection title={t("models.options.reasoningEffort")}>
            <Picker
              label={t("models.options.reasoningEffort")}
              selection={row.effort ?? row.efforts[0]!}
              onSelectionChange={(effort: string) => {
                const next = row.efforts.find((item) => item === effort);
                if (next) onQuickEffort(row, next);
              }}
              modifiers={[pickerStyle("inline")]}
              testID={`${testID}.quick.effort`}
            >
              {row.efforts.map((effort) => (
                <Text key={effort} modifiers={[tag(effort)]}>
                  {level(effort)}
                </Text>
              ))}
            </Picker>
          </MenuSection>
          {onPluginOptions ? (
            <MenuSection>{moreSettingsItem(() => onPluginOptions(row), `${testID}.optionsButton`)}</MenuSection>
          ) : null}
        </Menu>
      ) : onPluginOptions ? (
        <Button
          onPress={() => onPluginOptions(row)}
          testID={`${testID}.optionsButton`}
          modifiers={[
            buttonStyle("plain"),
            disabled(p.busy),
            accessibilityLabel(t("models.picker.configureAccessibility", { model: row.title })),
          ]}
        >
          {trailingChip(parts, "detail")}
        </Button>
      ) : row.effortLabel ? (
        <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textSecondary), padding({ leading: 8, trailing: 16 })]}>
          {row.effortLabel}
        </Text>
      ) : undefined,
    });
  };
  /**
   * 自己排的智能路由。行尾的强度胶囊写一个具体档位(不写「自定义」)：正在用的那条写这个任务的档，就地调；
   * 没选中的写路由默认档，挑一档 = 选中它并只给这个任务定这一档。每条都能收藏(收在行尾菜单里，或单独一颗星)。
   */
  const renderModelGroupRow = (groupKey: string, row: UnifiedMobileModelGroupRow, inFavorites = false) => {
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
          selection: quickEffort.effort || (quickEffort.customOption ? "__custom__" : quickEffort.efforts[0]!),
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
            selection: row.followRouteLabel ? "__custom__" : row.effort!,
            recommended: row.effort,
            hint: rowEffort.hint,
            followLabel: row.followRouteLabel,
            onFollow: () => rowEffort.onPick(row.id, null),
            onChange: (effort: string) => rowEffort.onPick(row.id, effort),
          }
        : null;
    const onToggleFav = p.modelGroups?.onToggleFavorite;
    const favoriteLabel = t(row.favorited ? "models.unified.removeFavorite" : "models.unified.addFavorite");
    const testID = inFavorites ? `${p.testID}.favorite.modelGroup.${row.id}` : `${p.testID}.modelGroup.${row.id}`;
    return pickerRow({
      key: `${groupKey}:${row.id}`,
      scrollId: `${groupKey}:${row.id}`,
      testID,
      title: row.title,
      details: row.subtitle ? secondary(row.subtitle) : undefined,
      accessibility: [row.title, row.subtitle, effortMenu?.label].filter(Boolean).join(", "),
      leading: (
        <RowLeading>
          <Sparkles color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.regular} />
        </RowLeading>
      ),
      selected: row.selected,
      disabled: p.busy,
      onPress: () => p.modelGroups?.onSelect(row.id),
      trailing: effortMenu ? (
        <Menu
          testID={`${p.testID}.modelGroup.${row.id}.quick`}
          label={trailingChip({ text: effortMenu.label }, "menu")}
          modifiers={[
            disabled(p.busy),
            accessibilityLabel(`${t("models.options.reasoningEffortAccessibility", { label: effortMenu.label })}, ${row.title}`),
          ]}
        >
          <MenuSection
            title={effortMenu.hint
              ? `${t("models.options.reasoningEffort")} · ${effortMenu.hint}`
              : t("models.options.reasoningEffort")}
          >
            <Picker
              label={t("models.options.reasoningEffort")}
              selection={effortMenu.selection}
              onSelectionChange={(effort: string) => {
                if (effort === "__custom__") {
                  effortMenu.onFollow();
                  return;
                }
                if (effortMenu.efforts.includes(effort)) effortMenu.onChange(effort);
              }}
              modifiers={[pickerStyle("inline")]}
              testID={`${p.testID}.modelGroup.${row.id}.quick.effort`}
            >
              {effortMenu.followLabel ? (
                <Text key="__custom__" modifiers={[tag("__custom__")]}>
                  {effortMenu.followLabel}
                </Text>
              ) : null}
              {effortMenu.efforts.map((effort) => (
                <Text key={effort} modifiers={[tag(effort)]}>
                  {effort === effortMenu.recommended
                    ? `${level(effort)} · ${t("models.modelGroups.picker.routeDefault")}`
                    : level(effort)}
                </Text>
              ))}
            </Picker>
          </MenuSection>
          {onToggleFav ? (
            <MenuSection>
              <Button
                label={favoriteLabel}
                onPress={() => onToggleFav(row.id)}
                testID={`${p.testID}.modelGroup.${row.id}.quick.favorite`}
              />
            </MenuSection>
          ) : null}
        </Menu>
      ) : onToggleFav ? (
        <Button
          onPress={() => onToggleFav(row.id)}
          testID={`${p.testID}.modelGroup.${row.id}.favorite`}
          modifiers={[buttonStyle("plain"), disabled(p.busy), accessibilityLabel(favoriteLabel)]}
        >
          <HStack
            modifiers={[
              frame({ minWidth: 44, minHeight: ROW_MIN_HEIGHT, alignment: "trailing" }),
              padding({ leading: 8, trailing: 10 }),
              contentShape(shapes.rectangle()),
            ]}
          >
            {chipIcon(Star, row.favorited ? colors.textPrimary : colors.textSecondary, row.favorited)}
          </HStack>
        </Button>
      ) : undefined,
    });
  };

  // ── 分组 ────────────────────────────────────────────────────────────────────────
  const headerText = (value: string, emphasized = false) => (
    <Text
      modifiers={[
        font({ textStyle: "footnote", weight: emphasized ? "medium" : "regular" }),
        foregroundStyle(emphasized ? colors.textSecondary : colors.textTertiary),
        lineLimit(1),
      ]}
    >
      {value}
    </Text>
  );
  const resetTone = (tone: "normal" | "warn" | "crit" | undefined) =>
    tone === "crit" ? colors.quotaBarCrit : tone === "warn" ? colors.quotaBarWarn : colors.textTertiary;
  /** 分组标题：左边来源名(账号跟在后面)，右边这一来源的额度；有账号明细时右边是个按钮，点开就地展开。 */
  const groupHeader = (group: { key: string; title: string }, extra: { identity?: string; trailing?: ReactNode; details?: boolean; accessibility?: string }) => {
    const open = quotaOpen === group.key;
    const trailing = extra.trailing ? (
      <HStack spacing={5}>
        {extra.trailing}
        {extra.details ? (
          <ChromeSymbol systemName={open ? "chevron.up" : "chevron.down"} size={iconSize.xs} color={colors.textTertiary} />
        ) : null}
      </HStack>
    ) : null;
    return (
      <HStack spacing={6}>
        {headerText(group.title, true)}
        {extra.identity ? headerText(extra.identity) : null}
        <Spacer />
        {trailing && extra.details ? (
          <Button
            onPress={() => setQuotaOpen(open ? null : group.key)}
            testID={`${p.testID}.group.${group.key}.quota`}
            modifiers={[
              buttonStyle("plain"),
              accessibilityLabel(extra.accessibility ?? group.title),
              accessibilityAddTraits(open ? ["isSelected"] : []),
            ]}
          >
            {trailing}
          </Button>
        ) : trailing ? (
          <HStack
            testID={`${p.testID}.group.${group.key}.quota`}
            modifiers={extra.accessibility ? [accessibilityElement("ignore"), accessibilityLabel(extra.accessibility)] : []}
          >
            {trailing}
          </HStack>
        ) : null}
      </HStack>
    );
  };
  const quotaDetailRow = (key: string, lines: string[], members?: UnifiedMobileQuota["members"]) => (
    <VStack
      key={`${key}:quota`}
      alignment="leading"
      spacing={6}
      // 左边和分组标题的字对齐：它是标题上那个额度的展开。
      modifiers={[listRowInsets({ top: 12, bottom: 12, leading: 20, trailing: 20 }), frame({ maxWidth: Infinity, alignment: "leading" })]}
      testID={`${p.testID}.group.${key}.quotaDetails`}
    >
      {members?.length
        ? members.map((member, index) => (
            <HStack key={index} spacing={8}>
              <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textSecondary), lineLimit(1)]}>
                {member.label}
              </Text>
              <Spacer />
              {typeof member.remaining === "number"
                ? quotaBar(member.remaining, 44, `${p.testID}.group.${key}.quota.member.${index}`, false, member.cycleRemaining)
                : null}
            </HStack>
          ))
        : null}
      {lines.map((line, index) => (
        <Text key={index} modifiers={[font({ textStyle: "footnote" }), foregroundStyle(members?.length ? colors.textTertiary : colors.textSecondary)]}>
          {line}
        </Text>
      ))}
    </VStack>
  );
  const toggleQuotaOpen = useCallback((groupKey: string) => {
    setQuotaOpen((current) => (current === groupKey ? null : groupKey));
  }, []);
  const renderModelGroup = (group: UnifiedMobileGroup) => {
    if (!group.items) {
      return (
        <IosModelGroupSection
          key={group.key}
          group={group}
          filters={p.filters}
          quotaExpanded={quotaOpen === group.key}
          onToggleQuota={toggleQuotaOpen}
          busy={p.busy}
          testIDPrefix={p.testID}
          rowQuick={p.rowQuick}
          onSelect={p.onSelect}
          onOptions={p.onOptions}
          colors={colors}
          t={t}
        />
      );
    }
    const items = group.items;
    // 哪些话提到标题上写一次、哪些留在每一行里：两端共用一套摆法(modelPickerGroupLayout)。
    const { mixed, identity, quota, summary, showRowQuota, detailLines: memberLines, hasDetails } = modelPickerGroupLayout(group, p.filters);
    return (
      <Section
        key={group.key}
        title={group.title}
        header={groupHeader(group, {
          identity: identity ? `· ${identity}` : undefined,
          details: hasDetails,
          accessibility: quota
            ? [quota.sourceName, quota.summary ?? summary, quota.resetSoon ? t("models.unified.quotaResetSoon") : null, quota.resetDescription].filter(Boolean).join(" · ")
            : undefined,
          trailing: quota ? (
            <HStack spacing={5}>
              {quota.sourceName ? headerText(quota.sourceName) : null}
              {typeof quota.remaining === "number"
                ? quotaBar(quota.remaining, 28, undefined, false, quota.cycleRemaining ?? quota.mixed?.cycleRemaining)
                : null}
              {headerText(summary)}
              {quota.mixed?.expiringLeft !== undefined ? (
                <RNHostView matchContents>
                  <QuotaLeftPie percent={quota.mixed.expiringLeft} testID={`${p.testID}.group.${group.key}.quota.expiring`} />
                </RNHostView>
              ) : null}
              {quota.reset ? (
                <HStack spacing={3}>
                  {headerText(`· ${quota.reset.remaining}%`)}
                  {quota.resetParts?.[0] ? headerText(quota.resetParts[0]) : null}
                  <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(quota.reset.level !== "normal" ? colors.quotaBarSpare : colors.textTertiary)]}>
                    {quota.reset.time}
                  </Text>
                  {quota.resetParts?.[1] ? headerText(quota.resetParts[1]) : null}
                </HStack>
              ) : null}
            </HStack>
          ) : undefined,
        })}
      >
        {hasDetails && quotaOpen === group.key ? quotaDetailRow(group.key, memberLines, quota?.members) : null}
        {items.map((item) =>
          item.kind === "pluginEngine"
            ? renderPluginEngineRow(group.key, item.row, true)
            : item.kind === "modelGroup"
              ? renderModelGroupRow(group.key, item.row, true)
              : (
                <IosModelRow
                  key={item.row.key}
                  groupKey={group.key}
                  row={item.row}
                  mixed={mixed}
                  showQuota={showRowQuota}
                  busy={p.busy}
                  testIDPrefix={p.testID}
                  rowQuick={p.rowQuick}
                  onSelect={p.onSelect}
                  onOptions={p.onOptions}
                  colors={colors}
                  t={t}
                />
              ),
        )}
      </Section>
    );
  };
  const plainRow = [listRowBackground("transparent"), listRowSeparator("hidden"), listRowInsets({ top: 0, bottom: 0, leading: 4, trailing: 4 })];
  const listContent = (
    <>
      {p.error ? (
        <Section>
          <NativeErrorNotice message={p.error} />
        </Section>
      ) : null}
      {p.warningNotice ? (
        <Section>
          <Text
            modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.errorText)]}
            testID={`${p.testID}.warningNotice`}
          >
            {p.warningNotice}
          </Text>
        </Section>
      ) : null}
      {p.fallbackOption ? (
        <Section>
          {pickerRow({
            key: "fallback",
            testID: `${p.testID}.fallbackOption`,
            title: p.fallbackOption.title,
            details: p.fallbackOption.subtitle ? secondary(p.fallbackOption.subtitle) : undefined,
            accessibility: [p.fallbackOption.title, p.fallbackOption.subtitle].filter(Boolean).join(", "),
            selected: p.fallbackOption.selected,
            disabled: p.busy,
            onPress: p.fallbackOption.onSelect,
          })}
        </Section>
      ) : null}
      {favoritesGroup ? renderModelGroup(favoritesGroup) : null}
      {/* 智能路由持续托管(存在时置顶在路由区，可一键解除但保留当前模型)。 */}
      {p.modelGroups?.managedMeta ? (
        <Section>
          {pickerRow({
            key: "model-group-managed",
            testID: `${p.testID}.modelGroupDetach`,
            title: t("models.modelGroups.picker.managedBy", { name: p.modelGroups.managedMeta.routeName }),
            details: p.modelGroups.onDetach ? secondary(t("models.modelGroups.picker.detach")) : undefined,
            accessibility: t("models.modelGroups.picker.managedBy", { name: p.modelGroups.managedMeta.routeName }),
            leading: (
              <RowLeading>
                <Sparkles color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.regular} />
              </RowLeading>
            ),
            selected: false,
            disabled: p.busy || !p.modelGroups.onDetach,
            onPress: () => p.modelGroups?.onDetach?.(),
          })}
        </Section>
      ) : null}
      {/* 自己排的路由(被控电脑上的)：一段，列在收藏之后、插件引擎与内置模型之前；点了由被控电脑按路由的规则选来源。 */}
      {p.modelGroups && (p.modelGroups.rows.length || p.modelGroups.unsupportedNotice) ? (
        <Section
          title={p.modelGroups.title}
          header={p.modelGroups.title ? groupHeader({ key: "model-group", title: p.modelGroups.title }, {}) : undefined}
        >
          {p.modelGroups.unsupportedNotice ? (
            <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textSecondary)]}>
              {p.modelGroups.unsupportedNotice}
            </Text>
          ) : null}
          {p.modelGroups.rows.map((row) => renderModelGroupRow("model-group", row))}
        </Section>
      ) : null}
      {/* 插件引擎：每个引擎一段，列在内置模型之前；标题与内置订阅供应商同构。 */}
      {(p.pluginEngines?.groups ?? []).map((group) => {
        const quota = group.quota;
        return (
          <Section
            key={group.key}
            title={group.title}
            header={groupHeader(group, {
              trailing: quota?.isMultiGroup && quota.groups?.length ? (
                <HStack spacing={4}>
                  {quota.groups.map((item, index) => (
                    <HStack key={item.id} spacing={4}>
                      {index > 0 ? headerText("·") : null}
                      {headerText(item.label)}
                      {item.statusText ? headerText(item.statusText) : (
                        <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(resetTone(item.level === "crit" ? "crit" : item.level === "warn" ? "warn" : "normal"))]}>
                          {`${item.remaining}%`}
                        </Text>
                      )}
                    </HStack>
                  ))}
                </HStack>
              ) : quota?.summary ? (
                <HStack spacing={5}>
                  {!quota.statusText && typeof quota.remaining === "number" ? quotaBar(quota.remaining, 28) : null}
                  {headerText(quota.statusText
                    ? quota.statusText
                    : typeof quota.remaining === "number"
                      ? `${quota.remaining}%`
                      : quota.summary)}
                  {quota.expiringLeft !== undefined ? (
                    <RNHostView matchContents>
                      <QuotaLeftPie percent={quota.expiringLeft} testID={`${p.testID}.group.${group.key}.quota.expiring`} />
                    </RNHostView>
                  ) : null}
                  {!quota.statusText && quota.reset ? (
                    <HStack spacing={3}>
                      {headerText(`· ${quota.reset.remaining}%`)}
                      {quota.resetParts?.[0] ? headerText(quota.resetParts[0]) : null}
                      <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(quota.reset.level !== "normal" ? colors.quotaBarSpare : colors.textTertiary)]}>
                        {quota.reset.time}
                      </Text>
                      {quota.resetParts?.[1] ? headerText(quota.resetParts[1]) : null}
                    </HStack>
                  ) : null}
                </HStack>
              ) : undefined,
            })}
          >
            {group.rows.map((row) => renderPluginEngineRow(group.key, row))}
          </Section>
        );
      })}
      {otherGroups.map(renderModelGroup)}
      {p.otherModels ? (
        <Section>
          {pickerRow({
            key: "other-models",
            testID: `${p.testID}.otherModels`,
            title: t("models.picker.hiddenModels", {
              count: p.otherModels.count,
              defaultValue: t("models.picker.otherModels", { count: p.otherModels.count }),
            }),
            accessibility: t("models.picker.hiddenModels", {
              count: p.otherModels.count,
              defaultValue: t("models.picker.otherModels", { count: p.otherModels.count }),
            }),
            selected: false,
            disabled: false,
            onPress: p.otherModels.onToggle,
            trailing: (
              <HStack modifiers={[frame({ width: 36, height: ROW_MIN_HEIGHT })]}>
                <ChromeSymbol systemName={p.otherModels.expanded ? "chevron.down" : "chevron.right"} size={iconSize.xs} color={colors.textTertiary} />
              </HStack>
            ),
          })}
        </Section>
      ) : null}
      {p.otherModels?.groups.map(renderModelGroup)}
      {!p.fallbackOption && !p.otherModels && !p.groups.length && !p.pluginEngines?.groups.length && !p.modelGroups?.rows.length && !p.modelGroups?.managedMeta && !p.modelGroups?.unsupportedNotice ? (
        <Section>
          <Text
            modifiers={[
              font({ textStyle: "subheadline" }),
              foregroundStyle(colors.textTertiary),
              multilineTextAlignment("center"),
              // 一句话的提示(「还没有收藏……」)要折行：两边留白，不贴着面板边。
              padding({ horizontal: 28 }),
              frame({ maxWidth: Infinity, minHeight: 88 }),
              ...plainRow,
            ]}
            testID={`${p.testID}.empty`}
          >
            {p.loading ? t("models.picker.loadingDefault") : p.emptyHint}
          </Text>
        </Section>
      ) : null}
      {p.catalogDeviceLabel ? (
        <Section>
          <Text
            modifiers={[
              font({ textStyle: "caption" }),
              foregroundStyle(colors.textTertiary),
              multilineTextAlignment("center"),
              frame({ maxWidth: Infinity }),
              ...plainRow,
            ]}
            testID={`${p.testID}.catalogDevice`}
          >
            {t("models.unified.catalogDevice", { device: p.catalogDeviceLabel })}
          </Text>
        </Section>
      ) : null}
    </>
  );

  // ── 详情页(更多设置)：引擎、推理强度、速度、恢复推荐、收藏 ─────────────────────────────────
  /** 详情页行首 / 选中标：对勾与收藏星，与 Desktop 同一份 lucide 图形。 */
  const symbol = (name: "check" | "star" | "star.fill", filled = false) =>
    name === "check" ? (
      <ChromeSymbol systemName="checkmark" size={iconSize.md} color={colors.textPrimary} />
    ) : (
      <RowLeading>
        <Star
          color={filled ? colors.textPrimary : colors.textSecondary}
          size={iconSize.lg}
          strokeWidth={iconStroke.regular}
          fill={name === "star.fill" ? colors.textPrimary : "none"}
        />
      </RowLeading>
    );
  const hint = (value: string, testID?: string) => (
    <Text testID={testID} modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textSecondary)]}>
      {value}
    </Text>
  );
  /** 详情页分区上下的小字：上面写这是哪个来源的哪个模型，下面写这一区现在的状态或这个操作的后果。不占一张卡片。 */
  const sectionNote = (value: string, testID?: string) => (
    <Text
      testID={testID}
      modifiers={[
        font({ textStyle: "footnote" }),
        foregroundStyle(colors.textTertiary),
        multilineTextAlignment("leading"),
        frame({ maxWidth: Infinity, alignment: "leading" }),
      ]}
    >
      {value}
    </Text>
  );
  // 打开时滚到当前选中的那一行。它本来就在头几行里时不滚：滚了反而把分组标题顶到固定的那几层下面。
  const initialScrollTargetId = useMemo(() => {
    let before = (p.fallbackOption ? 1 : 0) + (p.modelGroups?.managedMeta ? 1 : 0);
    const visit = (groupKey: string, rows: readonly { key: string; selected: boolean }[]) => {
      for (const row of rows) {
        if (row.selected) return `${groupKey}:${row.key}`;
        before += 1;
      }
      return null;
    };
    let found = favoritesGroup
      ? visit(
          favoritesGroup.key,
          (favoritesGroup.items ?? favoritesGroup.rows.map((row) => ({ kind: "model" as const, row }))).map((item) =>
            item.kind === "modelGroup"
              ? { key: item.row.id, selected: item.row.selected }
              : { key: item.row.key, selected: item.row.selected },
          ),
        )
      : null;
    if (!found && p.modelGroups?.rows.length) {
      found = visit(
        "model-group",
        p.modelGroups.rows.map((row) => ({ key: row.id, selected: row.selected })),
      );
    }
    for (const group of p.pluginEngines?.groups ?? []) found ??= visit(group.key, group.rows);
    for (const group of otherGroups) found ??= visit(group.key, group.rows);
    if (!found && p.otherModels?.groups.length) {
      before += 1;
      for (const group of p.otherModels.groups) found ??= visit(group.key, group.rows);
    }
    return !navigated && found && before >= 4 ? found : undefined;
  }, [favoritesGroup, navigated, otherGroups, p.fallbackOption, p.modelGroups, p.otherModels?.groups, p.pluginEngines?.groups]);
  // SwiftUI Form 不响应 scrollPosition(id:)，纯 JS/TS 零原生改动下需通过 Form 的 .id() 回顶。
  // 为避免用户未滚动时搜索首字仍销毁重建整棵 Form 与数百个 RNHostView：
  // 1) iOS 18+ 通过 onScrollPhaseChange 感知是否离开顶部，已在顶部时跳过重建；
  // 2) 确实已滚离顶部（含 initialScrollTargetId 自动定位）或 iOS < 18 时，待 useDeferredValue
  //    过滤结果提交（!queryPending）后再递增 formResetEpoch，既保证 Form 真正回顶，又不阻塞按键输入。
  const canObserveScrollPhase =
    typeof onScrollPhaseChange === "function" &&
    Platform.OS === "ios" &&
    Number.parseInt(String(Platform.Version ?? ""), 10) >= 18;
  const [formResetEpoch, setFormResetEpoch] = useState(0);
  const scrolledAwayRef = useRef(Boolean(initialScrollTargetId));
  const baselineOffsetYRef = useRef<number | null>(null);
  const scrollViewKey = searching ? "search" : `${p.filter}/${p.subTabs?.active ?? ""}`;
  const prevScrollViewKeyRef = useRef<string | null>(null);
  const pendingScrollTopRef = useRef(false);
  useEffect(() => {
    if (initialScrollTargetId) {
      scrolledAwayRef.current = true;
    }
  }, [initialScrollTargetId]);
  useEffect(() => {
    if (!p.visible) {
      prevScrollViewKeyRef.current = null;
      pendingScrollTopRef.current = false;
      scrolledAwayRef.current = Boolean(initialScrollTargetId);
      baselineOffsetYRef.current = null;
      setFormResetEpoch(0);
      return;
    }
    if (prevScrollViewKeyRef.current === null) {
      prevScrollViewKeyRef.current = scrollViewKey;
      return;
    }
    if (prevScrollViewKeyRef.current !== scrollViewKey) {
      prevScrollViewKeyRef.current = scrollViewKey;
      pendingScrollTopRef.current = true;
    }
    if (pendingScrollTopRef.current && !p.queryPending) {
      pendingScrollTopRef.current = false;
      if (!canObserveScrollPhase || scrolledAwayRef.current) {
        scrolledAwayRef.current = false;
        baselineOffsetYRef.current = null;
        setFormResetEpoch((epoch) => epoch + 1);
      }
    }
  }, [canObserveScrollPhase, initialScrollTargetId, p.queryPending, p.visible, scrollViewKey]);
  const scrollModifiers = useMemo(
    () =>
      canObserveScrollPhase
        ? [
            onScrollPhaseChange((phase, geometry) => {
              const offsetY = geometry?.contentOffsetY;
              if (phase === "idle") {
                if (typeof offsetY === "number" && Number.isFinite(offsetY)) {
                  if (baselineOffsetYRef.current === null) {
                    if (!scrolledAwayRef.current) {
                      baselineOffsetYRef.current = offsetY;
                    }
                  } else {
                    scrolledAwayRef.current = offsetY - baselineOffsetYRef.current > 8;
                  }
                }
                return;
              }
              scrolledAwayRef.current = true;
            }),
          ]
        : undefined,
    [canObserveScrollPhase],
  );
  return (
    <ComposerSheet
      nativeContent
      visible={p.visible}
      onClosed={p.onClosed}
      onClose={() => {
        Keyboard.dismiss();
        p.onClose();
      }}
      onBack={page ? () => setPage(null) : p.onBack}
      backDisabled={p.busy}
      backLabel={t("models.picker.backToModels")}
      // 列表页不占一行标题：搜索框就是这一页的头。详情页与上一级带返回的入口照旧有标题。
      title={page === "harness" ? t("models.unified.harness") : rootActive && !p.onBack ? "" : p.title}
      testID={p.testID}
      nativeRoot={{
        active: rootActive,
        header: listHeader,
        content: listContent,
        initialScrollTargetId,
        scrollResetKey: formResetEpoch > 0 ? `form-${formResetEpoch}` : undefined,
        scrollModifiers,
      }}
    >
      {p.error ? (
        <Section>
          <NativeErrorNotice message={p.error} />
        </Section>
      ) : null}
      {page === "harness" && options && config ? (
        <>
          <Section>
            {options.agents.map((agent) => (
              <ComposerNativeRow
                key={agent}
                title={mobileAgentLabel(agent)}
                leading={
                  <RowLeading>
                    <MobileAgentMark agentKind={agent} color={colors.textSecondary} size={iconSize.lg} />
                  </RowLeading>
                }
                selected={displayedAgent === agent && !(options.hostRoutedHarnesses?.some((h) => h.selected))}
                selectionIcon={symbol("check", true)}
                disabled={p.busy}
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
                testID={`${p.testID}.harness.${agent}`}
              />
            ))}
          </Section>
          {options.hostRoutedHarnesses?.length ? (
            <Section title={t("models.unified.hostRoutedHarness")}>
              {options.hostRoutedHarnesses.map((harness) => (
                <ComposerNativeRow
                  key={harness.key}
                  title={harness.name}
                  leading={
                    <RowLeading>
                      <PluginEngineMark iconDataUrl={harness.iconDataUrl} size={iconSize.action} />
                    </RowLeading>
                  }
                  selected={harness.selected}
                  selectionIcon={symbol("check", true)}
                  disabled={p.busy}
                  onPress={() => {
                    harness.onSelect();
                    setPage(null);
                  }}
                  testID={`${p.testID}.harness.plugin.${harness.key}`}
                />
              ))}
            </Section>
          ) : null}
        </>
      ) : options && config ? (
        <>
          {options.onEditFavorite ? (
            <Section>
              <ComposerNativeRow
                title={t("models.unified.editFavorite")}
                onPress={options.onEditFavorite}
                disabled={p.busy || options.favoritesDisabled}
                testID={`${p.testID}.editFavorite`}
              />
            </Section>
          ) : null}
          {/* 参数这一区：上面写来源和上下文，下面写现在是推荐设置还是改过了。 */}
          <Section
            header={sectionNote(options.context)}
            footer={sectionNote(
              options.editingFavorite
                ? t("models.unified.editFavoriteHint")
                : t(options.canReset ? "models.unified.customized" : "models.unified.usingRecommended"),
              options.editingFavorite ? undefined : `${p.testID}.configState`,
            )}
          >
            <Button
              onPress={() => setPage("harness")}
              testID={`${p.testID}.harness`}
              modifiers={[
                buttonStyle("plain"),
                disabled(p.busy),
                accessibilityLabel(`${t("models.unified.harness")}, ${mobileAgentLabel(displayedAgent ?? config.agent)}`),
                // 和下面两行系统控件等高，整行都能点。
                listRowInsets({ top: 0, bottom: 0, leading: 20, trailing: 20 }),
              ]}
            >
              <HStack spacing={6} modifiers={[frame({ maxWidth: Infinity, minHeight: ROW_MIN_HEIGHT }), contentShape(shapes.rectangle())]}>
                <Text modifiers={[font({ textStyle: "body" })]}>{t("models.unified.harness")}</Text>
                <Spacer />
                <InlineMark size={iconSize.md}>
                  <MobileAgentMark agentKind={displayedAgent ?? config.agent} color={colors.textSecondary} size={iconSize.md} />
                </InlineMark>
                <Text modifiers={[font({ textStyle: "body" }), foregroundStyle(colors.textPrimary), lineLimit(1)]}>
                  {mobileAgentLabel(displayedAgent ?? config.agent)}
                </Text>
                <ChromeSymbol systemName="chevron.right" size={iconSize.xs} color={colors.textTertiary} />
              </HStack>
            </Button>
            {options.row.entry.capabilities[config.agent]?.efforts.length ? (
              <Picker
                label={t("models.options.reasoningEffort")}
                selection={config.effort}
                onSelectionChange={(effort: string) =>
                  options.onChange({ ...config, effort })
                }
                modifiers={[pickerStyle("menu"), disabled(p.busy), tint(colors.textSecondary)]}
                testID={`${p.testID}.effort`}
              >
                {options.row.entry.capabilities[config.agent]!.efforts.map(
                  (effort) => (
                    <Text key={effort} modifiers={[tag(effort)]}>
                      {level(effort)}
                    </Text>
                  ),
                )}
              </Picker>
            ) : null}
            {options.fastCapable &&
            options.row.entry.capabilities[config.agent]
              ?.supportsUltrafastMode ? (
              <Picker
                label={t("models.options.speed.label")}
                selection={quickSpeedOf(displayedFast)}
                onSelectionChange={(value: string) => {
                  const nextFast = value === "ultrafast" ? "ultrafast" : value === "fast";
                  setPendingFast(nextFast);
                  options.onChange({ ...config, fast: nextFast });
                }}
                modifiers={[pickerStyle("menu"), disabled(p.busy), tint(colors.textSecondary)]}
                testID={`${p.testID}.speed`}
              >
                {(["standard", "fast", "ultrafast"] as const).map((value) => (
                  <Text key={value} modifiers={[tag(value)]}>
                    {t(`models.options.speed.${value}`)}
                  </Text>
                ))}
              </Picker>
            ) : options.fastCapable ? (
              <Toggle
                label={t("models.options.fastMode")}
                isOn={!!displayedFast}
                onIsOnChange={(fast) => {
                  setPendingFast(fast);
                  options.onChange({ ...config, fast });
                }}
                modifiers={[disabled(p.busy), tint(colors.inputCaret)]}
                testID={`${p.testID}.fast`}
              />
            ) : null}
          </Section>
          {!options.editingFavorite && options.canReset ? (
            <Section footer={sectionNote(t("models.unified.resetScopeHint"))}>
              <ComposerNativeRow
                title={t("models.unified.restoreRecommended")}
                onPress={options.onReset}
                disabled={p.busy}
                testID={`${p.testID}.reset`}
              />
            </Section>
          ) : null}
          {options.editingFavorite ? (
            <Section>
              <ComposerNativeRow
                title={t("models.unified.saveFavorite")}
                onPress={() => options.onSaveEdit?.()}
                disabled={p.busy || options.favoritesDisabled}
                testID={`${p.testID}.saveFavorite`}
              />
              <ComposerNativeRow
                title={t("models.unified.cancelEdit")}
                onPress={() => options.onCancelEdit?.()}
                disabled={p.busy}
                testID={`${p.testID}.cancelEdit`}
              />
            </Section>
          ) : (
            <Section footer={sectionNote(t(isFavorite ? "models.unified.removeFavoriteHint" : "models.unified.saveFavoriteHint"))}>
              <ComposerNativeRow
                title={t(
                  isFavorite
                    ? "models.unified.savedConfiguration"
                    : "models.unified.favoriteConfiguration",
                )}
                subtitle={options.configurationSummary}
                leading={symbol(isFavorite ? "star.fill" : "star", isFavorite)}
                disabled={p.busy || options.favoritesDisabled}
                onPress={options.onFavorite}
                testID={`${p.testID}.favorite`}
              />
            </Section>
          )}
          {options.price ? <Section>{hint(options.price)}</Section> : null}
          {options.notice ? <Section>{hint(options.notice, `${p.testID}.notice`)}</Section> : null}
        </>
      ) : pluginOptions ? (
        <>
          {pluginOptions.onEditFavorite ? (
            <Section>
              <ComposerNativeRow
                title={t("models.unified.editFavorite")}
                onPress={pluginOptions.onEditFavorite}
                disabled={p.busy || pluginOptions.favoritesDisabled}
                testID={`${p.testID}.editFavorite`}
              />
            </Section>
          ) : null}
          {pluginOptions.efforts.length > 1 ? (
            <Section
              header={sectionNote(pluginOptions.context)}
              {...(pluginOptions.editingFavorite ? { footer: sectionNote(t("models.unified.editFavoriteHint")) } : {})}
            >
              <Picker
                label={t("models.options.reasoningEffort")}
                selection={pluginOptions.effort ?? pluginOptions.efforts[0]!}
                onSelectionChange={(effort: string) => {
                  const next = pluginOptions.efforts.find((item) => item === effort);
                  if (next) pluginOptions.onChangeEffort(next);
                }}
                modifiers={[pickerStyle("menu"), disabled(p.busy), tint(colors.textSecondary)]}
                testID={`${p.testID}.effort`}
              >
                {pluginOptions.efforts.map((effort) => (
                  <Text key={effort} modifiers={[tag(effort)]}>
                    {level(effort)}
                  </Text>
                ))}
              </Picker>
            </Section>
          ) : (
            // 没有可调的强度：这一页只剩收藏，来源那行字照样写在最上面。
            <Section>{hint(pluginOptions.context)}</Section>
          )}
          {pluginOptions.editingFavorite ? (
            <Section>
              <ComposerNativeRow
                title={t("models.unified.saveFavorite")}
                onPress={() => pluginOptions.onSaveEdit?.()}
                disabled={p.busy || pluginOptions.favoritesDisabled}
                testID={`${p.testID}.saveFavorite`}
              />
              <ComposerNativeRow
                title={t("models.unified.cancelEdit")}
                onPress={() => pluginOptions.onCancelEdit?.()}
                disabled={p.busy}
                testID={`${p.testID}.cancelEdit`}
              />
            </Section>
          ) : (
            <Section footer={sectionNote(t(pluginOptions.isFavorite ? "models.unified.removeFavoriteHint" : "models.unified.saveFavoriteHint"))}>
              <ComposerNativeRow
                title={t(
                  pluginOptions.isFavorite
                    ? "models.unified.savedConfiguration"
                    : "models.unified.favoriteConfiguration",
                )}
                subtitle={pluginOptions.configurationSummary}
                leading={symbol(pluginOptions.isFavorite ? "star.fill" : "star", pluginOptions.isFavorite)}
                disabled={p.busy || pluginOptions.favoritesDisabled}
                onPress={pluginOptions.onFavorite}
                testID={`${p.testID}.favorite`}
              />
            </Section>
          )}
          {pluginOptions.notice ? <Section>{hint(pluginOptions.notice, `${p.testID}.notice`)}</Section> : null}
        </>
      ) : null}
    </ComposerSheet>
  );
});
