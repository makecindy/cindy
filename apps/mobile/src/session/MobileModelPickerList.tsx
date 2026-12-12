import { useRef } from 'react';
import { Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { Check, SlidersHorizontal } from 'lucide-react-native';

import type { MobileAgentCapabilities, MobileModelOption } from '@/session/agentCapabilities';
import type { DeviceApiKeyStatus } from '@/device-link/deviceModelMetaCache';
import type { AgentKind } from '@cindy/model-providers/types';
import { MobileModelIconMark } from '@/session/MobileProviderMark';
import type { MobileModelMemoryAccessors } from '@/session/draftModelMemory';
import { useDraftModelMemoryVersion } from '@/session/draftModelMemory';
import { useSessionModelMirrorVersion } from '@/session/sessionModelMirror';
import {
  budgetDisabledHint,
  budgetRowDisabled,
  effortLabelFor,
  modelRowAccessibilityLabel,
  rowEffortOf,
  rowFastEditable,
  rowFastOn,
} from '@/session/modelPickerRows';
import type { ProviderModelRow } from '@/session/providerModelSections';
import { iconSize, iconStroke, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, spacing, typeScale } from '@/theme/tokens';

export interface ModelOptionsOpenTarget {
  providerId: string | null;
  modelId: string;
}

export interface MobileModelPickerListProps {
  providerRows: readonly ProviderModelRow[];
  flatOptions: readonly MobileModelOption[];
  activeModelId: string;
  activeSourceId: string | null;
  loading?: boolean;
  disabled?: boolean;
  emptyHint?: string;
  loadingHint?: string;
  onSelectProviderRow(row: ProviderModelRow): void;
  onSelectFlatModel(option: MobileModelOption): void;
  rowStyle?: StyleProp<ViewStyle>;
  testID?: string;
  agentKind?: AgentKind;
  capabilities?: MobileAgentCapabilities | null;
  selectedEffort?: string;
  selectedFastMode?: boolean | 'ultrafast';
  modelMemory?: MobileModelMemoryAccessors;
  apiKeyStatus?: DeviceApiKeyStatus;
  onOpenOptions?(target: ModelOptionsOpenTarget): void;
  onSelectedRowLayout?(y: number): void;
}

const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    group: {
      paddingTop: spacing.lg,
    },
    groupLabel: {
      color: c.textTertiary,
      fontSize: typeScale.footnote,
      fontWeight: fontWeight.semibold,
      lineHeight: lineHeight.caption,
      paddingBottom: spacing.xs,
    },
    separator: {
      backgroundColor: c.border,
      height: StyleSheet.hairlineWidth,
    },
    rowWrap: {
      alignItems: 'center',
      flexDirection: 'row',
    },
    optionRow: {
      alignItems: 'center',
      flex: 1,
      flexDirection: 'row',
      gap: spacing.md,
      minHeight: 52,
      minWidth: 0,
      paddingVertical: spacing.xs,
    },
    optionRowDisabled: {
      opacity: 0.45,
    },
    pressed: mobileInteractionStyles.pressed,
    optionMain: {
      flex: 1,
      minWidth: 0,
    },
    optionText: {
      color: c.textPrimary,
      fontSize: typeScale.body,
      fontWeight: fontWeight.medium,
      lineHeight: lineHeight.body,
    },
    metaLine: {
      color: c.textSecondary,
      fontSize: typeScale.caption,
      fontWeight: fontWeight.regular,
      lineHeight: lineHeight.caption,
    },
    optionsButton: {
      alignItems: 'center',
      height: 44,
      justifyContent: 'center',
      width: 44,
    },
    empty: {
      color: c.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.md,
      textAlign: 'center',
    },
  });

const FLAT_GROUP_ID = '__flat__';

