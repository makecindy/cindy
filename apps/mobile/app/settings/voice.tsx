import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Alert, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/auth/AuthContext';
import { ErrorNotice, ErrorNoticeAction } from '@/components/ErrorNotice';
import { getActiveMobileSessionRealm } from '@/config/env';
import {
  getMobileSpeakerFilterSnapshot,
  hydrateMobileSpeakerFilter,
  subscribeMobileSpeakerFilter,
} from '@/session/mobileSpeakerFilter';
import {
  hydrateAllCachedMobileVoiceDictionaries,
  readCachedMobileVoiceDictionarySnapshot,
  subscribeMobileVoiceDictionaryCache,
} from '@/session/mobileVoiceDictionaryCache';
import { buildMobileVoiceDictionaryEntryViews } from '@/session/mobileVoiceDictionaryView';
import { hydrateMobileVoiceInteractionSounds } from '@/session/mobileVoiceInteractionSoundStore';
import { useSettingsDeviceDirectory } from '@/session/settingsDeviceDirectory';
import {
  ActionInfoRow,
  SettingsGroup,
  SettingsSwitchRow,
} from '@/session/SettingsGroupRows';
import { SettingsSubpage } from '@/settings/SettingsSubpage';
import { spacing, useTheme } from '@/theme';
import { useGlobalVoiceSettings } from '@/voice-call/voiceSettingsStore';
import { voiceConversationMode } from '@/voice-call/globalVoiceSettingsView';
import { hasVoiceSettingsOverride } from '@/voice-call/mobileVoiceSettingsModel';
import {
  REALTIME_PICKERS,
  SPEECH_PICKERS,
  useVoicePickers,
  type VoicePickerId,
  type VoicePickers,
} from '@/voice-call/useVoicePickers';
import { VoiceChoiceSheet } from '@/voice-call/VoiceChoiceSheet';
import { VoicePickerRow } from '@/voice-call/VoicePickerRow';
import {
  formatVoiceKeyboardEntryStatus,
  useVoiceKeyboardStatus,
} from '@/voice-keyboard/useVoiceKeyboardStatus';

function readParamString(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '');
}

function useVoiceDictionaryCount(deviceIds: readonly string[]): number {
  const [cachedHostIds, setCachedHostIds] = useState<readonly string[]>([]);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void hydrateAllCachedMobileVoiceDictionaries()
      .then((hosts) => {
        if (cancelled) return;
        setCachedHostIds(hosts);
        setRevision((value) => value + 1);
      })
      .catch(() => undefined);
    const unsubscribe = subscribeMobileVoiceDictionaryCache(() => setRevision((value) => value + 1));
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);
  return useMemo(
    () =>
      buildMobileVoiceDictionaryEntryViews(
        [...new Set([...deviceIds, ...cachedHostIds])].map((hostId) =>
          readCachedMobileVoiceDictionarySnapshot(hostId)),
      ).length,
    [cachedHostIds, deviceIds, revision],
  );
}

