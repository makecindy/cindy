import { useEffect, useMemo, useRef, useState } from 'react';
import { Host } from '@expo/ui';
import {
  BottomSheet,
  Button,
  DatePicker,
  Form,
  Group,
  HStack,
  Image,
  LabeledContent,
  Picker,
  ProgressView,
  Spacer,
  Text,
  TextField,
  Toggle,
  VStack,
} from '@expo/ui/swift-ui';
import {
  accessibilityLabel,
  autocorrectionDisabled,
  buttonStyle,
  containerRelativeFrame,
  datePickerStyle,
  disabled,
  font,
  foregroundStyle,
  frame,
  interactiveDismissDisabled,
  labelsHidden,
  lineLimit,
  listSectionSpacing,
  padding,
  pickerStyle,
  presentationDetents,
  presentationDragIndicator,
  scrollContentBackground,
  scrollDismissesKeyboard,
  tag,
  textInputAutocapitalization,
  tint,
} from '@expo/ui/swift-ui/modifiers';
import { useTranslation } from 'react-i18next';
import type { RemoteScheduleCindyNotifyMode } from '@cindy/maker-shared/schedule-types';
import { NativeErrorNotice } from '@/components/NativeErrorNotice.ios';
import { formatRemoteError } from '@/device-link/remoteStatus';
import { useNativeGlassButtonStyle } from '@/platform/chrome/nativeGlassButtonStyle.ios';
import { ComposerNativeSection as Section } from '@/session/ComposerNativeSection';
import { useNativeTextDraft } from '@/session/nativeTextDraft';
import { iconSize, useTheme } from '@/theme';
import { automationsPresentationLocalizer } from './automationsLocalizer';
import {
  ALL_INTERVAL_OPTION_MINUTES,
  buildValidatedAutomationWriteInput,
  createInitialAutomationFormState,
  parseClockParts,
  type AutomationCadencePreset,
} from './automationsModel';
import type { AutomationFormSheetProps } from './AutomationFormSheet';
import {
  AutomationModelPickerSheet,
  automationDraftModelLabel,
  type AutomationModelDisplayOverride,
} from './AutomationModelPickerSheet';

export type { AutomationFormSheetProps } from './AutomationFormSheet';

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

function clockToDate(clock: string): Date {
  const { hour, minute } = parseClockParts(clock);
  return new Date(2026, 0, 1, Number(hour), Number(minute), 0, 0);
}