export function MobileModelPickerList({
  providerRows,
  flatOptions,
  activeModelId,
  activeSourceId,
  loading = false,
  disabled = false,
  emptyHint,
  loadingHint,
  onSelectProviderRow,
  onSelectFlatModel,
  rowStyle,
  testID = 'modelPicker.option',
  agentKind,
  capabilities,
  selectedEffort = '',
  selectedFastMode = false,
  modelMemory,
  apiKeyStatus = 'unknown',
  onOpenOptions,
  onSelectedRowLayout,
}: MobileModelPickerListProps) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const resolvedEmptyHint = emptyHint ?? t('models.picker.emptyDefault');
  const resolvedLoadingHint = loadingHint ?? t('models.picker.loadingDefault');
  const storeVersion = useDraftModelMemoryVersion() + useSessionModelMirrorVersion();
  void storeVersion;

  const groupOffsets = useRef(new Map<string, number>());
  const selectedRowRef = useRef<{ groupId: string; y: number } | null>(null);
  const reportSelectedRow = (): void => {
    const selectedRow = selectedRowRef.current;
    if (!selectedRow || !onSelectedRowLayout) return;
    const groupY = groupOffsets.current.get(selectedRow.groupId);
    if (groupY === undefined) return;
    onSelectedRowLayout(groupY + selectedRow.y);
  };

  const hasFastModeCap = capabilities?.hasFastMode === true;
  const configEnabled = !!agentKind;

  if (providerRows.length > 0) {
    const groups = new Map<string, ProviderModelRow[]>();
    for (const row of providerRows) {
      const rows = groups.get(row.provider.id) ?? [];
      rows.push(row);
      groups.set(row.provider.id, rows);
    }
    return (
      <>
        {[...groups].map(([groupId, rows]) => {
          const provider = rows[0].provider;
          const identity =
            provider.openAiAccount?.identity?.trim() ||
            provider.subscriptionAccount?.identity?.trim();
          const groupTitle = [
            provider.name,
            identity && !provider.name.includes(identity) ? identity : null,
          ]
            .filter(Boolean)
            .join(' · ');
          return (
            <View
              key={groupId}
              onLayout={(e) => {
                groupOffsets.current.set(groupId, e.nativeEvent.layout.y);
                reportSelectedRow();
              }}
              style={styles.group}
              testID={`${testID}.group.${groupId}`}
            >
              <Text numberOfLines={1} style={styles.groupLabel}>{groupTitle}</Text>
              {rows.map((row, index) => {
          const selected = row.model.id === activeModelId && row.provider.id === activeSourceId;
          const isSubscription = row.provider.access?.kind === 'subscription';
          const rowDisabled = budgetRowDisabled(row.model.id, apiKeyStatus, row.provider);
          const fastEditable =
            configEnabled &&
            rowFastEditable({
              provider: row.provider,
              modelId: row.model.id,
              agentKind: agentKind ?? null,
              hasFastModeCap,
            });
          const rowEffort = configEnabled
            ? rowEffortOf({
                model: row.model,
                providerId: row.provider.id,
                selected,
                liveEffort: selectedEffort,
                agentKind: agentKind ?? null,
                memory: modelMemory,
              })
            : null;
          const fastOn =
            configEnabled &&
            rowFastOn({
              model: row.model,
              providerId: row.provider.id,
              selected,
              liveFastMode: selectedFastMode,
              agentKind: agentKind ?? null,
              fastEditable,
              memory: modelMemory,
            });
          const fullEffortLabel = rowEffort
            ? effortLabelFor(row.model, rowEffort, capabilities ?? null)
            : null;
          const metaLine = [
            isSubscription ? t('models.picker.subscriptionBadge') : null,
            fullEffortLabel,
            fastOn ? t(fastOn === 'ultrafast' ? 'models.options.speed.ultrafast' : 'models.options.fastMode') : null,
          ]
            .filter(Boolean)
            .join(' · ');
          const rowAccessibilityLabel = modelRowAccessibilityLabel({
            baseLabel: t('models.picker.selectProviderModelAccessibility', {
              provider: row.provider.name,
              model: row.model.displayName,
            }),
            subscriptionLabel: isSubscription ? t('models.picker.subscriptionBadge') : null,
            effortLabel: fullEffortLabel
              ? t('models.options.reasoningEffortAccessibility', { label: fullEffortLabel })
              : null,
            fastLabel: fastOn ? t(fastOn === 'ultrafast' ? 'models.options.speed.ultrafast' : 'models.options.fastMode') : null,
          });
          const hasOptions =
            configEnabled &&
            !!onOpenOptions &&
            !rowDisabled &&
            (row.model.efforts.length > 0 || fastEditable) &&
            (selected || !!modelMemory);
          return (
            <View
              key={`${row.provider.id}::${row.model.id}`}
              testID={selected ? `${testID}.selectedRow` : undefined}
              onLayout={
                selected && onSelectedRowLayout
                  ? (e) => {
                      selectedRowRef.current = { groupId, y: e.nativeEvent.layout.y };
                      reportSelectedRow();
                    }
                  : undefined
              }
            >
              {index > 0 ? <View style={styles.separator} /> : null}
              <View style={styles.rowWrap}>
                <Pressable
                  accessibilityLabel={rowAccessibilityLabel}
                  accessibilityRole="button"
                  accessibilityState={{ selected, disabled: disabled || rowDisabled }}
                  disabled={disabled || rowDisabled}
                  onPress={() => onSelectProviderRow(row)}
                  style={({ pressed }) => [
                    styles.optionRow,
                    rowStyle,
                    rowDisabled && styles.optionRowDisabled,
                    pressed && styles.pressed,
                  ]}
                  testID={testID}
                >
                  <MobileModelIconMark
                    icon={row.model.icon}
                    name={row.provider.name}
                    providerId={row.provider.id}
                    routing={row.provider.routing}
                    logoKind={row.provider.logoKind}
                    customIcon={row.provider.customIcon}
                  />
                  <View style={styles.optionMain}>
                    <Text numberOfLines={1} style={styles.optionText}>{row.model.displayName}</Text>
                    {metaLine ? (
                      <Text numberOfLines={1} style={styles.metaLine}>{metaLine}</Text>
                    ) : null}
                    {rowDisabled ? (
                      <Text style={styles.metaLine} testID={`${testID}.disabledHint`}>{budgetDisabledHint()}</Text>
                    ) : null}
                  </View>
                  {selected ? <Check color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.medium} /> : null}
                </Pressable>
                {hasOptions ? (
                  <Pressable
                    accessibilityLabel={t('models.picker.configureAccessibility', { model: row.model.displayName })}
                    accessibilityRole="button"
                    disabled={disabled}
                    onPress={() => onOpenOptions({ providerId: row.provider.id, modelId: row.model.id })}
                    style={({ pressed }) => [styles.optionsButton, pressed && styles.pressed]}
                    testID={`${testID}.optionsButton`}
                  >
                    <SlidersHorizontal color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
                  </Pressable>
                ) : null}
              </View>
            </View>
          );
              })}
            </View>
          );
        })}
      </>
    );
  }

  if (flatOptions.length > 0) {
    return (
      <View
        onLayout={(e) => {
          groupOffsets.current.set(FLAT_GROUP_ID, e.nativeEvent.layout.y);
          reportSelectedRow();
        }}
        style={styles.group}
        testID={`${testID}.group.${FLAT_GROUP_ID}`}
      >
        {flatOptions.map((option, index) => {
          const selected = option.id === activeModelId;
          const fastEditable = configEnabled && hasFastModeCap && option.supportsFastMode === true;
          const hasOptions =
            configEnabled &&
            !!onOpenOptions &&
            selected &&
            (option.efforts.length > 0 || fastEditable);
          const rowEffort = configEnabled
            ? rowEffortOf({
                model: option,
                providerId: null,
                selected,
                liveEffort: selectedEffort,
                agentKind: agentKind ?? null,
              })
            : null;
          const fullEffortLabel = rowEffort
            ? effortLabelFor(option, rowEffort, capabilities ?? null)
            : null;
          const fastOn = fastEditable && selected && selectedFastMode;
          const metaLine = [fullEffortLabel, fastOn ? t(fastOn === 'ultrafast' ? 'models.options.speed.ultrafast' : 'models.options.fastMode') : null]
            .filter(Boolean)
            .join(' · ');
          const rowAccessibilityLabel = modelRowAccessibilityLabel({
            baseLabel: t('models.picker.selectModelAccessibility', { model: option.label }),
            effortLabel: fullEffortLabel
              ? t('models.options.reasoningEffortAccessibility', { label: fullEffortLabel })
              : null,
            fastLabel: fastOn ? t(fastOn === 'ultrafast' ? 'models.options.speed.ultrafast' : 'models.options.fastMode') : null,
          });
          return (
            <View
              key={option.id}
              testID={selected ? `${testID}.selectedRow` : undefined}
              onLayout={
                selected && onSelectedRowLayout
                  ? (e) => {
                      selectedRowRef.current = { groupId: FLAT_GROUP_ID, y: e.nativeEvent.layout.y };
                      reportSelectedRow();
                    }
                  : undefined
              }
            >
              {index > 0 ? <View style={styles.separator} /> : null}
              <View style={styles.rowWrap}>
                <Pressable
                  accessibilityLabel={rowAccessibilityLabel}
                  accessibilityRole="button"
                  accessibilityState={{ selected, disabled }}
                  disabled={disabled}
                  onPress={() => onSelectFlatModel(option)}
                  style={({ pressed }) => [styles.optionRow, rowStyle, pressed && styles.pressed]}
                  testID={testID}
                >
                  <View style={styles.optionMain}>
                    <Text numberOfLines={1} style={styles.optionText}>{option.label}</Text>
                    {metaLine ? (
                      <Text numberOfLines={1} style={styles.metaLine}>{metaLine}</Text>
                    ) : null}
                  </View>
                  {selected ? <Check color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.medium} /> : null}
                </Pressable>
                {hasOptions ? (
                  <Pressable
                    accessibilityLabel={t('models.picker.configureAccessibility', { model: option.label })}
                    accessibilityRole="button"
                    disabled={disabled}
                    onPress={() => onOpenOptions({ providerId: null, modelId: option.id })}
                    style={({ pressed }) => [styles.optionsButton, pressed && styles.pressed]}
                    testID={`${testID}.optionsButton`}
                  >
                    <SlidersHorizontal color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
                  </Pressable>
                ) : null}
              </View>
            </View>
          );
        })}
      </View>
    );
  }

  return <Text style={styles.empty}>{loading ? resolvedLoadingHint : resolvedEmptyHint}</Text>;
}
