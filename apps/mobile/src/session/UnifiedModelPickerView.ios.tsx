import { NativeErrorNotice } from "@/components/NativeErrorNotice.ios";
import { ModelSpeedIcon } from "./ModelSpeedIcon";
import { ModelQuotaBar } from "./ModelQuotaBar";
import { QuotaLeftPie } from "./QuotaLeftPie";
import { quickSpeedFast, quickSpeedOf, subtitleWithoutEffort } from "./modelQuickConfig";
import {
  Button,
  HStack,
  Image,
  Menu,
  Picker,
  RNHostView,
  Spacer,
  VStack,
  Text,
  TextField,
  Toggle,
  useNativeState,
} from "@expo/ui/swift-ui";
import {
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
  id,
} from "@expo/ui/swift-ui/modifiers";
import {
  Check,
  ChevronDown,
  ChevronRight,
  SlidersHorizontal,
  Star,
  Zap,
  Search,
  X,
  LayoutGrid,
  Sparkles,
  Waypoints,
} from "lucide-react-native";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { iconSize, radius, useTheme } from "@/theme";
import { MobileAgentMark } from "@/components/MobileAgentMark";
import { ComposerSheet } from "./ComposerSheet";
import { ComposerNativeSection as Section } from "./ComposerNativeSection";
import { ComposerNativeRow } from "./ComposerNativeRow";
import { MobileModelIconMark, MobileProviderMark } from "./MobileProviderMark";
import { groupSourceFilters } from "./remoteSourceFilters";
import { mobileAgentLabel } from "./sessionAgentSwitch";
import type {
  UnifiedMobileGroup,
  UnifiedMobilePickerViewProps,
  UnifiedMobilePluginEngineRow,
  UnifiedMobileRow,
} from "./UnifiedModelPickerSheet";
import { MODEL_GROUPS_FILTER_ID } from "./sourceRouteProviders";
import { PluginEngineMark } from "./PluginEngineMark";

