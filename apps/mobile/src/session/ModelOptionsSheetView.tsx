import { orderEffortsForDisplay } from "@cindy/model-providers/effort-resolution";
import { Pressable, StyleSheet, View } from "react-native";
import { useTranslation } from "react-i18next";
import { Text } from "@/components/AppText";
import { Check } from "lucide-react-native";
import { NativeSwitch } from "@/platform/chrome";
import { mobileInteractionStyles } from "@/components/mobileInteractionStyles";

import type { MobileAgentCapabilities } from "@/session/agentCapabilities";
import type { MobileModelPricingMap } from "@/device-link/mobileMakerTransport";
import type { ProviderView } from "@cindy/model-providers/registry";
import type { AgentKind } from "@cindy/model-providers/types";
import type { MobileModelMemoryAccessors } from "@/session/draftModelMemory";
import { useDraftModelMemoryVersion } from "@/session/draftModelMemory";
import {
  buildRowMetaLine,
  effortLabelFor,
  presentPickerPrice,
  rowEffortOf,
  rowFastOn,
  type PickerRowModel,
} from "@/session/modelPickerRows";
import { codexEffortDescription } from "@/session/modelQuickConfig";
import {
  iconSize,
  iconStroke,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";
import { fontWeight, lineHeight, spacing, typeScale } from "@/theme/tokens";

export interface ModelOptionsSheetViewProps {
  model: PickerRowModel;
  provider: ProviderView | null;
  providerId: string | null;
  displayName: string;
  contextWindow: number;
  selected: boolean;
  selectedEffort: string;
  selectedFastMode: boolean | 'ultrafast';
  onChangeSelectedEffort?(effort: string): void;
  onChangeSelectedFastMode?(enabled: boolean | 'ultrafast'): void | Promise<void>;
  modelMemory?: MobileModelMemoryAccessors;
  agentKind: AgentKind;
  capabilities: MobileAgentCapabilities | null;
  fastEditable: boolean;
  pricing?: MobileModelPricingMap | null;
  disabled?: boolean;
  testID?: string;
}

const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    headerBlock: {
      gap: spacing.xs,
      paddingBottom: spacing.sm,
      paddingTop: spacing.xs,
    },
    metaLine: {
      color: c.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    priceBlock: {
      gap: spacing.xs,
    },
    priceTitle: {
      color: c.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    priceDiscount: {
      color: c.statusDone,
      fontWeight: fontWeight.semibold,
    },
    priceAmounts: {
      color: c.textPrimary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.caption,
    },
    fastRow: {
      alignItems: "center",
      flexDirection: "row",
      justifyContent: "space-between",
      minHeight: 48,
      paddingHorizontal: spacing.sm,
    },
    fastRowLabel: {
      color: c.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
    },
    divider: {
      backgroundColor: c.border,
      height: StyleSheet.hairlineWidth,
    },
    sectionLabel: {
      color: c.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      paddingBottom: spacing.xs,
      paddingTop: spacing.lg,
    },
    effortOptionRow: {
      alignItems: "center",
      flexDirection: "row",
      gap: spacing.sm,
      minHeight: 48,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
    },
    effortOptionCopy: {
      flex: 1,
      gap: 2,
      minWidth: 0,
    },
    effortOptionText: {
      color: c.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
    },
    effortOptionDescription: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
  });

export function ModelOptionsSheetView({
  model,
  provider,
  providerId,
  displayName,
  contextWindow,
  selected,
  selectedEffort,
  selectedFastMode,
  onChangeSelectedEffort,
  onChangeSelectedFastMode,
  modelMemory,
  agentKind,
  capabilities,
  fastEditable,
  pricing = null,
  disabled = false,
  testID = "modelOptions",
}: ModelOptionsSheetViewProps) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  useDraftModelMemoryVersion();

  const metaLine = buildRowMetaLine({
    provider,
    model: {
      id: model.id,
      contextWindow,
      supportsFastMode: model.supportsFastMode,
    },
  });
  const price = presentPickerPrice({
    pricing,
    provider,
    modelId: model.id,
    agentKind,
  });
  const currentEffort = rowEffortOf({
    model,
    providerId,
    selected,
    liveEffort: selectedEffort,
    agentKind,
    memory: modelMemory,
  });
  const fastOn = rowFastOn({
    model,
    providerId,
    selected,
    liveFastMode: selectedFastMode,
    agentKind,
    fastEditable,
    memory: modelMemory,
  });

  const setEffort = (effort: string): void => {
    if (selected) {
      onChangeSelectedEffort?.(effort);
      return;
    }
    if (providerId)
      modelMemory?.setEffort(agentKind, providerId, model.id, effort);
  };
  const setFast = (enabled: boolean | 'ultrafast'): void => {
    if (selected) {
      void onChangeSelectedFastMode?.(enabled);
      return;
    }
    if (providerId)
      modelMemory?.setFast(agentKind, providerId, model.id, enabled);
  };

  const hasEfforts = model.efforts.length > 0;

  return (
    <View testID={testID}>
      {metaLine || price ? (
        <View style={styles.headerBlock}>
          {metaLine ? (
            <Text style={styles.metaLine} testID={`${testID}.meta`}>
              {metaLine}
            </Text>
          ) : null}
          {price ? (
            <View style={styles.priceBlock} testID={`${testID}.price`}>
              <Text style={styles.priceTitle}>
                {price.title}
                {price.discountLabel ? (
                  <Text style={styles.priceDiscount}>
                    {` · ${price.discountLabel}`}
                  </Text>
                ) : null}
              </Text>
              <Text
                style={styles.priceAmounts}
                testID={`${testID}.priceAmounts`}
              >
                {price.amountsLine}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}
      {fastEditable && agentKind === 'codex' && model.supportsUltrafastMode ? (
        <View>
          <Text style={styles.sectionLabel}>{t("models.options.speed.label")}</Text>
          {(["standard", "fast", "ultrafast"] as const).map(speed => {
            const value = speed === "ultrafast" ? "ultrafast" : speed === "fast";
            return (
              <Pressable
                key={speed}
                disabled={disabled}
                accessibilityRole="radio"
                accessibilityState={{ checked: fastOn === value, disabled }}
                style={styles.fastRow}
                onPress={() => setFast(value)}
              >
                <Text style={styles.fastRowLabel}>{t(`models.options.speed.${speed}`)}</Text>
                {fastOn === value ? <Check size={iconSize.action} color={colors.textPrimary} /> : null}
              </Pressable>
            );
          })}
        </View>
      ) : fastEditable ? (
        <View style={styles.fastRow}>
          <Text style={styles.fastRowLabel}>
            {t("models.options.fastMode")}
          </Text>
          <NativeSwitch
            accessibilityLabel={t("models.options.fastMode")}
            disabled={disabled}
            onValueChange={setFast}
            seedColor={colors.inputCaret}
            testID={`${testID}.fastToggle`}
            value={!!fastOn}
          />
        </View>
      ) : null}
      {fastEditable && hasEfforts ? <View style={styles.divider} /> : null}
      {hasEfforts ? (
        <>
          <Text style={styles.sectionLabel}>
            {t("models.options.reasoningEffort")}
          </Text>
          {orderEffortsForDisplay(model.efforts).map((effortId) => {
            const effortSelected = effortId === currentEffort;
            const label = effortLabelFor(model, effortId, capabilities);
            const description = codexEffortDescription(t, agentKind, model.efforts, effortId, {
              topTiersOnly: true,
            });
            return (
              <Pressable
                accessibilityLabel={t(
                  "models.options.reasoningEffortAccessibility",
                  { label: description ? `${label}, ${description}` : label },
                )}
                accessibilityRole="button"
                accessibilityState={{ selected: effortSelected, disabled }}
                disabled={disabled}
                key={effortId}
                onPress={() => setEffort(effortId)}
                style={({ pressed }) => [
                  styles.effortOptionRow,
                  pressed && mobileInteractionStyles.pressed,
                ]}
                testID={`${testID}.effortOption`}
              >
                <View style={styles.effortOptionCopy}>
                  <Text numberOfLines={1} style={styles.effortOptionText}>
                    {label}
                  </Text>
                  {description ? (
                    <Text numberOfLines={2} style={styles.effortOptionDescription}>
                      {description}
                    </Text>
                  ) : null}
                </View>
                {effortSelected ? (
                  <Check
                    color={colors.textPrimary}
                    size={iconSize.lg}
                    strokeWidth={iconStroke.medium}
                  />
                ) : null}
              </Pressable>
            );
          })}
        </>
      ) : null}
    </View>
  );
}
