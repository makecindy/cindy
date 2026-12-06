import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import {
  Check,
  ChevronRight,
  ChevronUp,
  ChevronsUpDown,
  X,
} from 'lucide-react-native';
import type {
  RemoteSchedule,
  RemoteScheduleCindyNotifyMode,
  RemoteScheduleWriteInput,
} from '@cindy/maker-shared/schedule-types';
import { Text, TextInput } from '@/components/AppText';
import { ErrorNotice } from '@/components/ErrorNotice';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { formatRemoteError } from '@/device-link/remoteStatus';
import {
  NativePullDownMenu,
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
  buildValidatedAutomationWriteInput,
  createInitialAutomationFormState,
  parseClockParts,
  type AutomationCadencePreset,
  type AutomationHostTarget,
} from './automationsModel';
import { AutomationTimePickerDialog } from './AutomationTimePickerDialog';
import {
  AutomationModelPickerSheet,
  automationDraftModelLabel,
  type AutomationModelDisplayOverride,
} from './AutomationModelPickerSheet';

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
const SWITCH_HIT_SLOP = { top: 10, bottom: 10, left: 6, right: 6 };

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

/** Theme-native grayscale pill switch matching the directory list on non-iOS. */
const CompactFormSwitch = memo(function CompactFormSwitch({
  accessibilityLabel,
  disabled,
  onValueChange,
  testID,
  value,
}: {
  accessibilityLabel: string;
  disabled?: boolean;
  onValueChange(next: boolean): void;
  testID?: string;
  value: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled: Boolean(disabled) }}
      disabled={disabled}
      hitSlop={SWITCH_HIT_SLOP}
      onPress={() => onValueChange(!value)}
      style={({ pressed }) => [
        styles.switchTrack,
        value ? styles.switchTrackOn : styles.switchTrackOff,
        pressed && !disabled && styles.pressed,
        disabled && styles.switchDisabled,
      ]}
      testID={testID}
    >
      <View
        style={[
          styles.switchThumb,
          value ? styles.switchThumbOn : styles.switchThumbOff,
        ]}
      />
    </Pressable>
  );
});

/**
 * Clean labeled dropdown row aligned with iOS Form `Picker(menu)` rows:
 * - Left label, right value + subtle up/down chevron (no extra leading icons).
 * - Uses Android Jetpack Compose `AnchoredPullDownMenu` when available, with an
 *   inline radio fallback for Web/test environments.
 */
