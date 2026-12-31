import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, StyleSheet, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/auth/AuthContext';
import { ErrorNotice, ErrorNoticeAction } from '@/components/ErrorNotice';
import { getActiveMobileSessionRealm } from '@/config/env';
import {
  computeContextSheetSnapHeights,
  type ContextSheetSnap,
} from '@/session/contextSheetModel';
import { ActionInfoRow, SettingsGroup } from '@/session/SettingsGroupRows';
import { SheetModal } from '@/session/SheetModal';
import { SheetSurface } from '@/session/SheetSurface';
import { spacing, useTheme } from '@/theme';
import { useMobileVoiceCallState } from './mobileVoiceCallStore';
import {
  useCompanionVoicePickers,
  type CompanionVoicePickerId,
} from './useCompanionVoicePickers';
import { VoiceChoiceSurface } from './VoiceChoiceSheet';
import { VoicePickerRow } from './VoicePickerRow';
import { useCompanionVoiceSettings } from './voiceSettingsStore';

const PICKER_ORDER: readonly CompanionVoicePickerId[] = ['mode', 'model', 'protocol', 'voice'];

export interface MobileVoiceSettingsSheetProps {
  visible: boolean;
  deviceId: string;
  deviceName: string;
  botId: string;
  botName: string;
  online: boolean;
  onClose: () => void;
  onClosed?: () => void;
  onOpenGlobalVoiceSettings?: () => void;
}

export function MobileVoiceSettingsSheet(props: MobileVoiceSettingsSheetProps) {
  const { accountGeneration } = useAuth();
  const { onClose, onClosed, visible } = props;
  return (
    <SheetModal
      backdropTestID="voiceSettings.backdrop"
      keyboardAvoiding
      keyboardAvoidingBehavior="padding"
      nativePresentation
      onBackdropPress={onClose}
      onClosed={onClosed}
      onRequestClose={onClose}
      visible={visible}
    >
      <CompanionVoiceSettings
        {...props}
        currency={accountGeneration >= 0 && getActiveMobileSessionRealm() === 'cn' ? 'CNY' : 'USD'}
        key={JSON.stringify([accountGeneration, props.deviceId, props.botId])}
      />
    </SheetModal>
  );
}

function CompanionVoiceSettings({
  botId,
  botName,
  currency,
  deviceId,
  deviceName,
  onClose,
  online,
  onOpenGlobalVoiceSettings,
  visible,
}: MobileVoiceSettingsSheetProps & { currency: 'CNY' | 'USD' }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const heights = useMemo(
    () => computeContextSheetSnapHeights({ safeAreaTopInset: insets.top, screenHeight: height }),
    [height, insets.top],
  );
  const [snap, setSnap] = useState<ContextSheetSnap>('half');
  const [openId, setOpenId] = useState<CompanionVoicePickerId | null>(null);
  const callState = useMobileVoiceCallState();
  const { error, loading, reload, save, saveFailed, settings } = useCompanionVoiceSettings({
    active: visible, botId, deviceId, online,
  });
  const { fellBack, globalSummary, modelReady, overridden, pickers } = useCompanionVoicePickers({
    currency, deviceId, deviceName, online, openId, save, settings,
  });
  useEffect(() => {
    if (visible) setOpenId(null);
  }, [visible]);

  const open = openId ? pickers[openId] : undefined;
  if (open) {
    const back = () => setOpenId(null);
    return (
      <VoiceChoiceSurface
        content={open.content}
        key={open.content.id}
        onBack={back}
        onClose={onClose}
        onDone={back}
        visible={visible}
      />
    );
  }

  const inCall = callState.target?.botId === botId
    && callState.target.deviceId === deviceId
    && !['idle', 'paused', 'error'].includes(callState.snapshot.phase);
  const notice = !online ? (
    <ErrorNotice message={t('message.voiceCall.settings.offline', { device: deviceName })} tone="neutral" />
  ) : (error === 'failed' || error === 'offline') && !(settings && saveFailed) ? (
    <ErrorNotice
      accessibilityRole="alert"
      actions={(
        <ErrorNoticeAction
          disabled={loading}
          label={t('message.voiceCall.settings.retry')}
          onPress={reload}
          testID="voiceSettings.retry"
        />
      )}
      message={t('message.voiceCall.settings.loadFailed')}
    />
  ) : error === 'unsupported_host' ? (
    <ErrorNotice message={t('message.voiceCall.settings.hostUpgrade', { device: deviceName })} tone="neutral" />
  ) : saveFailed ? (
    <ErrorNotice accessibilityRole="alert" message={t('message.voiceCall.settings.saveFailed')} />
  ) : settings && !modelReady ? (
    <ErrorNotice message={t('message.voiceCall.settings.noModelsHint', { device: deviceName })} tone="neutral" />
  ) : fellBack ? (
    <ErrorNotice message={t('message.voiceCall.settings.voiceFallbackNotice')} tone="neutral" />
  ) : null;

  return (
    <SheetSurface
      bottomInset={insets.bottom}
      heights={heights}
      onClose={onClose}
      onSnapChange={setSnap}
      snap={snap}
      testID="voiceSettings"
      title={`${botName} · ${t('settings.voice.screenTitle')}`}
    >
      <View style={styles.content}>
        {notice}
        {settings ? (
          <>
            <SettingsGroup
              footer={inCall ? t('message.voiceCall.settings.nextCallHint') : null}
              testID="voiceSettings.companion"
            >
              {PICKER_ORDER.flatMap((id) => {
                const picker = pickers[id];
                return picker ? [
                  <VoicePickerRow
                    disabled={!online}
                    expanded={false}
                    key={id}
                    onOpen={() => setOpenId(id)}
                    picker={picker}
                    testID={`voiceSettings.${id}`}
                  />,
                ] : [];
              })}
            </SettingsGroup>
            {globalSummary && onOpenGlobalVoiceSettings ? (
              <SettingsGroup footer={t('message.voiceCall.settings.companionOverrideFootnote')}>
                <ActionInfoRow
                  accessibilityLabel={t('message.voiceCall.settings.globalVoice')}
                  key="global"
                  label={t('message.voiceCall.settings.globalVoice')}
                  onPress={onOpenGlobalVoiceSettings}
                  testID="voiceSettings.openGlobal"
                  value={globalSummary}
                />
              </SettingsGroup>
            ) : null}
            {overridden ? (
              <SettingsGroup>
                <ActionInfoRow
                  accessibilityLabel={t('message.voiceCall.settings.restoreFollowGlobal')}
                  chevron={false}
                  disabled={!online}
                  key="reset"
                  label={t('message.voiceCall.settings.restoreFollowGlobal')}
                  onPress={() => save({ override: null })}
                  testID="voiceSettings.override.reset"
                />
              </SettingsGroup>
            ) : null}
          </>
        ) : online && loading ? (
          <ActivityIndicator color={colors.textSecondary} style={styles.loading} />
        ) : null}
      </View>
    </SheetSurface>
  );
}

const styles = StyleSheet.create({
  content: { gap: spacing.xl, paddingTop: spacing.sm },
  loading: { paddingVertical: spacing.xxl },
});