/** 行尾两枚按钮(强度胶囊、配置)看得见的高度；点按范围另算，都是 44。 */
const ROW_END_CHIP = 30;
function NativeMark({ children }: { children: ReactNode }) {
  return (
    <RNHostView matchContents>
      <View
        pointerEvents="none"
        style={{
          width: 24,
          height: 24,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {children}
      </View>
    </RNHostView>
  );
}

/** 来源格的供应商 mark;另一台电脑上的供应商带远程标记(右上角一道波纹加一个点)。 */
function ProviderSourceMark({
  filter,
}: {
  filter: UnifiedMobilePickerViewProps["filters"][number] | undefined;
}) {
  if (filter?.pluginEngineMark) {
    return (
      <PluginEngineMark
        iconDataUrl={filter.pluginEngineMark.iconDataUrl}
        remote={filter.remote != null}
        size={iconSize.action}
      />
    );
  }
  return (
    <MobileProviderMark
      {...filter?.providerMark}
      name={filter?.providerMark?.name ?? ""}
      remote={filter?.remote != null}
    />
  );
}

export function UnifiedModelPickerView(p: UnifiedMobilePickerViewProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const [page, setPage] = useState<"sources" | "harness" | null>(null);
  useEffect(() => {
    setPage(null);
  }, [p.visible, p.options?.row.key, p.pluginEngineOptions?.row.key]);
  const mark = (Icon: typeof Star, filled = false) => (
    <NativeMark>
      <Icon
        size={iconSize.action}
        color={colors.textSecondary}
        fill={filled ? colors.textSecondary : "none"}
      />
    </NativeMark>
  );
  // 行尾的配置按钮：和强度胶囊同一种浅色底、同一个高度，两枚并排是一组(2026-12-01 用户反馈：一枚胶囊挨着一个
  // 裸图标，像两种按钮)。点按范围仍是外面那个 44 见方。
  const optionsChip = (
    <RNHostView matchContents>
      <View
        pointerEvents="none"
        style={{
          width: ROW_END_CHIP,
          height: ROW_END_CHIP,
          borderRadius: radius.pill,
          backgroundColor: colors.surfaceChip,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <SlidersHorizontal size={iconSize.md} color={colors.textPrimary} />
      </View>
    </RNHostView>
  );
  const search = useNativeState(p.query);
  useEffect(() => {
    if (search.get() !== p.query) search.set(p.query);
  }, [p.query, search]);
  const options = p.options;
  const pluginOptions = p.pluginEngineOptions;
  const isFavorite = options?.isFavorite ?? !!options?.row.favorite;
  const config = options?.row.config;
  const favoritesGroup = p.groups.find((group) => group.key === "favorites");
  const otherGroups = p.groups.filter((group) => group.key !== "favorites");
  const level = (id: string) =>
    t(`models.options.effortLevels.${id}`, { defaultValue: id });
  const quick = p.quick;
  const listHeader = (
    <VStack spacing={0}>
    <HStack spacing={12} modifiers={[padding({ horizontal: 20, bottom: 4 })]}>
      {mark(Search)}
      <TextField
        text={search}
        onTextChange={p.onQuery}
        placeholder={t("models.picker.searchPlaceholder")}
        modifiers={[
          frame({ maxWidth: Infinity, minHeight: 44 }),
          autocorrectionDisabled(),
          textInputAutocapitalization("never"),
        ]}
        testID={`${p.testID}.search`}
      />
      {p.query ? (
        <Button
          onPress={() => p.onQuery("")}
          modifiers={[
            buttonStyle("plain"),
            accessibilityLabel(t("devices.detail.search.clearA11y")),
          ]}
        >
          <HStack modifiers={[frame({ width: 44, height: 44 })]}>
            {mark(X)}
          </HStack>
        </Button>
      ) : null}
      <Button
        onPress={() => setPage("sources")}
        modifiers={[
          buttonStyle("plain"),
          frame({ maxWidth: 120, minHeight: 44 }),
          accessibilityLabel(t("models.unified.source")),
        ]}
        testID={`${p.testID}.filter`}
      >
        <HStack>
          {p.filter === "favorites" ? (
            mark(Star, true)
          ) : p.filter === "all" ? (
            mark(LayoutGrid)
          ) : p.filter === MODEL_GROUPS_FILTER_ID ? (
            mark(Sparkles)
          ) : (
            <NativeMark>
              <ProviderSourceMark
                filter={p.filters.find((item) => item.id === p.filter)}
              />
            </NativeMark>
          )}
          <Text modifiers={[lineLimit(1)]}>
            {p.filters.find((item) => item.id === p.filter)?.label}
          </Text>
        </HStack>
      </Button>
      {quick && (
        <Button onPress={quick.onToggle} modifiers={[buttonStyle("borderless"), disabled(p.busy), frame({ minWidth: 44, minHeight: 44 })]}
          testID={`${p.testID}.quick.toggle`}>
          <Text>{t(quick.active ? "devices.common.cancel" : "models.picker.adjust")}</Text>
        </Button>
      )}
    </HStack>
    {quick?.active && (
      <VStack alignment="leading" spacing={4} modifiers={[padding({ horizontal: 20, bottom: 8 })]}>
        <HStack>
          <Text modifiers={[font({ textStyle: "subheadline", weight: "semibold" }), lineLimit(1)]}>
            {quick.row?.entry.displayName ?? t("models.picker.chooseToAdjust")}
          </Text>
          <Spacer />
          {quick.row && <Button onPress={quick.onApply} label={t("models.picker.useModel")}
            modifiers={[buttonStyle("borderless"), disabled(p.busy || quick.row.disabled), frame({ minHeight: 44 })]}
            testID={`${p.testID}.quick.apply`} />}
        </HStack>
        {quick.row && quick.efforts.length > 1 && (
          <Picker label={t("models.options.reasoningEffort")} selection={quick.row.config.effort}
            onSelectionChange={quick.onEffort} testID={`${p.testID}.quick.effort`}
            modifiers={[pickerStyle(quick.efforts.length > 4 ? "menu" : "segmented"), disabled(p.busy)]}>
            {quick.efforts.map(effort => <Text key={effort} modifiers={[tag(effort)]}>{level(effort)}</Text>)}
          </Picker>
        )}
        {quick.row && (quick.ultrafastCapable ? (
          <Picker label={t("models.options.speed.label")} selection={quick.row.config.fast === "ultrafast" ? "ultrafast" : quick.row.config.fast ? "fast" : "standard"}
            onSelectionChange={(value: string) => quick.onFast(value === "ultrafast" ? "ultrafast" : value === "fast")}
            modifiers={[pickerStyle("segmented"), disabled(p.busy)]} testID={`${p.testID}.quick.speed`}>
            {(["standard", "fast", "ultrafast"] as const).map(speed => <Text key={speed} modifiers={[tag(speed)]}>{t(`models.options.speed.${speed}`)}</Text>)}
          </Picker>
        ) : quick.fastCapable ? (
          <Toggle label={t("models.options.fastMode")} isOn={!!quick.row.config.fast} onIsOnChange={quick.onFast}
            modifiers={[disabled(p.busy), tint(colors.inputCaret)]} testID={`${p.testID}.quick.fast`} />
        ) : null)}
      </VStack>
    )}
    </VStack>
  );
  const renderPluginEngineRow = (groupKey: string, row: UnifiedMobilePluginEngineRow) => {
    const onPluginOptions = !row.disabled ? p.pluginEngines?.onOptions : undefined;
    // 行尾的强度按钮：插件引擎的模型只有强度；至少两档、不是收藏那一行才给。
    const onQuickEffort = !row.disabled && !row.favorite && row.efforts.length >= 2 ? p.pluginEngines?.onQuickEffort : undefined;
    return (
      <ComposerNativeRow
        key={row.key}
        modifiers={[id(`${groupKey}:${row.key}`)]}
        title={row.title}
        subtitle={[row.remoteDevice?.name, row.effortLabel, row.subtitle, row.quotaLabel, row.notice].filter(Boolean).join(" · ")}
        subtitleContent={row.subtitle || row.quotaLabel || row.notice ? (
          <VStack alignment="leading" spacing={2}>
            {row.subtitle ? (
              <Text modifiers={[font({ textStyle: "caption" }), foregroundStyle(colors.textSecondary)]}>
                {row.subtitle}
              </Text>
            ) : null}
            {row.quotaLabel ? (
              <Text modifiers={[font({ textStyle: "caption2" }), foregroundStyle(colors.textTertiary)]}>
                {row.quotaLabel}
              </Text>
            ) : null}
            {row.notice ? (
              <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textSecondary)]}>
                {row.notice}
              </Text>
            ) : null}
          </VStack>
        ) : undefined}
        titleAccessory={row.effortLabel && !onQuickEffort ? (
          <Text modifiers={[font({ textStyle: "caption" }), foregroundStyle(colors.textSecondary)]}>
            {row.effortLabel}
          </Text>
        ) : undefined}
        quickMenu={onQuickEffort ? (
          <Menu
            testID={`${p.testID}.pluginEngine.${row.key}.quick`}
            label={
              <HStack modifiers={[frame({ minHeight: 44 }), padding({ leading: 8 }), contentShape(shapes.rectangle())]}>
                <HStack
                  spacing={3}
                  modifiers={[padding({ horizontal: 10 }), frame({ height: ROW_END_CHIP }), background(colors.surfaceChip, shapes.capsule())]}
                >
                  <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textPrimary), lineLimit(1)]}>
                    {row.effortLabel || level(row.efforts[0]!)}
                  </Text>
                  <Image systemName="chevron.down" size={iconSize.xs} color={colors.textTertiary} />
                </HStack>
              </HStack>
            }
            modifiers={[
              disabled(p.busy),
              accessibilityLabel(`${t("models.options.reasoningEffortAccessibility", { label: row.effortLabel })}, ${row.title}`),
            ]}
          >
            <Picker
              label={t("models.options.reasoningEffort")}
              selection={row.effort ?? row.efforts[0]!}
              onSelectionChange={(effort: string) => {
                const next = row.efforts.find((item) => item === effort);
                if (next) onQuickEffort(row, next);
              }}
              modifiers={[pickerStyle("inline")]}
              testID={`${p.testID}.pluginEngine.${row.key}.quick.effort`}
            >
              {row.efforts.map((effort) => (
                <Text key={effort} modifiers={[tag(effort)]}>
                  {level(effort)}
                </Text>
              ))}
            </Picker>
          </Menu>
        ) : undefined}
        leading={
          <RNHostView matchContents>
            <View style={{ width: 28, height: 28, justifyContent: "center" }}>
              <PluginEngineMark iconDataUrl={row.iconDataUrl} remote={row.remoteDevice != null} size={iconSize.action} />
            </View>
          </RNHostView>
        }
        optionsIcon={onPluginOptions ? optionsChip : undefined}
        selectionIcon={mark(Check)}
        accessory={row.favorite ? mark(Star, true) : undefined}
        selected={row.selected}
        disabled={p.busy || row.disabled}
        onPress={() => p.pluginEngines?.onSelect(row)}
        onOptions={onPluginOptions ? () => onPluginOptions(row) : undefined}
        optionsLabel={t("models.picker.configureAccessibility", {
          model: row.title,
        })}
        testID={`${p.testID}.pluginEngine.${row.key}`}
      />
    );
  };
  const renderModelRow = (groupKey: string, row: UnifiedMobileRow) => {
    const quick = p.rowQuick?.optionsOf(row) ?? null;
    const rowSubtitle = quick ? subtitleWithoutEffort(row.subtitle, row.effortLabel) : row.subtitle;
    return (
    <ComposerNativeRow
      key={row.key}
      modifiers={[id(`${groupKey}:${row.key}`)]}
      title={row.entry.displayName}
      subtitle={[
        mobileAgentLabel(row.config.agent),
        row.subtitle,
        row.sourceUnavailableReason,
        row.quotaLabel,
      ]
        .filter(Boolean)
        .join(" · ")}
      titleAccessory={
        <HStack spacing={4}>
          {row.costMarks ? (
            <Text
              modifiers={[
                font({ textStyle: "caption" }),
                foregroundStyle(colors.textSecondary),
              ]}
            >
              {row.costMarks}
            </Text>
          ) : null}
          {/* 引擎小标每一行都跟在名字后面；档位与速度在有行尾按钮的行里写在按钮上，不在这里重复。 */}
          <RNHostView matchContents>
            <View
              pointerEvents="none"
              style={{ width: iconSize.sm, height: iconSize.sm }}
            >
              <MobileAgentMark
                agentKind={row.config.agent}
                color={colors.textSecondary}
              />
            </View>
          </RNHostView>
          {quick ? null : (
            <>
              {row.effortLabel ? (
                <Text
                  modifiers={[
                    font({ textStyle: "caption" }),
                    foregroundStyle(colors.textSecondary),
                  ]}
                >
                  {row.effortLabel}
                </Text>
              ) : null}
              {row.config.fast ? (
                <NativeMark>
                  <ModelSpeedIcon
                    mode={row.config.fast}
                    color={colors.textSecondary}
                  />
                </NativeMark>
              ) : null}
            </>
          )}
        </HStack>
      }
      // 说明、提示都没有时不占第二行(档位已经写在行尾的按钮上)。
      // 空片段而不是不给：不给的话这一行会退回去画读屏用的那句说明。
      subtitleContent={!rowSubtitle && !row.sourceUnavailableReason && !row.quotaLabel ? <></> : (
        <VStack alignment="leading" spacing={2}>
          {rowSubtitle ? (
            <Text
              modifiers={[
                font({ textStyle: "caption" }),
                foregroundStyle(colors.textSecondary),
              ]}
            >
              {rowSubtitle}
            </Text>
          ) : null}
          {row.sourceUnavailableReason ? (
            <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textSecondary)]}>
              {row.sourceUnavailableReason}
            </Text>
          ) : null}
          {row.quotaLabel ? (
            <Text
              modifiers={[
                font({ textStyle: "caption2" }),
                foregroundStyle(colors.textTertiary),
              ]}
            >
              {row.quotaLabel}
            </Text>
          ) : null}
        </VStack>
      )}
      leading={
        <RNHostView matchContents>
          <View
            style={{
              width: 28,
              height: 28,
              justifyContent: "center",
            }}
          >
            <MobileModelIconMark
              icon={row.entry.icon}
              {...row.providerMark}
              color={colors.textSecondary}
              remote={row.remoteDevice != null}
            />
          </View>
        </RNHostView>
      }
      optionsIcon={optionsChip}
      selectionIcon={mark(Check)}
      accessory={row.favorite ? mark(Star, true) : undefined}
      // 行尾的强度按钮：系统菜单里就地调推理强度和速度，不选中这一行、不收面板。
      quickMenu={quick ? (
        <Menu
          testID={`${p.testID}.model.${row.key}.quick`}
          label={
            // 点按范围 44 高；看得见的是里面那枚浅色胶囊，只写档位(和速度)，告诉人这里能点。
            <HStack modifiers={[frame({ minHeight: 44 }), padding({ leading: 8 }), contentShape(shapes.rectangle())]}>
              <HStack
                spacing={3}
                modifiers={[padding({ horizontal: 10 }), frame({ height: ROW_END_CHIP }), background(colors.surfaceChip, shapes.capsule())]}
              >
                <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textPrimary), lineLimit(1)]}>
                  {row.effortLabel || t(`models.options.speed.${quickSpeedOf(row.config.fast)}`)}
                </Text>
                {row.config.fast && row.effortLabel ? (
                  // 比行里别处的标记小一号：胶囊的高度不因为多了速度标而变。
                  <RNHostView matchContents>
                    <View pointerEvents="none" style={{ width: iconSize.xs, height: iconSize.xs, alignItems: "center", justifyContent: "center" }}>
                      <ModelSpeedIcon mode={row.config.fast} color={colors.textPrimary} size={iconSize.xs} />
                    </View>
                  </RNHostView>
                ) : null}
                <Image systemName="chevron.down" size={iconSize.xs} color={colors.textTertiary} />
              </HStack>
            </HStack>
          }
          modifiers={[
            disabled(p.busy || row.disabled),
            accessibilityLabel([
              t("models.options.reasoningEffortAccessibility", { label: row.effortLabel || mobileAgentLabel(row.config.agent) }),
              row.entry.displayName,
            ].join(", ")),
          ]}
        >
          {quick.efforts.length ? (
            <Picker
              label={t("models.options.reasoningEffort")}
              selection={row.config.effort}
              onSelectionChange={(effort: string) => {
                if (quick.efforts.includes(effort)) p.rowQuick?.onChange(row, { ...row.config, effort });
              }}
              modifiers={[pickerStyle("inline")]}
              testID={`${p.testID}.model.${row.key}.quick.effort`}
            >
              {quick.efforts.map((effort) => (
                <Text key={effort} modifiers={[tag(effort)]}>
                  {effort === quick.recommendedEffort
                    ? `${level(effort)} · ${t("models.unified.recommended")}`
                    : level(effort)}
                </Text>
              ))}
            </Picker>
          ) : null}
          {quick.speeds.length ? (
            <Picker
              label={t("models.options.speed.label")}
              selection={quickSpeedOf(row.config.fast)}
              onSelectionChange={(speed: string) => {
                const next = quick.speeds.find((item) => item === speed);
                if (next) p.rowQuick?.onChange(row, { ...row.config, fast: quickSpeedFast(next) });
              }}
              modifiers={[pickerStyle("inline")]}
              testID={`${p.testID}.model.${row.key}.quick.speed`}
            >
              {quick.speeds.map((speed) => (
                <Text key={speed} modifiers={[tag(speed)]}>
                  {t(`models.options.speed.${speed}`)}
                </Text>
              ))}
            </Picker>
          ) : null}
        </Menu>
      ) : undefined}
      selected={p.quick?.active ? p.quick.row?.key === row.key : row.selected}
      disabled={p.busy || row.disabled}
      onPress={() => p.onSelect(row)}
      onOptions={() => p.onOptions(row)}
      optionsLabel={t("models.picker.configureAccessibility", {
        model: row.entry.displayName,
      })}
      testID={`${p.testID}.model.${row.key}`}
    />
    );
  };
  const renderModelGroup = (group: UnifiedMobileGroup) => (
    <Section key={group.key} title={group.title} header={group.quota?.summary ? (
      <HStack spacing={8}>
        <Text modifiers={[font({ textStyle: 'footnote' }), foregroundStyle(colors.textTertiary)]}>{group.title}</Text>
        <Spacer/>
        <Button onPress={() => setPage('sources')} testID={`${p.testID}.group.${group.key}.quota`}
          modifiers={[buttonStyle('plain'), accessibilityLabel([group.quota.sourceName, group.quota.summary, group.quota.resetSoon ? t('models.unified.quotaResetSoon') : null, group.quota.resetDescription].filter(Boolean).join(' · '))]}>
          <HStack spacing={4}>
            {!!group.quota.sourceName && <Text modifiers={[font({ textStyle: 'caption' }), foregroundStyle(colors.textSecondary), lineLimit(1)]}>{group.quota.sourceName}</Text>}
            <Text modifiers={[font({ textStyle: 'caption' }), foregroundStyle(colors.textSecondary)]}>{typeof group.quota.remaining === 'number' ? `${group.quota.remaining}%` : group.quota.summary}</Text>
            {group.quota.mixed?.expiringLeft !== undefined && (
              <RNHostView matchContents>
                <QuotaLeftPie percent={group.quota.mixed.expiringLeft} testID={`${p.testID}.group.${group.key}.quota.expiring`} />
              </RNHostView>
            )}
            {group.quota.reset && <HStack spacing={4}>
              <Text modifiers={[font({ textStyle: 'caption' }), foregroundStyle(colors.textSecondary)]}>· {group.quota.reset.remaining}%</Text>
              {!!group.quota.resetParts?.[0] && <Text modifiers={[font({ textStyle: 'caption' }), foregroundStyle(colors.textSecondary)]}>{group.quota.resetParts[0]}</Text>}
              <Text modifiers={[font({ textStyle: 'caption' }), foregroundStyle(group.quota.reset.level === 'crit' ? colors.quotaBarCrit : group.quota.reset.level === 'warn' ? colors.quotaBarWarn : colors.textSecondary)]}>{group.quota.reset.time}</Text>
              {!!group.quota.resetParts?.[1] && <Text modifiers={[font({ textStyle: 'caption' }), foregroundStyle(colors.textSecondary)]}>{group.quota.resetParts[1]}</Text>}
            </HStack>}
          </HStack>
        </Button>
      </HStack>
    ) : undefined}>
      {(group.items ?? group.rows.map((row) => ({ kind: "model" as const, row }))).map((item) =>
        item.kind === "pluginEngine"
          ? renderPluginEngineRow(group.key, item.row)
          : renderModelRow(group.key, item.row),
      )}
    </Section>
  );
  const listContent = (
    <>
      {p.error ? (
        <Section>
          <NativeErrorNotice message={p.error} />
        </Section>
      ) : null}
      {/* 「全部」下的全部/收藏(≤3项)用系统分段页签一键切；某来源下按厂商分(多项)用系统菜单选。 */}
      {p.subTabs ? (
        <Section>
          <Picker
            label={p.subTabs.label}
            selection={p.subTabs.active}
            onSelectionChange={(key: string) => p.subTabs?.onSelect(key)}
            modifiers={[pickerStyle(p.subTabs.tabs.length <= 3 ? "segmented" : "menu"), disabled(p.busy)]}
            testID={`${p.testID}.subTabs`}
          >
            {p.subTabs.tabs.map((tab) => (
              <Text key={tab.key} modifiers={[tag(tab.key)]}>
                {tab.label}
              </Text>
            ))}
          </Picker>
        </Section>
      ) : null}
      {favoritesGroup ? renderModelGroup(favoritesGroup) : null}
      {/* 智能路由持续托管横幅(存在时置顶在路由区，可一键解除但保留当前模型)。 */}
      {p.modelGroups?.managedMeta ? (
        <Section>
          <ComposerNativeRow
            key="model-group-managed"
            title={t("models.modelGroups.picker.managedBy", { name: p.modelGroups.managedMeta.routeName })}
            subtitle={p.modelGroups.onDetach ? t("models.modelGroups.picker.detach") : undefined}
            leading={
              <RNHostView matchContents>
                <View style={{ width: 28, height: 28, justifyContent: "center" }}>
                  <Sparkles color={colors.textSecondary} size={iconSize.action} />
                </View>
              </RNHostView>
            }
            disabled={p.busy || !p.modelGroups.onDetach}
            onPress={() => p.modelGroups?.onDetach?.()}
            testID={`${p.testID}.modelGroupDetach`}
          />
        </Section>
      ) : null}
      {/* 模型组(被控电脑上的)：一段，列在收藏之后、插件引擎与内置模型之前；点了由被控电脑按组的规则选来源。 */}
      {p.modelGroups && (p.modelGroups.rows.length || p.modelGroups.unsupportedNotice) ? (
        <Section title={p.modelGroups.title || undefined}>
          {p.modelGroups.unsupportedNotice ? (
            <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textSecondary)]}>
              {p.modelGroups.unsupportedNotice}
            </Text>
          ) : null}
          {p.modelGroups.rows.map((row) => {
            const quickEffort = row.selected && p.modelGroups?.quickEffort && p.modelGroups.quickEffort.efforts.length >= 2
              ? p.modelGroups.quickEffort
              : null;
            return (
              <ComposerNativeRow
                key={row.id}
                modifiers={[id(`model-group:${row.id}`)]}
                title={row.title}
                subtitle={row.subtitle}
                leading={
                  <RNHostView matchContents>
                    <View style={{ width: 28, height: 28, justifyContent: "center" }}>
                      <Sparkles color={colors.textSecondary} size={iconSize.action} />
                    </View>
                  </RNHostView>
                }
                quickMenu={quickEffort ? (
                  <Menu
                    testID={`${p.testID}.modelGroup.${row.id}.quick`}
                    label={
                      <HStack modifiers={[frame({ minHeight: 44 }), padding({ leading: 8 }), contentShape(shapes.rectangle())]}>
                        <HStack
                          spacing={3}
                          modifiers={[padding({ horizontal: 10 }), frame({ height: ROW_END_CHIP }), background(colors.surfaceChip, shapes.capsule())]}
                        >
                          <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textPrimary), lineLimit(1)]}>
                            {quickEffort.effortLabel || level(quickEffort.efforts[0]!)}
                          </Text>
                          <Image systemName="chevron.down" size={iconSize.xs} color={colors.textTertiary} />
                        </HStack>
                      </HStack>
                    }
                    modifiers={[
                      disabled(p.busy),
                      accessibilityLabel(`${t("models.options.reasoningEffortAccessibility", { label: quickEffort.effortLabel })}, ${row.title}`),
                    ]}
                  >
                    <Picker
                      label={quickEffort.hint
                        ? `${t("models.options.reasoningEffort")} (${quickEffort.hint})`
                        : t("models.options.reasoningEffort")}
                      selection={quickEffort.effort || (quickEffort.customOption ? "__custom__" : quickEffort.efforts[0]!)}
                      onSelectionChange={(effort: string) => {
                        if (effort === "__custom__") {
                          quickEffort.customOption?.onSelect();
                          return;
                        }
                        if (quickEffort.efforts.includes(effort)) quickEffort.onChange(effort);
                      }}
                      modifiers={[pickerStyle("inline")]}
                      testID={`${p.testID}.modelGroup.${row.id}.quick.effort`}
                    >
                      {quickEffort.customOption ? (
                        <Text key="__custom__" modifiers={[tag("__custom__")]}>
                          {quickEffort.customOption.label}
                        </Text>
                      ) : null}
                      {quickEffort.efforts.map((effort) => (
                        <Text key={effort} modifiers={[tag(effort)]}>
                          {effort === quickEffort.recommendedEffort
                            ? `${level(effort)} · ${t("models.modelGroups.picker.routeDefault")}`
                            : level(effort)}
                        </Text>
                      ))}
                    </Picker>
                  </Menu>
                ) : undefined}
                selectionIcon={mark(Check)}
                selected={row.selected}
                disabled={p.busy}
                onPress={() => p.modelGroups?.onSelect(row.id)}
                testID={`${p.testID}.modelGroup.${row.id}`}
              />
            );
          })}
        </Section>
      ) : null}
      {/* 插件引擎：每个引擎一段，列在内置模型之前；组头与内置订阅供应商同构（点按进入来源页查看配额）。 */}
      {(p.pluginEngines?.groups ?? []).map((group) => (
        <Section
          key={group.key}
          title={group.title}
          header={group.quota?.isMultiGroup && group.quota.groups?.length ? (
            <HStack spacing={8}>
              <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textTertiary)]}>
                {group.title}
              </Text>
              <Spacer />
              <Button
                onPress={() => setPage("sources")}
                testID={`${p.testID}.group.${group.key}.quota`}
                modifiers={[buttonStyle("plain"), accessibilityLabel(group.quota.accessibilityLabel)]}
              >
                <HStack spacing={4}>
                  {group.quota.groups.map((item, index) => (
                    <HStack key={item.id} spacing={4}>
                      {index > 0 ? (
                        <Text modifiers={[font({ textStyle: "caption" }), foregroundStyle(colors.textTertiary)]}>
                          ·
                        </Text>
                      ) : null}
                      <Text modifiers={[font({ textStyle: "caption" }), foregroundStyle(colors.textTertiary)]}>
                        {item.label}
                      </Text>
                      {item.statusText ? (
                        <>
                          <Text modifiers={[font({ textStyle: "caption" }), foregroundStyle(colors.textTertiary)]}>
                            ·
                          </Text>
                          <Text modifiers={[font({ textStyle: "caption" }), foregroundStyle(colors.textTertiary)]}>
                            {item.statusText}
                          </Text>
                        </>
                      ) : (
                        <Text
                          modifiers={[
                            font({ textStyle: "caption" }),
                            foregroundStyle(
                              item.level === "crit"
                                ? colors.quotaBarCrit
                                : item.level === "warn"
                                  ? colors.quotaBarWarn
                                  : colors.textSecondary,
                            ),
                          ]}
                        >
                          {`${item.remaining}%`}
                        </Text>
                      )}
                    </HStack>
                  ))}
                </HStack>
              </Button>
            </HStack>
          ) : group.quota?.summary ? (
            <HStack spacing={8}>
              <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textTertiary)]}>
                {group.title}
              </Text>
              <Spacer />
              <Button
                onPress={() => setPage("sources")}
                testID={`${p.testID}.group.${group.key}.quota`}
                modifiers={[
                  buttonStyle("plain"),
                  accessibilityLabel(group.quota.accessibilityLabel),
                ]}
              >
                <HStack spacing={4}>
                  <Text
                    modifiers={[
                      font({ textStyle: "caption" }),
                      foregroundStyle(
                        group.quota.statusText ? colors.textTertiary : colors.textSecondary,
                      ),
                    ]}
                  >
                    {group.quota.statusText
                      ? group.quota.statusText
                      : typeof group.quota.remaining === "number"
                        ? `${group.quota.remaining}%`
                        : group.quota.summary}
                  </Text>
                  {group.quota.expiringLeft !== undefined && (
                    <RNHostView matchContents>
                      <QuotaLeftPie percent={group.quota.expiringLeft} testID={`${p.testID}.group.${group.key}.quota.expiring`} />
                    </RNHostView>
                  )}
                  {!group.quota.statusText && group.quota.reset ? (
                    <HStack spacing={4}>
                      <Text modifiers={[font({ textStyle: "caption" }), foregroundStyle(colors.textSecondary)]}>
                        · {group.quota.reset.remaining}%
                      </Text>
                      {!!group.quota.resetParts?.[0] && (
                        <Text modifiers={[font({ textStyle: "caption" }), foregroundStyle(colors.textSecondary)]}>
                          {group.quota.resetParts[0]}
                        </Text>
                      )}
                      <Text
                        modifiers={[
                          font({ textStyle: "caption" }),
                          foregroundStyle(
                            group.quota.reset.level === "crit"
                              ? colors.quotaBarCrit
                              : group.quota.reset.level === "warn"
                                ? colors.quotaBarWarn
                                : colors.textSecondary,
                          ),
                        ]}
                      >
                        {group.quota.reset.time}
                      </Text>
                      {!!group.quota.resetParts?.[1] && (
                        <Text modifiers={[font({ textStyle: "caption" }), foregroundStyle(colors.textSecondary)]}>
                          {group.quota.resetParts[1]}
                        </Text>
                      )}
                    </HStack>
                  ) : null}
                </HStack>
              </Button>
            </HStack>
          ) : undefined}
        >
          {group.rows.flatMap((row) => [
            renderPluginEngineRow(group.key, row),
            // 有行尾的强度按钮时不再在已选中那一行下面重复一个强度菜单。
            !p.pluginEngines?.onOptions && !(p.pluginEngines?.onQuickEffort && row.efforts.length >= 2) && row.selected && !row.favorite && row.efforts.length ? (
              <Picker
                key={`${row.key}:effort`}
                label={t("models.options.reasoningEffort")}
                selection={row.effort ?? row.efforts[0]!}
                onSelectionChange={(effort: string) => {
                  const next = row.efforts.find((item) => item === effort);
                  if (next) p.pluginEngines?.onSelect(row, next);
                }}
                modifiers={[pickerStyle("menu"), disabled(p.busy)]}
                testID={`${p.testID}.pluginEngine.${row.key}.effort`}
              >
                {row.efforts.map((effort) => (
                  <Text key={effort} modifiers={[tag(effort)]}>
                    {level(effort)}
                  </Text>
                ))}
              </Picker>
            ) : null,
          ])}
        </Section>
      ))}
      {otherGroups.map(renderModelGroup)}
      {p.otherModels && (
        <Section>
          <ComposerNativeRow title={t("models.picker.otherModels", { count: p.otherModels.count })}
            accessory={mark(p.otherModels.expanded ? ChevronDown : ChevronRight)}
            onPress={p.otherModels.onToggle} testID={`${p.testID}.otherModels`} />
        </Section>
      )}
      {p.otherModels?.groups.map(renderModelGroup)}
      {!p.otherModels && !p.groups.length && !p.pluginEngines?.groups.length && !p.modelGroups?.rows.length ? (
        <Section>
          <Text modifiers={[foregroundStyle(colors.textSecondary)]}>
            {p.loading ? t("models.picker.loadingDefault") : p.emptyHint}
          </Text>
        </Section>
      ) : null}
    </>
  );
  const sourceRow = (item: (typeof p.filters)[number]) => (
    <ComposerNativeRow
      key={item.id}
      title={item.remote?.providerLabel ?? item.label}
      subtitle={[item.quota?.label, item.sourceUnavailableReason].filter(Boolean).join(" · ")}
      subtitleContent={item.sourceUnavailableReason ? (
        <VStack alignment="leading" spacing={2}>
          {item.quota?.label ? (
            <Text modifiers={[font({ textStyle: "caption" }), foregroundStyle(colors.textSecondary)]}>{item.quota.label}</Text>
          ) : null}
          <Text modifiers={[font({ textStyle: "footnote" }), foregroundStyle(colors.textSecondary)]}>
            {item.sourceUnavailableReason}
          </Text>
        </VStack>
      ) : undefined}
      testID={`${p.testID}.source.${item.id}`}
      selected={p.filter === item.id}
      selectionIcon={mark(Check)}
      leading={
        item.providerMark || item.pluginEngineMark ? (
          <VStack spacing={2}>
            <NativeMark>
              <ProviderSourceMark filter={item} />
            </NativeMark>
            {typeof item.quota?.remaining === 'number' ? (
              <RNHostView matchContents>
                <ModelQuotaBar
                  remaining={item.quota.remaining}
                  cycleRemaining={item.quota.cycleRemaining ?? item.quota.mixed?.cycleRemaining}
                  label={item.quota.label}
                  expiringLeft={item.quota.mixed?.expiringLeft}
                  testID={`${p.testID}.source.${item.id}.quota`}
                />
              </RNHostView>
            ) : null}
            {item.quota?.members?.map((member, index) => typeof member.remaining === 'number' ? (
              <RNHostView matchContents key={index}>
                <ModelQuotaBar remaining={member.remaining} cycleRemaining={member.cycleRemaining} label={member.label}
                  testID={`${p.testID}.source.${item.id}.quota.${index}`} />
              </RNHostView>
            ) : null)}
          </VStack>
        ) : (
          mark(
            item.id === "favorites" ? Star : item.id === MODEL_GROUPS_FILTER_ID ? Sparkles : LayoutGrid,
            item.id === "favorites" && p.filter === "favorites",
          )
        )
      }
      onPress={() => {
        p.onFilter(item.id);
        setPage(null);
      }}
    />
  );
  // 来源页分块:被控电脑自己的格一块,其他电脑每台一块。
  const sourceGroups = groupSourceFilters(p.filters);
  return (
    <ComposerSheet
      nativeContent
      visible={p.visible}
      onClosed={p.onClosed}
      onClose={p.onClose}
      onBack={page ? () => setPage(null) : p.onBack}
      backLabel={t("models.picker.backToModels")}
      title={
        page === "sources"
          ? t("models.unified.source")
          : page === "harness"
            ? t("models.unified.harness")
            : p.title
      }
      testID={p.testID}
      nativeRoot={{
        active: !options && !pluginOptions && !page,
        header: listHeader,
        content: listContent,
        initialScrollTargetId:
          p.groups.flatMap(group =>
            group.rows.filter(row => row.selected).map(row => `${group.key}:${row.key}`)
          )[0] ??
          (p.pluginEngines?.groups ?? []).flatMap(group =>
            group.rows.filter(row => row.selected).map(row => `${group.key}:${row.key}`)
          )[0],
      }}
    >
      {p.error ? (
        <Section>
          <NativeErrorNotice message={p.error} />
        </Section>
      ) : null}
      {page === "sources" ? (
        <>
          <Section>{sourceGroups.pinned.map(sourceRow)}</Section>
          {/* 「智能路由」一块：模型组和各个合并后的供应商；合并进去的成员照常列在下面那一块。 */}
          {sourceGroups.routes.length > 0 ? (
            <Section title={p.routesTitle ?? ""}>{sourceGroups.routes.map(sourceRow)}</Section>
          ) : null}
          {sourceGroups.local.length > 0 ? <Section>{sourceGroups.local.map(sourceRow)}</Section> : null}
          {/* 其他电脑的供应商:每台电脑单独一块,块标题是电脑名。 */}
          {sourceGroups.devices.map((device) => (
            <Section key={device.deviceId} title={device.name}>
              {device.filters.map(sourceRow)}
            </Section>
          ))}
        </>
      ) : page === "harness" && options && config ? (
        <Section>
          {options.agents.map((agent) => (
            <ComposerNativeRow
              key={agent}
              title={mobileAgentLabel(agent)}
              leading={
                <NativeMark>
                  <MobileAgentMark
                    agentKind={agent}
                    color={colors.textSecondary}
                  />
                </NativeMark>
              }
              selected={config.agent === agent}
              selectionIcon={mark(Check)}
              disabled={p.busy}
              onPress={() => {
                const cap = options.row.entry.capabilities[agent];
                if (!cap) return;
                options.onChange({
                  ...config,
                  agent,
                  modelId: cap.wireModelId,
                  effort: cap.defaultEffort ?? cap.efforts[0] ?? "",
                  fast: false,
                });
                setPage(null);
              }}
            />
          ))}
        </Section>
      ) : options && config ? (
        <>
          <Section>
            <Text
              modifiers={[
                foregroundStyle(colors.textSecondary),
                font({ textStyle: "footnote" }),
              ]}
            >
              {options.context}
            </Text>
          </Section>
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
          {options.editingFavorite ? (
            <Section>
              <Text
                modifiers={[
                  font({ textStyle: "footnote" }),
                  foregroundStyle(colors.textSecondary),
                ]}
              >
                {t("models.unified.editFavoriteHint")}
              </Text>
            </Section>
          ) : null}
          <Section>
            <ComposerNativeRow
              title={t("models.unified.harness")}
              subtitle={mobileAgentLabel(config.agent)}
              leading={
                <NativeMark>
                  <MobileAgentMark
                    agentKind={config.agent}
                    color={colors.textSecondary}
                  />
                </NativeMark>
              }
              onPress={() => setPage("harness")}
              disabled={p.busy}
              testID={`${p.testID}.harness`}
            />
            {options.row.entry.capabilities[config.agent]?.efforts.length ? (
              <Picker
                label={t("models.options.reasoningEffort")}
                selection={config.effort}
                onSelectionChange={(effort: string) =>
                  options.onChange({ ...config, effort })
                }
                modifiers={[pickerStyle("menu"), disabled(p.busy)]}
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
                selection={
                  config.fast === "ultrafast"
                    ? "ultrafast"
                    : config.fast
                      ? "fast"
                      : "standard"
                }
                onSelectionChange={(value: string) =>
                  options.onChange({
                    ...config,
                    fast:
                      value === "ultrafast" ? "ultrafast" : value === "fast",
                  })
                }
                modifiers={[pickerStyle("menu"), disabled(p.busy)]}
                testID={`${p.testID}.speed`}
              >
                {(["standard", "fast", "ultrafast"] as const).map((value) => (
                  <Text key={value} modifiers={[tag(value)]}>
                    {t(`models.options.speed.${value}`)}
                  </Text>
                ))}
              </Picker>
            ) : options.fastCapable ? (
              <HStack>
                {mark(Zap, true)}
                <Toggle
                  label={t("models.options.fastMode")}
                  isOn={!!config.fast}
                  onIsOnChange={(fast) => options.onChange({ ...config, fast })}
                  modifiers={[disabled(p.busy), tint(colors.inputCaret)]}
                  testID={`${p.testID}.fast`}
                />
              </HStack>
            ) : null}
          </Section>
          {!options.editingFavorite ? (
            <Section>
              <Text
                testID={`${p.testID}.configState`}
                modifiers={[
                  font({ textStyle: "footnote" }),
                  foregroundStyle(colors.textSecondary),
                ]}
              >
                {t(
                  options.canReset
                    ? "models.unified.customized"
                    : "models.unified.usingRecommended",
                )}
              </Text>
              {options.canReset ? (
                <ComposerNativeRow
                  title={t("models.unified.restoreRecommended")}
                  onPress={options.onReset}
                  disabled={p.busy}
                  testID={`${p.testID}.reset`}
                />
              ) : null}
              <Text
                modifiers={[
                  font({ textStyle: "footnote" }),
                  foregroundStyle(colors.textSecondary),
                ]}
              >
                {t("models.unified.resetScopeHint")}
              </Text>
            </Section>
          ) : null}
          {options.price ? (
            <Section>
              <Text
                modifiers={[
                  font({ textStyle: "footnote" }),
                  foregroundStyle(colors.textSecondary),
                ]}
              >
                {options.price}
              </Text>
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
            <Section title={t("models.unified.currentConfiguration")}>
              <ComposerNativeRow
                title={t(
                  isFavorite
                    ? "models.unified.savedConfiguration"
                    : "models.unified.favoriteConfiguration",
                )}
                subtitle={options.configurationSummary}
                leading={mark(Star, isFavorite)}
                disabled={p.busy || options.favoritesDisabled}
                onPress={options.onFavorite}
                testID={`${p.testID}.favorite`}
              />
              <Text
                modifiers={[
                  font({ textStyle: "footnote" }),
                  foregroundStyle(colors.textSecondary),
                ]}
              >
                {t(
                  isFavorite
                    ? "models.unified.removeFavoriteHint"
                    : "models.unified.saveFavoriteHint",
                )}
              </Text>
            </Section>
          )}
          {options.notice ? (
            <Section>
              <Text
                testID={`${p.testID}.notice`}
                modifiers={[
                  font({ textStyle: "footnote" }),
                  foregroundStyle(colors.textSecondary),
                ]}
              >
                {options.notice}
              </Text>
            </Section>
          ) : null}
        </>
      ) : pluginOptions ? (
        <>
          <Section>
            <Text
              modifiers={[
                foregroundStyle(colors.textSecondary),
                font({ textStyle: "footnote" }),
              ]}
            >
              {pluginOptions.context}
            </Text>
          </Section>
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
          {pluginOptions.editingFavorite ? (
            <Section>
              <Text
                modifiers={[
                  font({ textStyle: "footnote" }),
                  foregroundStyle(colors.textSecondary),
                ]}
              >
                {t("models.unified.editFavoriteHint")}
              </Text>
            </Section>
          ) : null}
          {pluginOptions.efforts.length > 1 ? (
            <Section>
              <Picker
                label={t("models.options.reasoningEffort")}
                selection={pluginOptions.effort ?? pluginOptions.efforts[0]!}
                onSelectionChange={(effort: string) => {
                  const next = pluginOptions.efforts.find((item) => item === effort);
                  if (next) pluginOptions.onChangeEffort(next);
                }}
                modifiers={[pickerStyle("menu"), disabled(p.busy)]}
                testID={`${p.testID}.effort`}
              >
                {pluginOptions.efforts.map((effort) => (
                  <Text key={effort} modifiers={[tag(effort)]}>
                    {level(effort)}
                  </Text>
                ))}
              </Picker>
            </Section>
          ) : null}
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
            <Section title={t("models.unified.currentConfiguration")}>
              <ComposerNativeRow
                title={t(
                  pluginOptions.isFavorite
                    ? "models.unified.savedConfiguration"
                    : "models.unified.favoriteConfiguration",
                )}
                subtitle={pluginOptions.configurationSummary}
                leading={mark(Star, pluginOptions.isFavorite)}
                disabled={p.busy || pluginOptions.favoritesDisabled}
                onPress={pluginOptions.onFavorite}
                testID={`${p.testID}.favorite`}
              />
              <Text
                modifiers={[
                  font({ textStyle: "footnote" }),
                  foregroundStyle(colors.textSecondary),
                ]}
              >
                {t(
                  pluginOptions.isFavorite
                    ? "models.unified.removeFavoriteHint"
                    : "models.unified.saveFavoriteHint",
                )}
              </Text>
            </Section>
          )}
          {pluginOptions.notice ? (
            <Section>
              <Text
                testID={`${p.testID}.notice`}
                modifiers={[
                  font({ textStyle: "footnote" }),
                  foregroundStyle(colors.textSecondary),
                ]}
              >
                {pluginOptions.notice}
              </Text>
            </Section>
          ) : null}
        </>
      ) : null}
    </ComposerSheet>
  );
}