function FormDropdownRow({
  label,
  valueLabel,
  value,
  options,
  disabled = false,
  onSelect,
  testID,
  optionTestIDPrefix,
}: {
  label: string;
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

  const trigger = (
    <Pressable
      accessibilityLabel={`${label}: ${valueLabel}`}
      accessibilityRole="button"
      accessibilityState={{ disabled: !interactive, expanded: !native && expanded }}
      disabled={!interactive}
      onPress={() => {
        if (!native && interactive) setExpanded((prev) => !prev);
      }}
      style={({ pressed }) => [styles.labeledRow, pressed && interactive && styles.pressed]}
      testID={testID}
    >
      <Text style={styles.rowLabel}>{label}</Text>
      <Text style={styles.rowValueRight} numberOfLines={1}>{valueLabel}</Text>
      {interactive ? (
        !native && expanded ? (
          <ChevronUp color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
        ) : (
          <ChevronsUpDown color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
        )
      ) : null}
    </Pressable>
  );

  return (
    <View>
      {interactive && native ? (
        <NativePullDownMenu
          accessibilityLabel={`${label}: ${valueLabel}`}
          actions={actions}
          onAction={handleSelect}
          testID={testID}
        >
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
                  <Check color={colors.textPrimary} size={iconSize.sm} strokeWidth={iconStroke.bold} />
                ) : null}
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

/**
 * Android / cross-platform create/edit automation sheet aligned 1:1 with iOS Form:
 * - Symmetric circular header Cancel (X) and prominent Confirm (Check) actions in the
 *   sheet header so the soft keyboard never obstructs saving.
 * - Clean single-row Computer selector, Basics inputs, 3-row Schedule card (Preset menu,
 *   single-row Time selector opening native Android Material 3 `TimePickerDialog`, and
 *   Timezone menu), pill Workspace segmented selector, and Options switches.
 */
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
  const [timePickerOpen, setTimePickerOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [modelDisplay, setModelDisplay] = useState<AutomationModelDisplayOverride | null>(null);

  const onlineTargetsRef = useRef(onlineTargets);
  onlineTargetsRef.current = onlineTargets;
  const initialScheduleRef = useRef(initialSchedule);
  initialScheduleRef.current = initialSchedule;
  const initialDeviceIdRef = useRef(initialDeviceId);
  initialDeviceIdRef.current = initialDeviceId;

  // Initialize only when opening the sheet or switching the edited target so
  // background presence/connectivity updates never wipe user input or `saving`.
  const formSessionKey = visible
    ? mode === 'edit'
      ? `edit:${initialDeviceId ?? ''}:${initialSchedule?.id ?? ''}`
      : 'create'
    : null;

  useEffect(() => {
    if (!formSessionKey) {
      setModelPickerOpen(false);
      return;
    }
    const currentOnlineTargets = onlineTargetsRef.current;
    const currentInitialDeviceId = initialDeviceIdRef.current;
    setSnap('full');
    const initial = createInitialAutomationFormState(mode === 'edit' ? initialScheduleRef.current : null);
    setDraft(initial.draft);
    setCadence(initial.cadence);
    setCadenceTouched(false);
    setTimePickerOpen(false);
    setErrorText(null);
    setSaving(false);
    setModelPickerOpen(false);
    setModelDisplay(null);

    if (mode === 'edit' && currentInitialDeviceId) {
      setSelectedDeviceId(currentInitialDeviceId);
    } else if (
      currentInitialDeviceId &&
      currentOnlineTargets.some((item) => item.deviceId === currentInitialDeviceId)
    ) {
      setSelectedDeviceId(currentInitialDeviceId);
    } else {
      setSelectedDeviceId(currentOnlineTargets[0]?.deviceId ?? currentInitialDeviceId ?? '');
    }
    // Intentionally keyed only on `formSessionKey` (which encodes visible + mode + edit target).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formSessionKey]);

  // Fill an empty computer selection in create mode if a computer comes online after opening.
  useEffect(() => {
    if (!visible || mode !== 'create' || selectedDeviceId) return;
    const fallback = onlineTargets[0]?.deviceId ?? '';
    if (fallback) setSelectedDeviceId(fallback);
  }, [visible, mode, selectedDeviceId, onlineTargets]);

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

  const presetOptions = useMemo<DropdownOption[]>(
    () =>
      PRESETS.map((preset) => ({
        value: preset,
        label: t(`automations.form.presets.${preset}`),
      })),
    [t],
  );

  const reportTimingOptions = useMemo<DropdownOption[]>(
    () => [
      { value: 'always', label: t('automations.form.reportTimingAlways') },
      { value: 'idle', label: t('automations.form.reportTimingOnNeed') },
    ],
    [t],
  );

  const cindyNotifyOptions = useMemo<DropdownOption[]>(
    () => [
      { value: 'inherit', label: t('automations.form.cindyNotifyInherit') },
      { value: 'on', label: t('automations.form.cindyNotifyOn') },
      { value: 'off', label: t('automations.form.cindyNotifyOff') },
    ],
    [t],
  );

  const selectedTarget = targets.find((item) => item.deviceId === selectedDeviceId);
  const targetSupportsDesktopNotify = selectedTarget?.supportsDesktopNotification !== false;
  const activeCindyNotify: RemoteScheduleCindyNotifyMode =
    draft.notifyCindy ?? (targetSupportsDesktopNotify && !draft.notifyDesktop ? 'off' : 'inherit');
  const cindyNotifyLabel =
    activeCindyNotify === 'on'
      ? t('automations.form.cindyNotifyOn')
      : activeCindyNotify === 'off'
        ? t('automations.form.cindyNotifyOff')
        : t('automations.form.cindyNotifyInherit');
  const cindyNotifyHint =
    activeCindyNotify === 'on'
      ? t('automations.form.cindyNotifyOnHint')
      : activeCindyNotify === 'off'
        ? t('automations.form.cindyNotifyOffHint')
        : t('automations.form.cindyNotifyInheritHint');

  const clockDisplay = useMemo(() => {
    const { hour, minute } = parseClockParts(cadence.clock);
    return `${hour}:${minute}`;
  }, [cadence.clock]);

  const formatIntervalLabel = (minutes: number): string => {
    if (minutes >= 60 && minutes % 60 === 0) {
      return t('automations.form.intervalHourChip', { count: minutes / 60 });
    }
    return t('automations.form.intervalChip', { count: minutes });
  };

  const activeIntervalMinutes = useMemo(() => {
    const parsed = Number.parseInt(cadence.intervalMinutes.trim(), 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 15;
  }, [cadence.intervalMinutes]);

  const intervalDropdownOptions = useMemo<DropdownOption[]>(() => {
    const values = ALL_INTERVAL_OPTION_MINUTES.includes(activeIntervalMinutes)
      ? [...ALL_INTERVAL_OPTION_MINUTES]
      : [...ALL_INTERVAL_OPTION_MINUTES, activeIntervalMinutes].sort((a, b) => a - b);
    return values.map((minutes) => ({
      value: String(minutes),
      label: formatIntervalLabel(minutes),
    }));
  }, [activeIntervalMinutes, t]);

  const timezoneOptions = useMemo<DropdownOption[]>(() => {
    const current = draft.timezone.trim();
    const list = current && !COMMON_TIMEZONES.includes(current)
      ? [current, ...COMMON_TIMEZONES]
      : [...COMMON_TIMEZONES];
    return list.map((tz) => ({ value: tz, label: tz }));
  }, [draft.timezone]);

  const showTimezonePicker =
    cadence.preset === 'daily' || cadence.preset === 'weekdays' || cadence.preset === 'custom';
  const modelSummary = useMemo(
    () => automationDraftModelLabel(draft, t, modelDisplay),
    [draft, modelDisplay, t],
  );
  const handleSelectDevice = (nextDeviceId: string) => {
    setSelectedDeviceId(nextDeviceId);
    if (nextDeviceId !== selectedDeviceId) {
      setModelDisplay(null);
      setDraft((prev) => ({
        ...prev,
        ...(prev.agentKind === 'acp' ? { agentKind: 'claude-code' as const } : {}),
        model: '',
        providerId: '',
        effort: '',
        fastMode: false,
        modelGroup: undefined,
        modelAgentKind: undefined,
        modelAgentDeviceId: prev.modelAgentDeviceId === undefined ? undefined : '',
      }));
    }
  };

  const handleSave = async () => {
    if (saving) return;
    if (!selectedDeviceId) {
      setErrorText(t('automations.form.selectComputerRequired'));
      return;
    }

    const built = buildValidatedAutomationWriteInput({
      draft,
      cadence,
      cadenceTouched,
      localizer: automationsPresentationLocalizer,
      invalidClockMessage: t('automations.form.invalidTime'),
    });
    if (!built.ok) {
      setErrorText(built.message);
      return;
    }

    setSaving(true);
    setErrorText(null);
    try {
      await onSubmit(selectedDeviceId, built.payload);
      onClose();
    } catch (err) {
      setErrorText(formatRemoteError(err));
    } finally {
      setSaving(false);
    }
  };

  const submitLabel = t(
    saving
      ? 'automations.form.saving'
      : mode === 'edit'
        ? 'automations.form.save'
        : 'automations.form.create',
  );
  const submitDisabled = saving || !selectedDeviceId;

  return (
    <>
    <SheetModal
      keyboardAvoiding
      visible={visible && !modelPickerOpen}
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
        headerLeading={
          <Pressable
            accessibilityLabel={t('automations.actions.cancel')}
            accessibilityRole="button"
            accessibilityState={{ disabled: saving }}
            disabled={saving}
            hitSlop={spacing.xs}
            onPress={() => {
              if (!saving) onClose();
            }}
            style={({ pressed }) => [
              styles.headerCircleButton,
              styles.headerCancelButton,
              pressed && !saving && styles.pressed,
              saving && styles.headerButtonDisabled,
            ]}
            testID="automations.form.cancel"
          >
            <X color={colors.textPrimary} size={iconSize.md} strokeWidth={iconStroke.regular} />
          </Pressable>
        }
        headerTrailing={
          <Pressable
            accessibilityLabel={submitLabel}
            accessibilityRole="button"
            accessibilityState={{ disabled: submitDisabled, busy: saving }}
            disabled={submitDisabled}
            hitSlop={spacing.xs}
            onPress={() => void handleSave()}
            style={({ pressed }) => [
              styles.headerCircleButton,
              styles.headerConfirmButton,
              pressed && !submitDisabled && styles.pressed,
              submitDisabled && styles.headerButtonDisabled,
            ]}
            testID="automations.form.submit"
          >
            {saving ? (
              <ActivityIndicator color={colors.ctaText} size="small" />
            ) : (
              <Check color={colors.ctaText} size={iconSize.md} strokeWidth={iconStroke.bold} />
            )}
          </Pressable>
        }
      >
        <View style={styles.content}>
          {errorText ? <ErrorNotice message={errorText} testID="automations.form.error" /> : null}

          {targetName || onlineTargets.length > 0 ? (
            <View style={styles.card}>
              <FormDropdownRow
                label={t('automations.form.computer')}
                valueLabel={targetName || onlineTargets[0]?.deviceName || ''}
                value={selectedDeviceId}
                options={deviceOptions}
                disabled={saving || mode === 'edit' || onlineTargets.length <= 1}
                onSelect={(nextDeviceId) => handleSelectDevice(nextDeviceId)}
                testID="automations.form.deviceDropdown"
                optionTestIDPrefix="automations.form.device"
              />
            </View>
          ) : null}

          <View style={styles.section}>
            <Text style={styles.sectionLabel}>{t('automations.form.basics')}</Text>
            <View style={styles.card}>
              <View style={styles.fieldRow}>
                <TextInput
                  accessibilityLabel={t('automations.form.name')}
                  editable={!saving}
                  value={draft.name}
                  onChangeText={(name) => setDraft((prev) => ({ ...prev, name }))}
                  placeholder={t('automations.form.namePlaceholder')}
                  placeholderTextColor={colors.textPlaceholder}
                  style={styles.input}
                  testID="automations.form.name"
                />
              </View>
              <View style={styles.divider} />
              <View style={styles.fieldRow}>
                <TextInput
                  accessibilityLabel={t('automations.form.prompt')}
                  editable={!saving}
                  value={draft.prompt}
                  onChangeText={(prompt) => setDraft((prev) => ({ ...prev, prompt }))}
                  placeholder={t('automations.form.promptPlaceholder')}
                  placeholderTextColor={colors.textPlaceholder}
                  multiline
                  textAlignVertical="top"
                  style={styles.multilineInput}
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
            <View style={styles.card}>
              <FormDropdownRow
                label={t('automations.form.schedule')}
                valueLabel={t(`automations.form.presets.${cadence.preset}`)}
                value={cadence.preset}
                options={presetOptions}
                disabled={saving}
                onSelect={(nextPreset) => {
                  const preset = nextPreset as AutomationCadencePreset;
                  if (preset === cadence.preset) return;
                  setCadenceTouched(true);
                  setTimePickerOpen(false);
                  setCadence((prev) => ({
                    ...prev,
                    preset,
                    intervalMinutes:
                      preset === 'interval' && !prev.intervalMinutes ? '15' : prev.intervalMinutes,
                  }));
                }}
                testID="automations.form.preset"
                optionTestIDPrefix="automations.form.preset"
              />

              {cadence.preset === 'daily' || cadence.preset === 'weekdays' ? (
                <>
                  <View style={styles.divider} />
                  <Pressable
                    accessibilityLabel={`${t('automations.form.selectTime')}: ${clockDisplay}`}
                    accessibilityRole="button"
                    accessibilityState={{ disabled: saving, expanded: timePickerOpen }}
                    disabled={saving}
                    onPress={() => setTimePickerOpen((prev) => !prev)}
                    style={({ pressed }) => [styles.labeledRow, pressed && !saving && styles.pressed]}
                    testID="automations.form.timePicker"
                  >
                    <Text style={styles.rowLabel}>{t('automations.form.selectTime')}</Text>
                    <View style={styles.timeBadge}>
                      <Text style={styles.timeBadgeText}>{clockDisplay}</Text>
                    </View>
                  </Pressable>
                  <AutomationTimePickerDialog
                    visible={timePickerOpen}
                    clock={clockDisplay}
                    onSelect={(nextClock) => {
                      setCadenceTouched(true);
                      setCadence((prev) => ({ ...prev, clock: nextClock }));
                    }}
                    onDismiss={() => setTimePickerOpen(false)}
                  />
                </>
              ) : null}

              {cadence.preset === 'interval' ? (
                <>
                  <View style={styles.divider} />
                  <FormDropdownRow
                    label={t('automations.form.selectInterval')}
                    valueLabel={formatIntervalLabel(activeIntervalMinutes)}
                    value={String(activeIntervalMinutes)}
                    options={intervalDropdownOptions}
                    disabled={saving}
                    onSelect={(nextMinutes) => {
                      setCadenceTouched(true);
                      setCadence((prev) => ({ ...prev, intervalMinutes: nextMinutes }));
                    }}
                    testID="automations.form.intervalDropdown"
                    optionTestIDPrefix="automations.form.intervalOption"
                  />
                </>
              ) : null}

              {cadence.preset === 'custom' ? (
                <>
                  <View style={styles.divider} />
                  <View style={styles.fieldRow}>
                    <TextInput
                      accessibilityLabel={t('automations.form.cron')}
                      editable={!saving}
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
                </>
              ) : null}

              {showTimezonePicker ? (
                <>
                  <View style={styles.divider} />
                  <FormDropdownRow
                    label={t('automations.form.timezone')}
                    valueLabel={draft.timezone || 'Asia/Shanghai'}
                    value={draft.timezone || 'Asia/Shanghai'}
                    options={timezoneOptions}
                    disabled={saving}
                    onSelect={(timezone) => setDraft((prev) => ({ ...prev, timezone }))}
                    testID="automations.form.timezone"
                    optionTestIDPrefix="automations.form.timezoneOption"
                  />
                </>
              ) : null}
            </View>

            {cadence.preset === 'manual' ? (
              <Text style={styles.sectionFooter}>{t('automations.form.manualHint')}</Text>
            ) : null}
          </View>

          <View style={styles.section}>
            <Text style={styles.sectionLabel}>{t('automations.form.workspace')}</Text>
            <View style={styles.card}>
              <View style={styles.segmentedCardWrap}>
                <View style={styles.segmentedBar} accessibilityRole="tablist">
                  {(['dialogue', 'project'] as const).map((kind) => {
                    const isSelected = draft.workspaceKind === kind;
                    return (
                      <Pressable
                        key={kind}
                        accessibilityRole="tab"
                        accessibilityState={{ selected: isSelected }}
                        disabled={saving}
                        hitSlop={SEGMENT_HIT_SLOP}
                        onPress={() => setDraft((prev) => ({ ...prev, workspaceKind: kind }))}
                        style={({ pressed }) => [
                          styles.segmentItem,
                          isSelected && styles.segmentItemSelected,
                          pressed && !saving && styles.pressed,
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
                          {t(
                            kind === 'project'
                              ? 'automations.form.workspaceProject'
                              : 'automations.form.workspaceDialogue',
                          )}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
              {draft.workspaceKind === 'project' ? (
                <>
                  <View style={styles.divider} />
                  <View style={styles.fieldRow}>
                    <TextInput
                      accessibilityLabel={t('automations.form.workingDir')}
                      editable={!saving}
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
                </>
              ) : null}
            </View>
          </View>

          {!isScriptMode && selectedDeviceId ? (
            <View style={styles.section}>
              <Text style={styles.sectionLabel}>{t('models.picker.title')}</Text>
              <View style={styles.card}>
                <Pressable
                  accessibilityLabel={`${t('models.picker.title')}: ${modelSummary}`}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: saving }}
                  disabled={saving}
                  onPress={() => setModelPickerOpen(true)}
                  style={({ pressed }) => [styles.labeledRow, pressed && !saving && styles.pressed]}
                  testID="automations.form.model"
                >
                  <Text style={styles.rowLabel}>{t('models.picker.title')}</Text>
                  <Text style={styles.rowValueRight} numberOfLines={1}>{modelSummary}</Text>
                  <ChevronRight color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
                </Pressable>
              </View>
            </View>
          ) : null}

          <View style={styles.section}>
            <Text style={styles.sectionLabel}>{t('automations.form.options')}</Text>
            <View style={styles.card}>
              {!isScriptMode ? (
                <>
                  <Pressable
                    accessibilityRole="switch"
                    accessibilityState={{ checked: draft.persistentSession, disabled: saving }}
                    disabled={saving}
                    onPress={() =>
                      setDraft((prev) => ({ ...prev, persistentSession: !prev.persistentSession }))
                    }
                    style={({ pressed }) => [styles.switchRow, pressed && !saving && styles.pressed]}
                  >
                    <Text style={styles.switchLabel}>{t('automations.form.persistentSession')}</Text>
                    <CompactFormSwitch
                      accessibilityLabel={t('automations.form.persistentSession')}
                      disabled={saving}
                      value={draft.persistentSession}
                      onValueChange={(persistentSession) =>
                        setDraft((prev) => ({ ...prev, persistentSession }))
                      }
                      testID="automations.form.persistent"
                    />
                  </Pressable>
                  <View style={styles.divider} />
                  <FormDropdownRow
                    label={t('automations.form.reportTiming')}
                    valueLabel={t(
                      draft.silentWhenIdle
                        ? 'automations.form.reportTimingOnNeed'
                        : 'automations.form.reportTimingAlways',
                    )}
                    value={draft.silentWhenIdle ? 'idle' : 'always'}
                    options={reportTimingOptions}
                    disabled={saving}
                    onSelect={(next) =>
                      setDraft((prev) => ({ ...prev, silentWhenIdle: next === 'idle' }))
                    }
                    testID="automations.form.reportTiming"
                    optionTestIDPrefix="automations.form.reportTimingOption"
                  />
                  <View style={styles.divider} />
                </>
              ) : null}
              <FormDropdownRow
                label={t('automations.form.cindyNotify')}
                valueLabel={cindyNotifyLabel}
                value={activeCindyNotify}
                options={cindyNotifyOptions}
                disabled={saving}
                onSelect={(next) =>
                  setDraft((prev) => ({
                    ...prev,
                    notifyCindy: next as RemoteScheduleCindyNotifyMode,
                  }))
                }
                testID="automations.form.cindyNotify"
                optionTestIDPrefix="automations.form.cindyNotifyOption"
              />
            </View>
            <Text style={styles.sectionFooter}>
              {!isScriptMode && draft.silentWhenIdle
                ? `${t('automations.form.reportTimingOnNeedHint')} ${cindyNotifyHint}`
                : cindyNotifyHint}
            </Text>
          </View>
        </View>
      </SheetSurface>
    </SheetModal>
    {modelPickerOpen && selectedDeviceId ? (
      <AutomationModelPickerSheet
        visible
        deviceId={selectedDeviceId}
        deviceName={targetName}
        draft={draft}
        onChange={(patch, display) => {
          setDraft((prev) => ({ ...prev, ...patch }));
          if (display !== undefined) setModelDisplay(display);
        }}
        onClose={() => setModelPickerOpen(false)}
      />
    ) : null}
    </>
  );
}

const makeStyles = (c: ThemeColors) =>
  StyleSheet.create({
    headerCircleButton: {
      alignItems: 'center',
      borderRadius: radius.pill,
      height: 36,
      justifyContent: 'center',
      width: 36,
    },
    headerCancelButton: {
      backgroundColor: c.surfaceChip,
    },
    headerConfirmButton: {
      backgroundColor: c.cta,
    },
    headerButtonDisabled: {
      opacity: 0.45,
    },
    content: {
      gap: spacing.md,
      paddingBottom: spacing.xxl,
      paddingTop: spacing.sm,
    },
    section: {
      gap: spacing.xs,
    },
    sectionLabel: {
      color: c.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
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
      borderColor: c.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      overflow: 'hidden',
    },
    labeledRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
      justifyContent: 'space-between',
      minHeight: 48,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
    },
    rowLabel: {
      color: c.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.regular,
    },
    rowValueRight: {
      color: c.textSecondary,
      flex: 1,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.regular,
      textAlign: 'right',
    },
    timeBadge: {
      alignItems: 'center',
      backgroundColor: c.surfaceChip,
      borderRadius: radius.pill,
      justifyContent: 'center',
      minHeight: 32,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
    },
    timeBadgeText: {
      color: c.textPrimary,
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontVariant: ['tabular-nums'],
      fontWeight: fontWeight.medium,
    },
    inlineDropdownList: {
      borderTopColor: c.border,
      borderTopWidth: StyleSheet.hairlineWidth,
      paddingVertical: spacing.xs,
    },
    inlineDropdownOption: {
      alignItems: 'center',
      flexDirection: 'row',
      justifyContent: 'space-between',
      minHeight: 44,
      paddingHorizontal: spacing.lg,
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
    segmentedCardWrap: {
      padding: spacing.xs,
    },
    segmentedBar: {
      backgroundColor: c.surfaceChip,
      borderRadius: radius.pill,
      flexDirection: 'row',
      gap: spacing.xs,
      padding: 3,
    },
    segmentItem: {
      alignItems: 'center',
      borderRadius: radius.pill,
      flex: 1,
      justifyContent: 'center',
      minHeight: 34,
      paddingHorizontal: spacing.sm,
    },
    segmentItemSelected: {
      backgroundColor: c.surfaceElevated,
      borderColor: c.border,
      borderWidth: StyleSheet.hairlineWidth,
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
    fieldRow: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
    },
    input: {
      color: c.textPrimary,
      fontSize: typeScale.body,
      fontWeight: fontWeight.regular,
      minHeight: 32,
      paddingVertical: spacing.xs,
    },
    multilineInput: {
      color: c.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.regular,
      minHeight: 68,
      paddingVertical: spacing.xs,
    },
    monoInput: {
      fontFamily: monoFont,
    },
    divider: {
      backgroundColor: c.border,
      height: StyleSheet.hairlineWidth,
      marginLeft: spacing.lg,
    },
    switchRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.md,
      justifyContent: 'space-between',
      minHeight: 48,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
    },
    switchLabel: {
      color: c.textPrimary,
      flex: 1,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.regular,
    },
    switchTrack: {
      borderRadius: radius.pill,
      height: 26,
      justifyContent: 'center',
      paddingHorizontal: 2,
      width: 44,
    },
    switchTrackOn: {
      backgroundColor: c.cta,
    },
    switchTrackOff: {
      backgroundColor: c.surfaceChip,
      borderColor: c.border,
      borderWidth: StyleSheet.hairlineWidth,
    },
    switchDisabled: {
      opacity: 0.45,
    },
    switchThumb: {
      borderRadius: radius.pill,
      height: 20,
      width: 20,
    },
    switchThumbOn: {
      alignSelf: 'flex-end',
      backgroundColor: c.ctaText,
    },
    switchThumbOff: {
      alignSelf: 'flex-start',
      backgroundColor: c.surfaceElevated,
    },
    pressed: mobileInteractionStyles.pressed,
  });
