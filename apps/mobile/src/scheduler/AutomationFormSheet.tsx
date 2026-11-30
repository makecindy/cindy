import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Globe,
  Monitor,
  Repeat,
} from 'lucide-react-native';
import type {
  RemoteSchedule,
  RemoteScheduleWriteInput,
} from '@cindy/maker-shared/schedule-types';
import { Text, TextInput } from '@/components/AppText';
import { ErrorNotice } from '@/components/ErrorNotice';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { formatRemoteError } from '@/device-link/remoteStatus';
import {
  NativePullDownMenu,
  NativeSwitch,
  usesNativePullDownMenu,
  type NativePullDownAction,
} from '@/platform/chrome';
import { SheetModal } from '@/session/SheetModal';
import { SheetSurface } from '@/session/SheetSurface';
import {
  computeContextSheetSnapHeights,
  type ContextSheetSnap,
} from '@/session/contextSheetModel';
import { monoFont } from '@/theme/monoFont';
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
import { automationsPresentationLocalizer } from './automationsLocalizer';
import {
  ALL_INTERVAL_OPTION_MINUTES,
  CLOCK_HOURS,
  CLOCK_MINUTE_STEPS,
  QUICK_CLOCK_PRESETS,
  QUICK_INTERVAL_MINUTES,
  buildValidatedAutomationWriteInput,
  createInitialAutomationFormState,
  parseClockParts,
  type AutomationCadencePreset,
  type AutomationHostTarget,
} from './automationsModel';

const PRESETS: readonly AutomationCadencePreset[] = [
  'daily',
  'weekdays',
  'interval',
  'manual',
  'custom',
];

const COMMON_TIMEZONES: readonly string[] = [
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Tokyo',
  'Asia/Seoul',
  'Asia/Singapore',
  'UTC',
  'Europe/London',
  'Europe/Berlin',
  'America/New_York',
  'America/Los_Angeles',
];

const SEGMENT_HIT_SLOP = { top: 6, bottom: 6, left: 2, right: 2 };
const CHIP_HIT_SLOP = { top: 6, bottom: 6, left: 2, right: 2 };

export interface AutomationFormSheetProps {
  visible: boolean;
  mode: 'create' | 'edit';
  initialSchedule?: RemoteSchedule | null;
  initialDeviceId?: string;
  targets: readonly AutomationHostTarget[];
  onSubmit(deviceId: string, payload: RemoteScheduleWriteInput): Promise<void>;
  onClose(): void;
}

interface DropdownOption {
  value: string;
  label: string;
}

/**
 * Reusable dropdown selector row inside form cards:
 * - Uses `NativePullDownMenu` (iOS UIMenu / Android AnchoredPullDownMenu) when available.
 * - Falls back cleanly to an inline expandable radio list when native pull-down menus are unavailable.
 */