export default function VoiceSettingsScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ deviceId?: string | string[] }>();
  const requestedDeviceId = readParamString(params.deviceId);
  const { t } = useTranslation();
  const { accountGeneration } = useAuth();
  const { colors } = useTheme();
  const { desktopDevices, loadFailure, retry } = useSettingsDeviceDirectory();
  const speakerFilter = useSyncExternalStore(
    subscribeMobileSpeakerFilter,
    getMobileSpeakerFilterSnapshot,
  );
  const { status: voiceKeyboardStatus } = useVoiceKeyboardStatus();
  const [selectedDeviceId, setSelectedDeviceId] = useState(requestedDeviceId);
  const [sheetId, setSheetId] = useState<VoicePickerId | null>(null);
  const [sheetVisible, setSheetVisible] = useState(false);

  useEffect(() => {
    void hydrateMobileSpeakerFilter();
    void hydrateMobileVoiceInteractionSounds().catch(() => undefined);
  }, []);

  const deviceIds = useMemo(() => desktopDevices.map((device) => device.deviceId), [desktopDevices]);
  const dictionaryCount = useVoiceDictionaryCount(deviceIds);
  const activeDevice =
    desktopDevices.find((device) => device.deviceId === selectedDeviceId)
    ?? desktopDevices.find((device) => device.deviceId === requestedDeviceId)
    ?? desktopDevices.find((device) => device.online)
    ?? desktopDevices[0]
    ?? null;
  const activeDeviceId = activeDevice?.deviceId;
  useEffect(() => {
    if (activeDeviceId) setSelectedDeviceId(activeDeviceId);
  }, [activeDeviceId]);

  const online = Boolean(activeDevice?.online);
  const deviceName = activeDevice?.name ?? '';
  const { error, loading, reload, save, saveFailed, settings } = useGlobalVoiceSettings(activeDeviceId, online);
  const { clearSpeechDraft, pickers: voicePickers, speechDraftIncomplete } = useVoicePickers({
    currency: accountGeneration >= 0 && getActiveMobileSessionRealm() === 'cn' ? 'CNY' : 'USD',
    deviceId: activeDeviceId,
    deviceName,
    online,
    openId: sheetVisible ? sheetId : null,
    save,
    settings,
  });

  const hostTitle = t('settings.voice.hostSection');
  const pickers: VoicePickers = {
    ...voicePickers,
    ...(activeDeviceId && desktopDevices.length > 1
      ? {
          host: {
            label: hostTitle,
            value: deviceName,
            menu: true,
            content: {
              id: 'host',
              title: hostTitle,
              selectedId: activeDeviceId,
              sections: [{
                key: 'hosts',
                choices: desktopDevices.map((device) => ({
                  id: device.deviceId,
                  title: device.name,
                  detail: t(device.online ? 'settings.voice.hostOnline' : 'settings.voice.hostOffline'),
                })),
              }],
              onSelect: setSelectedDeviceId,
            },
          },
        }
      : {}),
  };
  const openSheet = useCallback((id: VoicePickerId) => {
    setSheetId(id);
    setSheetVisible(true);
  }, []);
  const pickerRows = (ids: readonly VoicePickerId[], disabled = !online) =>
    ids.flatMap((id) => {
      const picker = pickers[id];
      return picker
        ? [
            <VoicePickerRow
              disabled={disabled}
              expanded={sheetVisible && sheetId === id}
              key={id}
              onOpen={() => openSheet(id)}
              picker={picker}
              testID={`settings.voice.${id}`}
            />,
          ]
        : [];
    });

  const mode = settings ? voiceConversationMode(settings) : null;
  const speechRows = settings ? [
    ...pickerRows(SPEECH_PICKERS),
    <SettingsSwitchRow
      disabled={!online}
      key="sentence-playback"
      label={t('settings.voice.sentencePlayback')}
      onValueChange={(sentencePlayback) => save({ sentencePlayback })}
      switchTestID="settings.voice.sentencePlaybackSwitch"
      testID="settings.voice.sentencePlaybackRow"
      value={settings.sentencePlayback !== false}
    />,
  ] : [];
  const speechMessages = [speechDraftIncomplete && { text: t('settings.voice.speechDraftHint') }];

  const confirmRestore = () => {
    Alert.alert(t('settings.voice.restoreConfirmTitle'), t('settings.voice.restoreConfirmMessage'), [
      { text: t('shared.cancel'), style: 'cancel' },
      {
        text: t('settings.voice.restoreConfirmAction'),
        style: 'destructive',
        onPress: () => {
          clearSpeechDraft();
          save({
            mode: null,
            realtimeSelection: null,
            speechSelection: null,
            sentencePlayback: null,
            ...(typeof settings?.openingGreeting === 'boolean' ? { openingGreeting: null } : {}),
          });
        },
      },
    ]);
  };

  const readFailed = activeDevice
    ? online && (error === 'failed' || error === 'offline') && !(settings && saveFailed)
    : Boolean(loadFailure);
  const retrying = activeDevice ? loading : Boolean(loadFailure?.retrying);
  const notice = readFailed ? (
    <ErrorNotice
      accessibilityRole="alert"
      actions={
        <ErrorNoticeAction
          disabled={retrying}
          label={t('message.voiceCall.settings.retry')}
          onPress={activeDevice ? reload : retry}
          testID="settings.voice.retry"
        />
      }
      message={t('message.voiceCall.settings.loadFailed')}
    />
  ) : !online ? (
    <ErrorNotice
      message={activeDevice
        ? t('message.voiceCall.settings.offline', { device: deviceName })
        : t('settings.voice.noOnlineHost')}
      tone="neutral"
    />
  ) : error === 'unsupported_host' ? (
    <ErrorNotice
      message={t('message.voiceCall.settings.hostUpgrade', { device: deviceName })}
      tone="neutral"
    />
  ) : saveFailed ? (
    <ErrorNotice accessibilityRole="alert" message={t('message.voiceCall.settings.saveFailed')} />
  ) : null;

  return (
    <SettingsSubpage
      overlays={
        <VoiceChoiceSheet
          content={sheetId ? pickers[sheetId]?.content ?? null : null}
          onClose={() => setSheetVisible(false)}
          onClosed={() => setSheetId(null)}
          visible={sheetVisible}
        />
      }
      testID="settings.voice"
      title={t('settings.voice.screenTitle')}
    >
      {pickers.host ? (
        <SettingsGroup footer={t('settings.voice.hostHint')}>{pickerRows(['host'], false)}</SettingsGroup>
      ) : null}
      {notice}

      {settings ? (
        <>
          <SettingsGroup
            footer={t(mode === 'realtime' ? 'settings.voice.modeRealtimeHint' : 'settings.voice.modeSpeechHint')}
            messages={mode === 'speech' ? speechMessages : undefined}
            testID="settings.voice.conversation"
            title={t('settings.voice.conversationModeTitle')}
          >
            {pickerRows(['mode'])}
            {mode === 'realtime' ? pickerRows(REALTIME_PICKERS) : speechRows}
          </SettingsGroup>

          {mode === 'realtime' ? (
            <SettingsGroup
              footer={t('settings.voice.readAloudHint')}
              messages={speechMessages}
              testID="settings.voice.readAloud"
              title={t('settings.voice.readAloudTitle')}
            >
              {speechRows}
            </SettingsGroup>
          ) : settings.models.length > 0 ? (
            <SettingsGroup
              footer={t('settings.voice.companionRealtimeHint')}
              testID="settings.voice.companionRealtime"
              title={t('message.voiceCall.settings.modeRealtime')}
            >
              {pickerRows(REALTIME_PICKERS)}
            </SettingsGroup>
          ) : null}

          {typeof settings.playInteractionSound === 'boolean' ||
          typeof settings.openingGreeting === 'boolean' ? (
            <SettingsGroup
              footer={t('settings.voice.callPromptsHint')}
              testID="settings.voice.callPromptsGroup"
              title={t('settings.voice.callPromptsTitle')}
            >
              {typeof settings.playInteractionSound === 'boolean' ? (
                <SettingsSwitchRow
                  disabled={!online}
                  key="call-interaction-sound"
                  label={t('settings.voice.interactionSound')}
                  onValueChange={(playInteractionSound) => save({ playInteractionSound })}
                  switchTestID="settings.voice.interactionSoundSwitch"
                  testID="settings.voice.interactionSoundRow"
                  value={settings.playInteractionSound}
                />
              ) : null}
              {typeof settings.openingGreeting === 'boolean' ? (
                <SettingsSwitchRow
                  disabled={!online}
                  key="call-opening-greeting"
                  label={t('settings.voice.openingGreeting')}
                  onValueChange={(openingGreeting) => save({ openingGreeting })}
                  switchTestID="settings.voice.openingGreetingSwitch"
                  testID="settings.voice.openingGreetingRow"
                  value={settings.openingGreeting}
                />
              ) : null}
            </SettingsGroup>
          ) : null}
        </>
      ) : online && loading ? (
        <View style={styles.loading}>
          <ActivityIndicator color={colors.textSecondary} />
        </View>
      ) : null}

      <SettingsGroup
        footer={t('settings.voice.sharedSectionHint')}
        testID="settings.voice.sharedGroup"
        title={t('settings.voice.sharedSectionTitle')}
      >
        <ActionInfoRow
          accessibilityLabel={t('settings.voiceDictionary.openAccessibility')}
          key="voice-dictionary"
          label={t('settings.voiceDictionary.screenTitle')}
          onPress={() => router.push('/settings/voice-dictionary')}
          testID="settings.voice.dictionaryRow"
          value={t('settings.voiceDictionary.entryCount', { count: dictionaryCount })}
        />
        {speakerFilter.supported ? (
          <ActionInfoRow
            accessibilityLabel={t('settings.voiceSpeakerFilter.openAccessibility')}
            key="voice-speaker-filter"
            label={t('settings.voiceSpeakerFilter.label')}
            onPress={() => router.push('/settings/voice-speaker-filter')}
            testID="settings.voice.speakerFilterRow"
            value={t(
              speakerFilter.enabled
                ? 'settings.voiceSpeakerFilter.on'
                : 'settings.voiceSpeakerFilter.off',
            )}
          />
        ) : null}
        {voiceKeyboardStatus.available ? (
          <ActionInfoRow
            accessibilityLabel={t('settings.voiceKeyboard.openAccessibility')}
            key="voice-keyboard"
            label={t('settings.voiceKeyboard.label')}
            onPress={() => router.push('/settings/voice-keyboard')}
            testID="settings.voice.keyboardRow"
            value={formatVoiceKeyboardEntryStatus(voiceKeyboardStatus, t)}
          />
        ) : null}
      </SettingsGroup>

      {settings && hasVoiceSettingsOverride(settings) ? (
        <SettingsGroup>
          <ActionInfoRow
            accessibilityLabel={t('settings.voice.restoreDefaults')}
            chevron={false}
            disabled={!online}
            key="restore-defaults"
            label={t('settings.voice.restoreDefaults')}
            onPress={confirmRestore}
            testID="settings.voice.restoreDefaults"
          />
        </SettingsGroup>
      ) : null}
    </SettingsSubpage>
  );
}

const styles = StyleSheet.create({
  loading: { alignItems: 'center', paddingVertical: spacing.xxl },
});