function dateToClock(date: Date): string | null {
  if (Number.isNaN(date.getTime())) return null;
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${hour}:${minute}`;
}

/**
 * iOS-native create/edit automation sheet:
 * - System large-detent Liquid Glass BottomSheet with symmetric circular glass Cancel (xmark)
 *   and prominent Confirm (checkmark) actions in the sheet chrome so keyboard never blocks Save.
 * - Native SwiftUI Form + Sections using native Picker (menu & segmented), native DatePicker
 *   (compact hourAndMinute wheel/keypad), native Toggle, and IME-safe native TextField.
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
  const { colors, mode: colorScheme } = useTheme();
  const cancelButtonStyle = useNativeGlassButtonStyle({ shape: 'circle' });
  const confirmButtonStyle = useNativeGlassButtonStyle({ shape: 'circle', prominent: true });

  const onlineTargets = useMemo(
    () => targets.filter((target) => target.online),
    [targets],
  );

  const [selectedDeviceId, setSelectedDeviceId] = useState(
    initialDeviceId || onlineTargets[0]?.deviceId || '',
  );
  const [draft, setDraft] = useState(
    () => createInitialAutomationFormState(mode === 'edit' ? initialSchedule : null).draft,
  );
  const [cadence, setCadence] = useState(
    () => createInitialAutomationFormState(mode === 'edit' ? initialSchedule : null).cadence,
  );
  const [cadenceTouched, setCadenceTouched] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [modelPickerStage, setModelPickerStage] = useState<'closed' | 'opening' | 'open' | 'closing'>('closed');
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
      setModelPickerStage('closed');
      return;
    }
    const currentOnlineTargets = onlineTargetsRef.current;
    const currentInitialDeviceId = initialDeviceIdRef.current;
    const next = createInitialAutomationFormState(mode === 'edit' ? initialScheduleRef.current : null);
    setDraft(next.draft);
    setCadence(next.cadence);
    setCadenceTouched(false);
    setErrorText(null);
    setSaving(false);
    setModelPickerStage('closed');
    setModelDisplay(null);
    if (mode === 'edit' && currentInitialDeviceId) {
      setSelectedDeviceId(currentInitialDeviceId);
    } else if (
      currentInitialDeviceId &&
      currentOnlineTargets.some((target) => target.deviceId === currentInitialDeviceId)
    ) {
      setSelectedDeviceId(currentInitialDeviceId);
    } else {
      setSelectedDeviceId(currentOnlineTargets[0]?.deviceId ?? currentInitialDeviceId ?? '');
    }
    // Intentionally keyed only on `formSessionKey` (which encodes visible + mode + edit target).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formSessionKey]);

  useEffect(() => {
    if (modelPickerStage === 'opening') {
      const timer = setTimeout(() => setModelPickerStage('open'), 260);
      return () => clearTimeout(timer);
    }
    if (modelPickerStage === 'closing') {
      // Wait for child sheet dismissal (onClosed) before re-presenting parent BottomSheet; fallback avoids deadlock.
      const timer = setTimeout(() => setModelPickerStage('closed'), 350);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [modelPickerStage]);

  // Fill an empty computer selection in create mode if a computer comes online after opening.
  useEffect(() => {
    if (!visible || mode !== 'create' || selectedDeviceId) return;
    const fallback = onlineTargets[0]?.deviceId ?? '';
    if (fallback) setSelectedDeviceId(fallback);
  }, [visible, mode, selectedDeviceId, onlineTargets]);

  const nameField = useNativeTextDraft(draft.name, (name) =>
    setDraft((prev) => ({ ...prev, name })),
  );
  const promptField = useNativeTextDraft(draft.prompt, (prompt) =>
    setDraft((prev) => ({ ...prev, prompt })),
  );
  const cronField = useNativeTextDraft(cadence.cronExpr, (cronExpr) => {
    if (cronExpr === cadence.cronExpr) return;
    setCadenceTouched(true);
    setCadence((prev) => ({ ...prev, cronExpr }));
  });
  const workingDirField = useNativeTextDraft(draft.workingDir, (workingDir) =>
    setDraft((prev) => ({ ...prev, workingDir })),
  );

  const isScriptMode = draft.executionMode === 'script';
  const targetName = targets.find((item) => item.deviceId === selectedDeviceId)?.deviceName ?? '';
  const clockDate = useMemo(() => clockToDate(cadence.clock), [cadence.clock]);
  const activeIntervalMinutes = Number(cadence.intervalMinutes) || 15;

  const formatIntervalLabel = (minutes: number) => {
    if (minutes >= 60 && minutes % 60 === 0) {
      return t('automations.form.intervalHourChip', { count: minutes / 60 });
    }
    return t('automations.form.intervalChip', { count: minutes });
  };

  const intervalOptionValues = useMemo(() => {
    const currentNumeric = Number(cadence.intervalMinutes);
    return Number.isInteger(currentNumeric) &&
      currentNumeric > 0 &&
      !ALL_INTERVAL_OPTION_MINUTES.includes(currentNumeric)
      ? [...ALL_INTERVAL_OPTION_MINUTES, currentNumeric].sort((a, b) => a - b)
      : [...ALL_INTERVAL_OPTION_MINUTES];
  }, [cadence.intervalMinutes]);

  const timezoneOptions = useMemo(() => {
    const set = new Set<string>(COMMON_TIMEZONES);
    if (draft.timezone.trim()) set.add(draft.timezone.trim());
    return Array.from(set);
  }, [draft.timezone]);

  const handleSave = async () => {
    if (saving) return;
    if (!selectedDeviceId) {
      setErrorText(t('automations.form.selectComputerRequired'));
      return;
    }
    // Pull synchronous native observable text values so tapping confirm immediately after
    // typing or IME commit never reads a stale React state snapshot.
    const syncedDraft = {
      ...draft,
      name: nameField.text.get(),
      prompt: promptField.text.get(),
      workingDir: workingDirField.text.get(),
    };
    const syncedCadence = {
      ...cadence,
      cronExpr: cronField.text.get(),
    };
    const validated = buildValidatedAutomationWriteInput({
      draft: syncedDraft,
      cadence: syncedCadence,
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

  const sheetTitle = t(mode === 'edit' ? 'automations.form.editTitle' : 'automations.form.createTitle');
  const submitLabel = t(
    saving
      ? 'automations.form.saving'
      : mode === 'edit'
        ? 'automations.form.save'
        : 'automations.form.create',
  );
  const showTimezonePicker = cadence.preset === 'daily' || cadence.preset === 'weekdays' || cadence.preset === 'custom';
  const selectedTarget = targets.find((item) => item.deviceId === selectedDeviceId);
  const targetSupportsDesktopNotify = selectedTarget?.supportsDesktopNotification !== false;
  const activeCindyNotify: RemoteScheduleCindyNotifyMode =
    draft.notifyCindy ?? (targetSupportsDesktopNotify && !draft.notifyDesktop ? 'off' : 'inherit');
  const cindyNotifyHint =
    activeCindyNotify === 'on'
      ? t('automations.form.cindyNotifyOnHint')
      : activeCindyNotify === 'off'
        ? t('automations.form.cindyNotifyOffHint')
        : t('automations.form.cindyNotifyInheritHint');
  const optionsFooterText =
    !isScriptMode && draft.silentWhenIdle
      ? `${t('automations.form.reportTimingOnNeedHint')} ${cindyNotifyHint}`
      : cindyNotifyHint;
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

  return (
    <>
    <Host
      colorScheme={colorScheme}
      seedColor={colors.textPrimary}
      pointerEvents="none"
      style={{ position: 'absolute' }}
    >
      <BottomSheet
        isPresented={visible && modelPickerStage === 'closed'}
        onIsPresentedChange={(presented) => {
          if (!presented && visible && !saving && modelPickerStage === 'closed') onClose();
        }}
      >
        <Group
          modifiers={[
            presentationDetents(['large']),
            presentationDragIndicator('visible'),
            interactiveDismissDisabled(saving),
          ]}
        >
          <VStack
            spacing={0}
            modifiers={[
              frame({ maxWidth: Infinity, maxHeight: Infinity }),
              containerRelativeFrame({ axes: 'horizontal' }),
            ]}
          >
            <HStack
              alignment="center"
              modifiers={[
                padding({ top: 12, leading: 20, trailing: 20, bottom: 8 }),
                frame({ minHeight: 56 }),
              ]}
            >
              <Button
                onPress={() => {
                  if (!saving) onClose();
                }}
                testID="automations.form.cancel"
                modifiers={[
                  ...cancelButtonStyle,
                  disabled(saving),
                  accessibilityLabel(t('automations.actions.cancel')),
                ]}
              >
                <Image
                  systemName="xmark"
                  size={iconSize.md}
                  modifiers={[foregroundStyle(colors.textPrimary)]}
                />
              </Button>
              <Spacer />
              <Text
                modifiers={[
                  font({ textStyle: 'headline' }),
                  lineLimit(1),
                ]}
              >
                {sheetTitle}
              </Text>
              <Spacer />
              <Button
                onPress={() => void handleSave()}
                testID="automations.form.submit"
                modifiers={[
                  ...confirmButtonStyle,
                  disabled(saving || !selectedDeviceId),
                  accessibilityLabel(submitLabel),
                ]}
              >
                {saving ? (
                  <ProgressView modifiers={[tint(colors.ctaText)]} />
                ) : (
                  <Image
                    systemName="checkmark"
                    size={iconSize.md}
                    modifiers={[foregroundStyle(colors.ctaText)]}
                  />
                )}
              </Button>
            </HStack>

            <Form
              testID="automations.formSheet"
              modifiers={[
                containerRelativeFrame({ axes: 'horizontal' }),
                listSectionSpacing('compact'),
                scrollContentBackground('hidden'),
                scrollDismissesKeyboard('interactively'),
              ]}
            >
              {errorText ? (
                <Section>
                  <NativeErrorNotice message={errorText} testID="automations.form.error" />
                </Section>
              ) : null}

              {targetName || onlineTargets.length > 0 ? (
                <Section>
                  {mode === 'edit' || onlineTargets.length <= 1 ? (
                    <LabeledContent label={t('automations.form.computer')}>
                      <Text
                        modifiers={[
                          font({ textStyle: 'body' }),
                          foregroundStyle(colors.textSecondary),
                          lineLimit(1),
                        ]}
                      >
                        {targetName || onlineTargets[0]?.deviceName || ''}
                      </Text>
                    </LabeledContent>
                  ) : (
                    <Picker<string>
                      label={t('automations.form.computer')}
                      selection={selectedDeviceId}
                      onSelectionChange={(next) => handleSelectDevice(next)}
                      modifiers={[pickerStyle('menu'), disabled(saving)]}
                      testID="automations.form.deviceDropdown"
                    >
                      {onlineTargets.map((target) => (
                        <Text key={target.deviceId} modifiers={[tag(target.deviceId)]}>
                          {target.deviceName}
                        </Text>
                      ))}
                    </Picker>
                  )}
                </Section>
              ) : null}

              <Section
                title={t('automations.form.basics')}
                footer={
                  isScriptMode ? (
                    <Text modifiers={[font({ textStyle: 'footnote' }), foregroundStyle(colors.textSecondary)]}>
                      {t('automations.form.scriptModeHint')}
                    </Text>
                  ) : undefined
                }
              >
                <TextField
                  text={nameField.text}
                  onTextChange={nameField.onTextChange}
                  placeholder={t('automations.form.namePlaceholder')}
                  maxLength={120}
                  testID="automations.form.name"
                  modifiers={[
                    tint(colors.inputCaret),
                    disabled(saving),
                    accessibilityLabel(t('automations.form.name')),
                  ]}
                />
                <TextField
                  text={promptField.text}
                  onTextChange={promptField.onTextChange}
                  axis="vertical"
                  placeholder={t('automations.form.promptPlaceholder')}
                  testID="automations.form.prompt"
                  modifiers={[
                    lineLimit({ min: 3, max: 8 }),
                    tint(colors.inputCaret),
                    disabled(saving),
                    accessibilityLabel(t('automations.form.prompt')),
                  ]}
                />
              </Section>

              <Section
                title={t('automations.form.schedule')}
                footer={
                  cadence.preset === 'manual' ? (
                    <Text modifiers={[font({ textStyle: 'footnote' }), foregroundStyle(colors.textSecondary)]}>
                      {t('automations.form.manualHint')}
                    </Text>
                  ) : undefined
                }
              >
                <Picker<AutomationCadencePreset>
                  label={t('automations.form.schedule')}
                  selection={cadence.preset}
                  onSelectionChange={(preset) => {
                    if (preset === cadence.preset) return;
                    setCadenceTouched(true);
                    setCadence((prev) => ({
                      ...prev,
                      preset,
                      intervalMinutes:
                        preset === 'interval' && !prev.intervalMinutes ? '15' : prev.intervalMinutes,
                    }));
                  }}
                  modifiers={[pickerStyle('menu'), disabled(saving)]}
                  testID="automations.form.preset"
                >
                  {PRESETS.map((preset) => (
                    <Text key={preset} modifiers={[tag(preset)]}>
                      {t(`automations.form.presets.${preset}`)}
                    </Text>
                  ))}
                </Picker>

                {cadence.preset === 'daily' || cadence.preset === 'weekdays' ? (
                  <DatePicker
                    title={t('automations.form.selectTime')}
                    selection={clockDate}
                    displayedComponents={['hourAndMinute']}
                    onDateChange={(nextDate) => {
                      const nextClock = dateToClock(nextDate);
                      if (!nextClock || nextClock === cadence.clock) return;
                      setCadenceTouched(true);
                      setCadence((prev) => ({ ...prev, clock: nextClock }));
                    }}
                    modifiers={[
                      datePickerStyle('compact'),
                      tint(colors.inputCaret),
                      disabled(saving),
                    ]}
                    testID="automations.form.timePicker"
                  />
                ) : null}

                {cadence.preset === 'interval' ? (
                  <Picker<string>
                    label={t('automations.form.selectInterval')}
                    selection={String(activeIntervalMinutes)}
                    onSelectionChange={(nextMinutes) => {
                      if (nextMinutes === cadence.intervalMinutes) return;
                      setCadenceTouched(true);
                      setCadence((prev) => ({ ...prev, intervalMinutes: nextMinutes }));
                    }}
                    modifiers={[pickerStyle('menu'), disabled(saving)]}
                    testID="automations.form.intervalDropdown"
                  >
                    {intervalOptionValues.map((minutes) => (
                      <Text key={minutes} modifiers={[tag(String(minutes))]}>
                        {formatIntervalLabel(minutes)}
                      </Text>
                    ))}
                  </Picker>
                ) : null}

                {cadence.preset === 'custom' ? (
                  <TextField
                    text={cronField.text}
                    onTextChange={cronField.onTextChange}
                    placeholder="0 9 * * *"
                    testID="automations.form.cron"
                    modifiers={[
                      autocorrectionDisabled(),
                      textInputAutocapitalization('never'),
                      font({ design: 'monospaced' }),
                      tint(colors.inputCaret),
                      disabled(saving),
                      accessibilityLabel(t('automations.form.cron')),
                    ]}
                  />
                ) : null}

                {showTimezonePicker ? (
                  <Picker<string>
                    label={t('automations.form.timezone')}
                    selection={draft.timezone || 'Asia/Shanghai'}
                    onSelectionChange={(timezone) => setDraft((prev) => ({ ...prev, timezone }))}
                    modifiers={[pickerStyle('menu'), disabled(saving)]}
                    testID="automations.form.timezone"
                  >
                    {timezoneOptions.map((tz) => (
                      <Text key={tz} modifiers={[tag(tz)]}>
                        {tz}
                      </Text>
                    ))}
                  </Picker>
                ) : null}
              </Section>

              <Section title={t('automations.form.workspace')}>
                <Picker<'dialogue' | 'project'>
                  label={t('automations.form.workspace')}
                  selection={draft.workspaceKind}
                  onSelectionChange={(workspaceKind) =>
                    setDraft((prev) => ({ ...prev, workspaceKind }))
                  }
                  modifiers={[pickerStyle('segmented'), labelsHidden(), disabled(saving)]}
                  testID="automations.form.workspace"
                >
                  <Text modifiers={[tag('dialogue')]}>{t('automations.form.workspaceDialogue')}</Text>
                  <Text modifiers={[tag('project')]}>{t('automations.form.workspaceProject')}</Text>
                </Picker>

                {draft.workspaceKind === 'project' ? (
                  <TextField
                    text={workingDirField.text}
                    onTextChange={workingDirField.onTextChange}
                    placeholder={t('automations.form.workingDirPlaceholder')}
                    testID="automations.form.workingDir"
                    modifiers={[
                      autocorrectionDisabled(),
                      textInputAutocapitalization('never'),
                      font({ design: 'monospaced' }),
                      tint(colors.inputCaret),
                      disabled(saving),
                      accessibilityLabel(t('automations.form.workingDir')),
                    ]}
                  />
                ) : null}
              </Section>

              {!isScriptMode && selectedDeviceId ? (
                <Section title={t('models.picker.title')}>
                  <Button
                    onPress={() => {
                      if (!saving) setModelPickerStage('opening');
                    }}
                    testID="automations.form.model"
                    modifiers={[buttonStyle('plain'), disabled(saving)]}
                  >
                    <LabeledContent label={t('models.picker.title')}>
                      <HStack spacing={6} alignment="center">
                        <Text
                          modifiers={[
                            font({ textStyle: 'body' }),
                            foregroundStyle(colors.textSecondary),
                            lineLimit(1),
                          ]}
                        >
                          {modelSummary}
                        </Text>
                        <Image
                          systemName="chevron.right"
                          size={iconSize.xs}
                          modifiers={[foregroundStyle(colors.textTertiary)]}
                        />
                      </HStack>
                    </LabeledContent>
                  </Button>
                </Section>
              ) : null}

              <Section
                title={t('automations.form.options')}
                footer={
                  <Text modifiers={[font({ textStyle: 'footnote' }), foregroundStyle(colors.textSecondary)]}>
                    {optionsFooterText}
                  </Text>
                }
              >
                {!isScriptMode ? (
                  <>
                    <Toggle
                      label={t('automations.form.persistentSession')}
                      isOn={draft.persistentSession}
                      onIsOnChange={(persistentSession) =>
                        setDraft((prev) => ({ ...prev, persistentSession }))
                      }
                      modifiers={[tint(colors.inputCaret), disabled(saving)]}
                      testID="automations.form.persistent"
                    />
                    <Picker<'always' | 'idle'>
                      label={t('automations.form.reportTiming')}
                      selection={draft.silentWhenIdle ? 'idle' : 'always'}
                      onSelectionChange={(val) =>
                        setDraft((prev) => ({ ...prev, silentWhenIdle: val === 'idle' }))
                      }
                      modifiers={[pickerStyle('menu'), disabled(saving)]}
                      testID="automations.form.reportTiming"
                    >
                      <Text modifiers={[tag('always')]}>{t('automations.form.reportTimingAlways')}</Text>
                      <Text modifiers={[tag('idle')]}>{t('automations.form.reportTimingOnNeed')}</Text>
                    </Picker>
                  </>
                ) : null}
                <Picker<RemoteScheduleCindyNotifyMode>
                  label={t('automations.form.cindyNotify')}
                  selection={activeCindyNotify}
                  onSelectionChange={(notifyCindy) =>
                    setDraft((prev) => ({ ...prev, notifyCindy }))
                  }
                  modifiers={[pickerStyle('menu'), disabled(saving)]}
                  testID="automations.form.cindyNotify"
                >
                  <Text modifiers={[tag('inherit')]}>{t('automations.form.cindyNotifyInherit')}</Text>
                  <Text modifiers={[tag('on')]}>{t('automations.form.cindyNotifyOn')}</Text>
                  <Text modifiers={[tag('off')]}>{t('automations.form.cindyNotifyOff')}</Text>
                </Picker>
              </Section>
            </Form>
          </VStack>
        </Group>
      </BottomSheet>
    </Host>
    {(modelPickerStage === 'open' || modelPickerStage === 'closing') && selectedDeviceId ? (
      <AutomationModelPickerSheet
        visible={modelPickerStage === 'open'}
        deviceId={selectedDeviceId}
        deviceName={targetName}
        draft={draft}
        onChange={(patch, display) => {
          setDraft((prev) => ({ ...prev, ...patch }));
          if (display !== undefined) setModelDisplay(display);
        }}
        onClose={() => setModelPickerStage('closing')}
        onClosed={() => setModelPickerStage('closed')}
      />
    ) : null}
    </>
  );
}