function FormDropdownRow({
  icon,
  label,
  valueLabel,
  value,
  options,
  disabled = false,
  onSelect,
  testID,
  optionTestIDPrefix,
}: {
  icon?: ReactNode;
  label?: string;
  valueLabel: string;
  value: string;
  options: readonly DropdownOption[];
  disabled?: boolean;
  onSelect(value: string): void;
  testID?: string;
  optionTestIDPrefix?: string;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [expanded, setExpanded] = useState(false);
  const native = usesNativePullDownMenu();
  const interactive = !disabled && options.length > 1;

  const actions = useMemo<NativePullDownAction[]>(
    () =>
      options.map((opt) => ({
        id: opt.value,
        title: opt.label,
        state: opt.value === value ? 'on' : 'off',
      })),
    [options, value],
  );

  const handleSelect = (nextValue: string) => {
    setExpanded(false);
    onSelect(nextValue);
  };

  const Chevron = !native && expanded ? ChevronUp : ChevronDown;
  const trigger = (
    <Pressable
      accessibilityLabel={label ? `${label}: ${valueLabel}` : valueLabel}
      accessibilityRole="button"
      accessibilityState={{ disabled: !interactive, expanded: !native && expanded }}
      disabled={!interactive}
      onPress={() => {
        if (!native && interactive) setExpanded((prev) => !prev);
      }}
      style={({ pressed }) => [styles.dropdownTrigger, pressed && interactive && styles.pressed]}
      testID={testID}
    >
      {icon}
      {label ? (
        <>
          <Text style={styles.dropdownLabel}>{label}</Text>
          <Text style={styles.dropdownValueRight} numberOfLines={1}>{valueLabel}</Text>
        </>
      ) : (
        <Text style={styles.dropdownValuePrimary} numberOfLines={1}>{valueLabel}</Text>
      )}
      {interactive ? (
        <Chevron color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
      ) : null}
    </Pressable>
  );

  return (
    <View>
      {interactive && native ? (
        <NativePullDownMenu actions={actions} onAction={handleSelect}>
          {trigger}
        </NativePullDownMenu>
      ) : (
        trigger
      )}
      {!native && expanded && interactive ? (
        <View style={styles.inlineDropdownList}>
          {options.map((opt) => {
            const checked = opt.value === value;
            return (
              <Pressable
                key={opt.value}
                accessibilityRole="radio"
                accessibilityState={{ checked }}
                onPress={() => handleSelect(opt.value)}
                style={({ pressed }) => [styles.inlineDropdownOption, pressed && styles.pressed]}
                testID={optionTestIDPrefix ? `${optionTestIDPrefix}.${opt.value}` : undefined}
              >
                <Text
                  style={[
                    styles.inlineDropdownOptionText,
                    checked && styles.inlineDropdownOptionTextSelected,
                  ]}
                  numberOfLines={1}
                >
                  {opt.label}
                </Text>
                {checked ? (
                  <Check color={colors.textPrimary} size={iconSize.md} strokeWidth={iconStroke.regular} />
                ) : null}
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

/** Compact pill dropdown used for side-by-side hour/minute selection with zero keyboard input. */
function CompactPillDropdown({
  accessibilityLabel,
  valueLabel,
  value,
  options,
  onSelect,
  testID,
  optionTestIDPrefix,
}: {
  accessibilityLabel: string;
  valueLabel: string;
  value: string;
  options: readonly DropdownOption[];
  onSelect(value: string): void;
  testID?: string;
  optionTestIDPrefix?: string;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [expanded, setExpanded] = useState(false);
  const native = usesNativePullDownMenu();

  const actions = useMemo<NativePullDownAction[]>(
    () =>
      options.map((opt) => ({
        id: opt.value,
        title: opt.label,
        state: opt.value === value ? 'on' : 'off',
      })),
    [options, value],
  );

  const handleSelect = (nextValue: string) => {
    setExpanded(false);
    onSelect(nextValue);
  };

  const trigger = (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ expanded: !native && expanded }}
      hitSlop={CHIP_HIT_SLOP}
      onPress={() => {
        if (!native) setExpanded((prev) => !prev);
      }}
      style={({ pressed }) => [styles.timePill, pressed && styles.pressed]}
      testID={testID}
    >
      <Text style={styles.timePillText}>{valueLabel}</Text>
      <ChevronDown color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
    </Pressable>
  );

  return (
    <View style={styles.timePillWrap}>
      {native ? (
        <NativePullDownMenu actions={actions} onAction={handleSelect}>
          {trigger}
        </NativePullDownMenu>
      ) : (
        trigger
      )}
      {!native && expanded ? (
        <View style={styles.inlineChipGrid}>
          {options.map((opt) => {
            const checked = opt.value === value;
            return (
              <Pressable
                key={opt.value}
                accessibilityRole="radio"
                accessibilityState={{ checked }}
                onPress={() => handleSelect(opt.value)}
                style={({ pressed }) => [
                  styles.inlineChipItem,
                  checked && styles.inlineChipItemSelected,
                  pressed && styles.pressed,
                ]}
                testID={optionTestIDPrefix ? `${optionTestIDPrefix}.${opt.value}` : undefined}
              >
                <Text
                  style={[
                    styles.inlineChipItemText,
                    checked && styles.inlineChipItemTextSelected,
                  ]}
                >
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

export function AutomationFormSheet({
  visible,
  mode,
  initialSchedule,
  initialDeviceId,
  targets,
  onSubmit,
  onClose,
}: AutomationFormSheetProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();

  const onlineTargets = useMemo(
    () => targets.filter((item) => item.online),
    [targets],
  );

  const [snap, setSnap] = useState<ContextSheetSnap>('full');
  const [selectedDeviceId, setSelectedDeviceId] = useState('');
  const [draft, setDraft] = useState(() => createInitialAutomationFormState(initialSchedule).draft);
  const [cadence, setCadence] = useState(() => createInitialAutomationFormState(initialSchedule).cadence);
  const [cadenceTouched, setCadenceTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    setSnap('full');
    const initial = createInitialAutomationFormState(mode === 'edit' ? initialSchedule : null);
    setDraft(initial.draft);
    setCadence(initial.cadence);
    setCadenceTouched(false);
    setErrorText(null);
    setSaving(false);

    if (mode === 'edit' && initialDeviceId) {
      setSelectedDeviceId(initialDeviceId);
    } else if (initialDeviceId && onlineTargets.some((item) => item.deviceId === initialDeviceId)) {
      setSelectedDeviceId(initialDeviceId);
    } else {
      setSelectedDeviceId(onlineTargets[0]?.deviceId ?? initialDeviceId ?? '');
    }
  }, [visible, mode, initialSchedule, initialDeviceId, onlineTargets]);

  const heights = useMemo(
    () =>
      computeContextSheetSnapHeights({
        screenHeight: height,
        safeAreaTopInset: insets.top,
      }),
    [height, insets.top],
  );

  const isScriptMode = draft.executionMode === 'script';
  const targetName = targets.find((item) => item.deviceId === selectedDeviceId)?.deviceName ?? '';

  const deviceOptions = useMemo<DropdownOption[]>(
    () =>
      onlineTargets.map((target) => ({
        value: target.deviceId,
        label: target.deviceName,
      })),
    [onlineTargets],
  );

  const clockParts = useMemo(() => parseClockParts(cadence.clock), [cadence.clock]);

  const hourOptions = useMemo<DropdownOption[]>(
    () =>
      CLOCK_HOURS.map((hour) => ({
        value: hour,
        label: t('automations.form.hourLabel', { value: hour }),
      })),
    [t],
  );

  const minuteOptions = useMemo<DropdownOption[]>(() => {
    const steps = CLOCK_MINUTE_STEPS.includes(clockParts.minute)
      ? [...CLOCK_MINUTE_STEPS]
      : [...CLOCK_MINUTE_STEPS, clockParts.minute].sort();
    return steps.map((minute) => ({
      value: minute,
      label: t('automations.form.minuteLabel', { value: minute }),
    }));
  }, [clockParts.minute, t]);

  const formatIntervalLabel = (minutes: number) => {
    if (minutes >= 60 && minutes % 60 === 0) {
      return t('automations.form.intervalHourChip', { count: minutes / 60 });
    }
    return t('automations.form.intervalChip', { count: minutes });
  };

  const intervalDropdownOptions = useMemo<DropdownOption[]>(() => {
    const currentNumeric = Number(cadence.intervalMinutes);
    const values =
      Number.isInteger(currentNumeric) &&
      currentNumeric > 0 &&
      !ALL_INTERVAL_OPTION_MINUTES.includes(currentNumeric)
        ? [...ALL_INTERVAL_OPTION_MINUTES, currentNumeric].sort((a, b) => a - b)
        : [...ALL_INTERVAL_OPTION_MINUTES];
    return values.map((minutes) => ({
      value: String(minutes),
      label: formatIntervalLabel(minutes),
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cadence.intervalMinutes, t]);

  const timezoneOptions = useMemo<DropdownOption[]>(() => {
    const set = new Set<string>(COMMON_TIMEZONES);
    if (draft.timezone.trim()) set.add(draft.timezone.trim());
    return Array.from(set).map((tz) => ({ value: tz, label: tz }));
  }, [draft.timezone]);

  const activeIntervalMinutes = Number(cadence.intervalMinutes) || 15;

  const handleSave = async () => {
    if (saving) return;
    if (!selectedDeviceId) {
      setErrorText(t('automations.form.selectComputerRequired'));
      return;
    }
    const validated = buildValidatedAutomationWriteInput({
      draft,
      cadence,
      cadenceTouched,
      localizer: automationsPresentationLocalizer,
      invalidClockMessage: t('automations.form.invalidTime'),
    });
    if (!validated.ok) {
      setErrorText(validated.message);
      return;
    }
    setSaving(true);
    setErrorText(null);
    try {
      await onSubmit(selectedDeviceId, validated.payload);
      onClose();
    } catch (err) {
      setErrorText(formatRemoteError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SheetModal
      nativePresentation
      visible={visible}
      onRequestClose={saving ? () => undefined : onClose}
      onBackdropPress={saving ? () => undefined : onClose}
    >
      <SheetSurface
        title={t(mode === 'edit' ? 'automations.form.editTitle' : 'automations.form.createTitle')}
        onClose={saving ? () => undefined : onClose}
        heights={heights}
        snap={snap}
        onSnapChange={setSnap}
        bottomInset={insets.bottom}
        testID="automations.formSheet"
        footer={
          <View style={styles.footer}>
            <MainWindowActionButton
              action={{
                label: t(saving ? 'automations.form.saving' : mode === 'edit' ? 'automations.form.save' : 'automations.form.create'),
                tone: 'primary',
                busy: saving,
                disabled: saving || !selectedDeviceId,
                onPress: () => void handleSave(),
                testID: 'automations.form.submit',
              }}
              style={styles.submitButton}
            />
          </View>
        }
      >
        <View style={styles.content}>
          {errorText ? <ErrorNotice message={errorText} testID="automations.form.error" /> : null}

          {targetName || onlineTargets.length > 0 ? (
            <View style={styles.section}>
              <Text style={styles.sectionLabel}>{t('automations.form.computer')}</Text>
              <View style={styles.card}>
                <FormDropdownRow
                  icon={<Monitor color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />}
                  valueLabel={targetName || onlineTargets[0]?.deviceName || ''}
                  value={selectedDeviceId}
                  options={deviceOptions}
                  disabled={mode === 'edit' || onlineTargets.length <= 1}
                  onSelect={setSelectedDeviceId}
                  testID="automations.form.deviceDropdown"
                  optionTestIDPrefix="automations.form.device"
                />
              </View>
            </View>
          ) : null}

          <View style={styles.section}>
            <Text style={styles.sectionLabel}>{t('automations.form.basics')}</Text>
            <View style={styles.card}>
              <View style={styles.fieldBlock}>
                <Text style={styles.fieldLabel}>{t('automations.form.name')}</Text>
                <TextInput
                  value={draft.name}
                  onChangeText={(name) => setDraft((prev) => ({ ...prev, name }))}
                  placeholder={t('automations.form.namePlaceholder')}
                  placeholderTextColor={colors.textPlaceholder}
                  style={styles.input}
                  testID="automations.form.name"
                  returnKeyType="next"
                />
              </View>
              <View style={styles.divider} />
              <View style={styles.fieldBlock}>
                <Text style={styles.fieldLabel}>{t('automations.form.prompt')}</Text>
                <TextInput
                  value={draft.prompt}
                  onChangeText={(prompt) => setDraft((prev) => ({ ...prev, prompt }))}
                  placeholder={t('automations.form.promptPlaceholder')}
                  placeholderTextColor={colors.textPlaceholder}
                  multiline
                  textAlignVertical="top"
                  style={[styles.input, styles.multilineInput]}
                  testID="automations.form.prompt"
                />
              </View>
            </View>
            {isScriptMode ? (
              <Text style={styles.sectionFooter}>{t('automations.form.scriptModeHint')}</Text>
            ) : null}
          </View>

          <View style={styles.section}>
            <Text style={styles.sectionLabel}>{t('automations.form.schedule')}</Text>
            <View style={styles.segmentedBar} accessibilityRole="tablist">
              {PRESETS.map((preset) => {
                const isSelected = cadence.preset === preset;
                return (
                  <Pressable
                    key={preset}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: isSelected }}
                    hitSlop={SEGMENT_HIT_SLOP}
                    onPress={() => {
                      setCadenceTouched(true);
                      setCadence((prev) => ({
                        ...prev,
                        preset,
                        intervalMinutes: preset === 'interval' && !prev.intervalMinutes ? '15' : prev.intervalMinutes,
                      }));
                    }}
                    style={({ pressed }) => [
                      styles.segmentItem,
                      isSelected && styles.segmentItemSelected,
                      pressed && styles.pressed,
                    ]}
                    testID={`automations.form.preset.${preset}`}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.segmentLabel,
                        isSelected && styles.segmentLabelSelected,
                      ]}
                    >
                      {t(`automations.form.presets.${preset}`)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {cadence.preset === 'daily' || cadence.preset === 'weekdays' ? (
              <View style={styles.card}>
                <View style={styles.quickOptionSection}>
                  <View style={styles.quickGrid}>
                    {QUICK_CLOCK_PRESETS.map((presetClock) => {
                      const selected = cadence.clock.trim() === presetClock;
                      return (
                        <Pressable
                          key={presetClock}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          hitSlop={CHIP_HIT_SLOP}
                          onPress={() => {
                            setCadenceTouched(true);
                            setCadence((prev) => ({ ...prev, clock: presetClock }));
                          }}
                          style={({ pressed }) => [
                            styles.quickOptionChip,
                            selected && styles.quickOptionChipSelected,
                            pressed && styles.pressed,
                          ]}
                          testID={`automations.form.clockPreset.${presetClock}`}
                        >
                          <Text
                            style={[
                              styles.quickOptionText,
                              selected && styles.quickOptionTextSelected,
                            ]}
                          >
                            {presetClock}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>

                <View style={styles.divider} />

                <View style={styles.timePickerRow}>
                  <View style={styles.timePickerLeading}>
                    <Clock color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                    <Text style={styles.dropdownLabel}>{t('automations.form.selectTime')}</Text>
                  </View>
                  <View style={styles.timePickerControls}>
                    <CompactPillDropdown
                      accessibilityLabel={t('automations.form.hourLabel', { value: clockParts.hour })}
                      valueLabel={t('automations.form.hourLabel', { value: clockParts.hour })}
                      value={clockParts.hour}
                      options={hourOptions}
                      onSelect={(nextHour) => {
                        setCadenceTouched(true);
                        setCadence((prev) => ({
                          ...prev,
                          clock: `${nextHour}:${parseClockParts(prev.clock).minute}`,
                        }));
                      }}
                      testID="automations.form.clockHour"
                      optionTestIDPrefix="automations.form.clockHourOption"
                    />
                    <Text style={styles.timeColon}>:</Text>
                    <CompactPillDropdown
                      accessibilityLabel={t('automations.form.minuteLabel', { value: clockParts.minute })}
                      valueLabel={t('automations.form.minuteLabel', { value: clockParts.minute })}
                      value={clockParts.minute}
                      options={minuteOptions}
                      onSelect={(nextMinute) => {
                        setCadenceTouched(true);
                        setCadence((prev) => ({
                          ...prev,
                          clock: `${parseClockParts(prev.clock).hour}:${nextMinute}`,
                        }));
                      }}
                      testID="automations.form.clockMinute"
                      optionTestIDPrefix="automations.form.clockMinuteOption"
                    />
                  </View>
                </View>
              </View>
            ) : null}

            {cadence.preset === 'interval' ? (
              <View style={styles.card}>
                <View style={styles.quickOptionSection}>
                  <View style={styles.quickGrid}>
                    {QUICK_INTERVAL_MINUTES.map((minutes) => {
                      const value = String(minutes);
                      const selected = cadence.intervalMinutes.trim() === value;
                      return (
                        <Pressable
                          key={value}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          hitSlop={CHIP_HIT_SLOP}
                          onPress={() => {
                            setCadenceTouched(true);
                            setCadence((prev) => ({ ...prev, intervalMinutes: value }));
                          }}
                          style={({ pressed }) => [
                            styles.quickOptionChip,
                            selected && styles.quickOptionChipSelected,
                            pressed && styles.pressed,
                          ]}
                          testID={`automations.form.interval.${value}`}
                        >
                          <Text
                            style={[
                              styles.quickOptionText,
                              selected && styles.quickOptionTextSelected,
                            ]}
                          >
                            {formatIntervalLabel(minutes)}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
                <View style={styles.divider} />
                <FormDropdownRow
                  icon={<Repeat color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />}
                  label={t('automations.form.selectInterval')}
                  valueLabel={formatIntervalLabel(activeIntervalMinutes)}
                  value={String(activeIntervalMinutes)}
                  options={intervalDropdownOptions}
                  onSelect={(nextMinutes) => {
                    setCadenceTouched(true);
                    setCadence((prev) => ({ ...prev, intervalMinutes: nextMinutes }));
                  }}
                  testID="automations.form.intervalDropdown"
                  optionTestIDPrefix="automations.form.intervalOption"
                />
              </View>
            ) : null}

            {cadence.preset === 'custom' ? (
              <View style={styles.card}>
                <View style={styles.fieldBlock}>
                  <Text style={styles.fieldLabel}>{t('automations.form.cron')}</Text>
                  <TextInput
                    value={cadence.cronExpr}
                    onChangeText={(cronExpr) => {
                      setCadenceTouched(true);
                      setCadence((prev) => ({ ...prev, cronExpr }));
                    }}
                    placeholder="0 9 * * *"
                    placeholderTextColor={colors.textPlaceholder}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[styles.input, styles.monoInput]}
                    testID="automations.form.cron"
                  />
                </View>
                <View style={styles.divider} />
                <FormDropdownRow
                  icon={<Globe color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />}
                  label={t('automations.form.timezone')}
                  valueLabel={draft.timezone || 'Asia/Shanghai'}
                  value={draft.timezone || 'Asia/Shanghai'}
                  options={timezoneOptions}
                  onSelect={(timezone) => setDraft((prev) => ({ ...prev, timezone }))}
                  testID="automations.form.timezone"
                  optionTestIDPrefix="automations.form.timezoneOption"
                />
              </View>
            ) : null}

            {cadence.preset === 'manual' ? (
              <Text style={styles.sectionFooter}>{t('automations.form.manualHint')}</Text>
            ) : null}
          </View>

          <View style={styles.section}>
            <Text style={styles.sectionLabel}>{t('automations.form.workspace')}</Text>
            <View style={styles.segmentedBar} accessibilityRole="tablist">
              {(['dialogue', 'project'] as const).map((kind) => {
                const isSelected = draft.workspaceKind === kind;
                return (
                  <Pressable
                    key={kind}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: isSelected }}
                    hitSlop={SEGMENT_HIT_SLOP}
                    onPress={() => setDraft((prev) => ({ ...prev, workspaceKind: kind }))}
                    style={({ pressed }) => [
                      styles.segmentItem,
                      isSelected && styles.segmentItemSelected,
                      pressed && styles.pressed,
                    ]}
                    testID={`automations.form.workspace.${kind}`}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.segmentLabel,
                        isSelected && styles.segmentLabelSelected,
                      ]}
                    >
                      {t(kind === 'project' ? 'automations.form.workspaceProject' : 'automations.form.workspaceDialogue')}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            {draft.workspaceKind === 'project' ? (
              <View style={styles.card}>
                <View style={styles.fieldBlock}>
                  <Text style={styles.fieldLabel}>{t('automations.form.workingDir')}</Text>
                  <TextInput
                    value={draft.workingDir}
                    onChangeText={(workingDir) => setDraft((prev) => ({ ...prev, workingDir }))}
                    placeholder={t('automations.form.workingDirPlaceholder')}
                    placeholderTextColor={colors.textPlaceholder}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[styles.input, styles.monoInput]}
                    testID="automations.form.workingDir"
                  />
                </View>
              </View>
            ) : null}
          </View>

          <View style={styles.section}>
            <Text style={styles.sectionLabel}>{t('automations.form.options')}</Text>
            <View style={styles.card}>
              <Pressable
                accessibilityRole="switch"
                accessibilityState={{ checked: draft.persistentSession }}
                onPress={() => setDraft((prev) => ({ ...prev, persistentSession: !prev.persistentSession }))}
                style={styles.switchRow}
                testID="automations.form.persistent"
              >
                <Text style={styles.switchLabel}>{t('automations.form.persistentSession')}</Text>
                <NativeSwitch
                  accessibilityLabel={t('automations.form.persistentSession')}
                  value={draft.persistentSession}
                  onValueChange={(persistentSession) => setDraft((prev) => ({ ...prev, persistentSession }))}
                />
              </Pressable>
              <View style={styles.divider} />
              <Pressable
                accessibilityRole="switch"
                accessibilityState={{ checked: draft.silentWhenIdle }}
                onPress={() => setDraft((prev) => ({ ...prev, silentWhenIdle: !prev.silentWhenIdle }))}
                style={styles.switchRow}
                testID="automations.form.silentWhenIdle"
              >
                <Text style={styles.switchLabel}>{t('automations.form.silentWhenIdle')}</Text>
                <NativeSwitch
                  accessibilityLabel={t('automations.form.silentWhenIdle')}
                  value={draft.silentWhenIdle}
                  onValueChange={(silentWhenIdle) => setDraft((prev) => ({ ...prev, silentWhenIdle }))}
                />
              </Pressable>
            </View>
            <Text style={styles.sectionFooter}>{t('automations.form.optionsHint')}</Text>
          </View>
        </View>
      </SheetSurface>
    </SheetModal>
  );
}

const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    content: {
      gap: spacing.lg,
      paddingBottom: spacing.xl,
    },
    section: {
      gap: spacing.sm,
    },
    sectionLabel: {
      color: c.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      paddingHorizontal: spacing.xs,
    },
    sectionFooter: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      paddingHorizontal: spacing.xs,
    },
    card: {
      backgroundColor: c.surfaceElevated,
      borderRadius: radius.container,
      overflow: 'hidden',
    },
    dropdownTrigger: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
      minHeight: 48,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    dropdownLabel: {
      color: c.textPrimary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
    },
    dropdownValuePrimary: {
      color: c.textPrimary,
      flex: 1,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
    },
    dropdownValueRight: {
      color: c.textSecondary,
      flex: 1,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.medium,
      textAlign: 'right',
    },
    inlineDropdownList: {
      borderTopColor: c.border,
      borderTopWidth: StyleSheet.hairlineWidth,
    },
    inlineDropdownOption: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
      minHeight: 44,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    inlineDropdownOptionText: {
      color: c.textSecondary,
      flex: 1,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
    },
    inlineDropdownOptionTextSelected: {
      color: c.textPrimary,
      fontWeight: fontWeight.medium,
    },
    segmentedBar: {
      backgroundColor: c.surfaceChip,
      borderRadius: radius.container,
      flexDirection: 'row',
      gap: spacing.xs,
      padding: 3,
    },
    segmentItem: {
      alignItems: 'center',
      borderRadius: radius.control,
      flex: 1,
      justifyContent: 'center',
      minHeight: 34,
      paddingHorizontal: spacing.xs,
    },
    segmentItemSelected: {
      backgroundColor: c.surfaceElevated,
    },
    segmentLabel: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    segmentLabelSelected: {
      color: c.textPrimary,
      fontWeight: fontWeight.medium,
    },
    quickOptionSection: {
      padding: spacing.md,
    },
    quickGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.xs,
    },
    quickOptionChip: {
      alignItems: 'center',
      backgroundColor: c.surfaceChip,
      borderRadius: radius.control,
      justifyContent: 'center',
      minHeight: 34,
      minWidth: 58,
      paddingHorizontal: spacing.sm,
    },
    quickOptionChipSelected: {
      backgroundColor: c.cta,
    },
    quickOptionText: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontVariant: ['tabular-nums'],
      fontWeight: fontWeight.regular,
    },
    quickOptionTextSelected: {
      color: c.ctaText,
      fontWeight: fontWeight.medium,
    },
    timePickerRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
      justifyContent: 'space-between',
      minHeight: 52,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    timePickerLeading: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
    },
    timePickerControls: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.xs,
    },
    timePillWrap: {
      alignItems: 'flex-end',
    },
    timePill: {
      alignItems: 'center',
      backgroundColor: c.surfaceChip,
      borderRadius: radius.control,
      flexDirection: 'row',
      gap: spacing.xs,
      minHeight: 36,
      paddingHorizontal: spacing.sm + 2,
    },
    timePillText: {
      color: c.textPrimary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontVariant: ['tabular-nums'],
      fontWeight: fontWeight.medium,
    },
    timeColon: {
      color: c.textTertiary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
    },
    inlineChipGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.xs,
      marginTop: spacing.xs,
      maxWidth: 220,
    },
    inlineChipItem: {
      backgroundColor: c.surfaceChip,
      borderRadius: radius.control,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
    },
    inlineChipItemSelected: {
      backgroundColor: c.cta,
    },
    inlineChipItemText: {
      color: c.textSecondary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    inlineChipItemTextSelected: {
      color: c.ctaText,
      fontWeight: fontWeight.medium,
    },
    fieldBlock: {
      gap: spacing.xs,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.md,
    },
    fieldLabel: {
      color: c.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    input: {
      color: c.textPrimary,
      fontSize: typeScale.bodySmall,
      fontWeight: fontWeight.regular,
      paddingVertical: spacing.xs,
    },
    multilineInput: {
      lineHeight: lineHeight.bodySmall,
      minHeight: 84,
    },
    monoInput: {
      fontFamily: monoFont,
    },
    divider: {
      backgroundColor: c.border,
      height: StyleSheet.hairlineWidth,
      marginLeft: spacing.md,
    },
    switchRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.md,
      justifyContent: 'space-between',
      minHeight: 52,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
    },
    switchLabel: {
      color: c.textPrimary,
      flex: 1,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
    },
    footer: {
      paddingTop: spacing.sm,
    },
    submitButton: {
      width: '100%',
    },
    pressed: mobileInteractionStyles.pressed,
  });
