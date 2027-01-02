import { useCallback, useState } from 'react';
import { Linking, Pressable, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Text, TextInput } from '@/components/AppText';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { MainWindowActionButton, StatusDot } from '@/components/MobilePrimitives';
import { ActionInfoRow, InfoRow, SettingsGroup, useSettingsRowStyles } from '@/session/SettingsGroupRows';
import { SettingsSubpage } from '@/settings/SettingsSubpage';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { armVoiceKeyboard, disarmVoiceKeyboard } from '@/voice-keyboard/voiceKeyboardController';
import { useVoiceKeyboardStatus } from '@/voice-keyboard/useVoiceKeyboardStatus';

export function VoiceKeyboardSettingsScreen() {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const rowStyles = useSettingsRowStyles();
  const styles = useThemedStyles(makeStyles);
  const { status, refresh } = useVoiceKeyboardStatus();
  const [arming, setArming] = useState(false);
  const [disarming, setDisarming] = useState(false);
  const [armFailed, setArmFailed] = useState(false);
  const [testDraft, setTestDraft] = useState('');

  const openSystemSettings = useCallback(() => {
    void Linking.openSettings().catch(() => undefined);
  }, []);

  const handleArm = useCallback(async () => {
    if (arming || disarming) return;
    setArming(true);
    setArmFailed(false);
    try {
      const armedUntilMs = await armVoiceKeyboard();
      if (armedUntilMs <= 0) {
        setArmFailed(true);
      }
      refresh();
    } catch {
      setArmFailed(true);
    } finally {
      setArming(false);
    }
  }, [arming, disarming, refresh]);

  const handleDisarm = useCallback(async () => {
    if (arming || disarming) return;
    setDisarming(true);
    setArmFailed(false);
    try {
      await disarmVoiceKeyboard();
      refresh();
    } finally {
      setDisarming(false);
    }
  }, [arming, disarming, refresh]);

  if (!status.available) {
    return (
      <SettingsSubpage testID="settings.voiceKeyboard" title={t('settings.voiceKeyboard.screenTitle')}>
        <SettingsGroup testID="settings.voiceKeyboard.unavailableGroup">
          <InfoRow
            label={t('settings.voiceKeyboard.label')}
            testID="settings.voiceKeyboard.unavailableRow"
            value={t('settings.voiceKeyboard.unavailable')}
          />
        </SettingsGroup>
      </SettingsSubpage>
    );
  }

  const keyboardAdded = status.systemEnabled === true;
  const step1Primary = status.systemEnabled !== true;
  const step2Primary = !step1Primary && !status.armed;
  const channelStatusText = status.armed
    ? t('settings.voiceKeyboard.channelArmed', { minutes: status.remainingMinutes })
    : t('settings.voiceKeyboard.channelIdle');

  return (
    <SettingsSubpage
      keyboardShouldPersistTaps="handled"
      testID="settings.voiceKeyboard"
      title={t('settings.voiceKeyboard.screenTitle')}
    >
      <SettingsGroup
        footer={t('settings.voiceKeyboard.step1Footer')}
        testID="settings.voiceKeyboard.step1Group"
        title={t('settings.voiceKeyboard.step1Title')}
      >
        {status.systemEnabled !== null ? (
          <View style={rowStyles.row} testID="settings.voiceKeyboard.systemStatusRow">
            <View style={rowStyles.rowLine}>
              <StatusDot tone={keyboardAdded ? 'ready' : 'off'} />
              <Text style={rowStyles.rowLabel}>{t('settings.voiceKeyboard.systemStatusLabel')}</Text>
              <Text numberOfLines={1} style={rowStyles.rowValue}>
                {t(keyboardAdded ? 'settings.voiceKeyboard.statusAdded' : 'settings.voiceKeyboard.statusNotAdded')}
              </Text>
            </View>
          </View>
        ) : null}
        <View style={styles.stepsBlock} testID="settings.voiceKeyboard.stepsGuide">
          <View style={styles.stepItem}>
            <View style={styles.stepBadge}>
              <Text style={styles.stepBadgeText}>1</Text>
            </View>
            <Text style={styles.stepText}>{t('settings.voiceKeyboard.step1Line1')}</Text>
          </View>
          <View style={styles.stepItem}>
            <View style={styles.stepBadge}>
              <Text style={styles.stepBadgeText}>2</Text>
            </View>
            <Text style={styles.stepText}>{t('settings.voiceKeyboard.step1Line2')}</Text>
          </View>
        </View>
        <View style={styles.actionRow}>
          <MainWindowActionButton
            action={{
              accessibilityLabel: t('settings.voiceKeyboard.openSettings'),
              label: t('settings.voiceKeyboard.openSettings'),
              onPress: openSystemSettings,
              testID: 'settings.voiceKeyboard.openSettingsButton',
              tone: step1Primary ? 'primary' : 'secondary',
            }}
            grow
          />
        </View>
      </SettingsGroup>

      <SettingsGroup
        footer={t('settings.voiceKeyboard.step2Footer')}
        footerAction={armFailed ? {
          accessibilityLabel: t('settings.voiceKeyboard.openSettings'),
          label: t('settings.voiceKeyboard.openSettingsForMic'),
          onPress: openSystemSettings,
          testID: 'settings.voiceKeyboard.openMicSettings',
        } : null}
        messages={[
          armFailed && {
            testID: 'settings.voiceKeyboard.armFailedMessage',
            text: t('settings.voiceKeyboard.armFailed'),
          },
        ]}
        testID="settings.voiceKeyboard.step2Group"
        title={t('settings.voiceKeyboard.step2Title')}
      >
        <View style={rowStyles.row} testID="settings.voiceKeyboard.channelStatusRow">
          <View style={rowStyles.rowLine}>
            <StatusDot tone={status.armed ? 'ready' : 'off'} />
            <Text style={rowStyles.rowLabel}>{t('settings.voiceKeyboard.channelStatusLabel')}</Text>
            <Text numberOfLines={1} style={[rowStyles.rowValue, styles.tabularValue]}>
              {channelStatusText}
            </Text>
          </View>
        </View>
        <View style={styles.actionRow}>
          <MainWindowActionButton
            action={{
              accessibilityLabel: t(
                status.armed
                  ? 'settings.voiceKeyboard.extendChannel'
                  : 'settings.voiceKeyboard.enableChannel',
              ),
              busy: arming,
              disabled: disarming,
              label: t(
                status.armed
                  ? 'settings.voiceKeyboard.extendChannel'
                  : 'settings.voiceKeyboard.enableChannel',
              ),
              onPress: () => {
                void handleArm();
              },
              testID: 'settings.voiceKeyboard.armButton',
              tone: step2Primary ? 'primary' : 'secondary',
            }}
            grow
          />
        </View>
        {status.armed ? (
          <ActionInfoRow
            accessibilityLabel={t('settings.voiceKeyboard.disableChannel')}
            chevron={false}
            disabled={arming || disarming}
            label={t('settings.voiceKeyboard.disableChannel')}
            onPress={() => {
              void handleDisarm();
            }}
            testID="settings.voiceKeyboard.disarmRow"
          />
        ) : null}
      </SettingsGroup>

      <SettingsGroup
        footer={t('settings.voiceKeyboard.tryFooter')}
        testID="settings.voiceKeyboard.tryGroup"
        title={t('settings.voiceKeyboard.tryTitle')}
        titleAccessory={testDraft.length > 0 ? (
          <Pressable
            accessibilityLabel={t('settings.voiceKeyboard.clearDraft')}
            accessibilityRole="button"
            hitSlop={8}
            onPress={() => setTestDraft('')}
            style={({ pressed }) => [styles.clearButton, pressed && styles.pressed]}
            testID="settings.voiceKeyboard.clearDraftButton"
          >
            <Text style={styles.clearButtonText}>{t('settings.voiceKeyboard.clearDraft')}</Text>
          </Pressable>
        ) : null}
      >
        <TextInput
          accessibilityLabel={t('settings.voiceKeyboard.tryTitle')}
          multiline
          onChangeText={setTestDraft}
          placeholder={t('settings.voiceKeyboard.tryPlaceholder')}
          placeholderTextColor={colors.textPlaceholder}
          style={styles.tryInput}
          testID="settings.voiceKeyboard.tryInput"
          textAlignVertical="top"
          value={testDraft}
        />
      </SettingsGroup>
    </SettingsSubpage>
  );
}

export default VoiceKeyboardSettingsScreen;

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  stepsBlock: {
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  stepItem: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  stepBadge: {
    alignItems: 'center',
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.pill,
    height: 20,
    justifyContent: 'center',
    marginTop: 1,
    width: 20,
  },
  stepBadgeText: {
    color: colors.textSecondary,
    fontSize: typeScale.micro,
    fontVariant: ['tabular-nums'],
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.micro,
  },
  stepText: {
    color: colors.textSecondary,
    flex: 1,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  actionRow: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  tabularValue: {
    fontVariant: ['tabular-nums'],
  },
  tryInput: {
    color: colors.textPrimary,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    minHeight: 96,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  clearButton: {
    paddingHorizontal: spacing.xs,
    paddingVertical: 2,
  },
  clearButtonText: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  pressed: mobileInteractionStyles.pressed,
});
