import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { AppState, Linking, Platform, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/auth/AuthContext';
import { formatRemoteError } from '@/device-link/remoteStatus';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { useSelfHostedRelay } from '@/device-link/selfHostedRelay';
import { CHAT_BACKGROUND_MODES, type ChatBackgroundMode, isChatBackgroundSupported, readChatBackgroundMode, writeChatBackgroundMode } from '@/notifications/chatBackground';
import {
  enablePushNotifications,
  isPushSupported,
  readPushEnabled,
  readPushPreviewEnabled,
  syncPushRegistration,
  writePushEnabled,
  writePushPreviewEnabled,
} from '@/notifications/pushNotifications';
import Notifications from '@/notifications/nativeNotifications';
import { usePaneViewport } from '@/platform/AdaptiveWindowContext';
import { SettingsSubpage } from '@/settings/SettingsSubpage';
import { computeContextSheetSnapHeights, type ContextSheetSnap } from '@/session/contextSheetModel';
import { MobileChoicePickerList } from '@/session/MobileChoicePickerList';
import { ChoicePickerRow, SettingsGroup, SettingsSwitchRow } from '@/session/SettingsGroupRows';
import { SheetModal } from '@/session/SheetModal';
import { SheetSurface } from '@/session/SheetSurface';
import { agentActivityNative } from '@/widgets/agentActivityPush';
import { saveLiveActivityPreference, useLiveActivityPreference } from '@/widgets/liveActivityPreference';

export default function NotificationSettingsScreen() {
  const { t } = useTranslation();
  const auth = useAuth();
  const selfHostedRelay = useSelfHostedRelay();
  const windowDimensions = useWindowDimensions();
  const safeAreaInsets = useSafeAreaInsets();
  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushPreview, setPushPreview] = useState(true);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushMessage, setPushMessage] = useState<string | null>(null);
  const [permissionStatus, setPermissionStatus] = useState<string | null>(null);
  const [permissionRejected, setPermissionRejected] = useState(false);
  const permissionSeq = useRef(0);
  const refreshPermission = useRef<() => void>(() => {});
  const [chatBackground, setChatBackground] = useState<ChatBackgroundMode>('auto');
  const [backgroundPickerOpen, setBackgroundPickerOpen] = useState(false);
  const [backgroundPickerSnap, setBackgroundPickerSnap] = useState<ContextSheetSnap>('half');
  const pushEnabledSeqRef = useRef(0);
  const pushPreviewSeqRef = useRef(0);
  const chatBackgroundSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    const enabledSeq = ++pushEnabledSeqRef.current;
    void readPushEnabled().then((enabled) => {
      if (!cancelled && pushEnabledSeqRef.current === enabledSeq) setPushEnabled(enabled);
    });
    const previewSeq = ++pushPreviewSeqRef.current;
    void readPushPreviewEnabled().then(value => {
      if (!cancelled && pushPreviewSeqRef.current === previewSeq) setPushPreview(value);
    });
    const refreshBackground = () => {
      const backgroundSeq = ++chatBackgroundSeqRef.current;
      void readChatBackgroundMode().then(value => {
        if (!cancelled && chatBackgroundSeqRef.current === backgroundSeq) setChatBackground(value);
      });
    };
    refreshBackground();
    const foreground = AppState.addEventListener('change', state => { if (state === 'active') refreshBackground(); });
    return () => {
      mountedRef.current = false;
      cancelled = true;
      foreground.remove();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      const seq = ++permissionSeq.current;
      void Notifications.getPermissionsAsync().then(result => {
        if (cancelled || seq !== permissionSeq.current) return;
        setPermissionStatus(result.status);
        if (result.status === 'granted') setPermissionRejected(false);
      }).catch(() => undefined);
    };
    refreshPermission.current = refresh;
    refresh();
    const listener = AppState.addEventListener('change', state => { if (state === 'active') refresh(); });
    return () => { cancelled = true; listener.remove(); };
  }, []);
  const togglePushNotifications = useCallback(async () => {
    if (pushBusy) return;
    permissionSeq.current += 1;
    setPermissionStatus(null);
    setPermissionRejected(false);
    setPushBusy(true);
    setPushMessage(null);
    const next = !pushEnabled;
    try {
      if (!next) {
        await writePushEnabled(false);
        pushEnabledSeqRef.current += 1;
        setPushEnabled(false);
        try {
          await syncPushRegistration({ enabled: false, apiFetch: auth.apiFetch });
        } catch {
          setPushMessage(t('settings.notifications.unregisterQueued'));
        }
        return;
      }
      const result = await enablePushNotifications({ apiFetch: auth.apiFetch,
        onEnabled: () => {
          pushEnabledSeqRef.current += 1;
          setPushEnabled(true);
        } });
      if (result === 'permission-denied') {
        setPermissionRejected(true);
        return;
      }
      if (result === 'local-only') setPushMessage(t('settings.notifications.googleUnavailable'));
    } catch (error) {
      setPushMessage(formatRemoteError(error));
    } finally {
      refreshPermission.current();
      setPushBusy(false);
    }
  }, [auth.apiFetch, pushBusy, pushEnabled, t]);

  const choicePickerHeights = computeContextSheetSnapHeights({
    safeAreaTopInset: safeAreaInsets.top,
    screenHeight: windowDimensions.height,
  });

  return (
    <SettingsSubpage
      testID="settings.notifications"
      title={t('settings.notifications.sectionTitle')}
      overlays={
        <SheetModal
          nativePresentation
          visible={backgroundPickerOpen}
          onBackdropPress={() => setBackgroundPickerOpen(false)}
          onRequestClose={() => setBackgroundPickerOpen(false)}
        >
          <NotificationPickerContent>
            <SheetSurface
              bottomInset={safeAreaInsets.bottom}
              heights={choicePickerHeights}
              onClose={() => setBackgroundPickerOpen(false)}
              onSnapChange={setBackgroundPickerSnap}
              snap={backgroundPickerSnap}
              title={t('settings.notifications.background')}
            >
              <MobileChoicePickerList
                activeId={chatBackground}
                options={CHAT_BACKGROUND_MODES.map(id => ({ id, label: t(`settings.notifications.backgroundModes.${id}`) }))}
                onSelect={value => {
                  const mode = CHAT_BACKGROUND_MODES.find(mode => mode === value);
                  if (!mode) return;
                  setBackgroundPickerOpen(false);
                  const writeSeq = ++chatBackgroundSeqRef.current;
                  void writeChatBackgroundMode(mode).then(() => {
                    if (mountedRef.current && chatBackgroundSeqRef.current === writeSeq) setChatBackground(mode);
                  }).catch(error => {
                    mobileDebugLog('warn', 'lifecycle', 'chat background write failed', error);
                    if (!mountedRef.current || chatBackgroundSeqRef.current !== writeSeq) return;
                    setPushMessage(formatRemoteError(error));
                    void readChatBackgroundMode().then(
                      actual => {
                        if (mountedRef.current && chatBackgroundSeqRef.current === writeSeq) setChatBackground(actual);
                      },
                      readError => {
                        mobileDebugLog('warn', 'lifecycle', 'chat background reconcile read failed', readError);
                      },
                    );
                  });
                }}
                testID="settings.backgroundPicker.option"
              />
            </SheetSurface>
          </NotificationPickerContent>
        </SheetModal>
      }
    >
      {isPushSupported() ? (
        <SettingsGroup
          footer={t('settings.notifications.taskDoneHint')
            + (isChatBackgroundSupported() ? ` ${t('settings.notifications.backgroundHint')}` : '')
            + (selfHostedRelay ? ` ${t('relay.settings.pushUnavailable')}` : '')}
          messages={[permissionRejected || (pushEnabled && permissionStatus === 'denied') ? { text: t('settings.notifications.permissionDenied'), testID: 'settings.pushPermission' } : null, pushMessage ? { text: pushMessage, testID: 'settings.pushMessage' } : null]}
          testID="settings.notifications.push"
        >
          <SettingsSwitchRow
            accessibilityLabel={t('settings.notifications.taskDone')}
            disabled={pushBusy}
            key="push-toggle"
            label={t('settings.notifications.taskDone')}
            onValueChange={() => void togglePushNotifications()}
            switchTestID="settings.pushToggle"
            testID="settings.pushToggleRow"
            value={pushEnabled}
          />
          <SettingsSwitchRow
            accessibilityLabel={t('settings.notifications.preview')}
            label={t('settings.notifications.preview')}
            value={pushPreview}
            disabled={pushBusy || !pushEnabled}
            onValueChange={() => {
              const next = !pushPreview;
              setPushBusy(true);
              void writePushPreviewEnabled(next).then(() => {
                pushPreviewSeqRef.current += 1;
                setPushPreview(next);
                return syncPushRegistration({ enabled: pushEnabled, apiFetch: auth.apiFetch });
              }).catch(error => setPushMessage(formatRemoteError(error))).finally(() => setPushBusy(false));
            }}
          />
          {isChatBackgroundSupported() ? <ChoicePickerRow
            expanded={backgroundPickerOpen}
            label={t('settings.notifications.background')}
            value={t(`settings.notifications.backgroundModes.${chatBackground}`)}
            onPress={() => { setBackgroundPickerSnap('half'); setBackgroundPickerOpen(true); }}
            testID="settings.backgroundPicker"
          /> : null}
        </SettingsGroup>
      ) : null}
      {agentActivityNative ? <LiveActivitySettingsGroup /> : null}
    </SettingsSubpage>
  );
}

function LiveActivitySettingsGroup() {
  const { t } = useTranslation();
  const isAndroid = Platform.OS === 'android';
  const preference = useLiveActivityPreference();
  const [saveFailed, setSaveFailed] = useState(false);
  const [systemDisabled, setSystemDisabled] = useState(false);

  useEffect(() => {
    const read = agentActivityNative?.getPushRegistration?.bind(agentActivityNative);
    if (!read) return;
    let cancelled = false;
    const refresh = () => {
      void read().then(
        registration => { if (!cancelled) setSystemDisabled(!registration.enabled); },
        () => undefined,
      );
    };
    refresh();
    const foreground = AppState.addEventListener('change', state => { if (state === 'active') refresh(); });
    const nativeSub = agentActivityNative?.addListener?.('pushRegistrationChanged', refresh);
    return () => {
      cancelled = true;
      foreground.remove();
      nativeSub?.remove();
    };
  }, []);

  const titleKey = isAndroid ? 'settings.notifications.liveUpdates' : 'settings.notifications.liveActivity';
  const hintKey = isAndroid ? 'settings.notifications.liveUpdatesHint' : 'settings.notifications.liveActivityHint';
  const systemOffKey = isAndroid ? 'settings.notifications.liveUpdatesSystemOff' : 'settings.notifications.liveActivitySystemOff';

  return (
    <SettingsGroup
      footer={t(hintKey)}
      footerAction={preference.enabled && systemDisabled ? {
        accessibilityLabel: t('settings.notifications.liveActivityOpenSystem'),
        accessibilityRole: 'link',
        label: t('settings.notifications.liveActivityOpenSystem'),
        onPress: () => {
          const openNative = agentActivityNative?.openSystemSettings?.bind(agentActivityNative);
          if (openNative) {
            void openNative().then(opened => {
              if (!opened) return Linking.openSettings();
            }).catch(() => Linking.openSettings().catch(() => undefined));
            return;
          }
          void Linking.openSettings().catch(() => undefined);
        },
        testID: 'settings.liveActivity.openSystem',
      } : null}
      messages={[
        preference.enabled && systemDisabled
          ? { text: t(systemOffKey), testID: 'settings.liveActivity.systemOff' }
          : null,
        saveFailed ? { text: t('settings.notifications.liveActivitySaveFailed'), testID: 'settings.liveActivity.saveFailed' } : null,
      ]}
      testID="settings.liveActivity"
    >
      <SettingsSwitchRow
        accessibilityLabel={t(titleKey)}
        disabled={!preference.ready}
        label={t(titleKey)}
        onValueChange={(next) => {
          setSaveFailed(false);
          void saveLiveActivityPreference(next).catch(() => setSaveFailed(true));
        }}
        switchTestID="settings.liveActivity.switch"
        testID="settings.liveActivity.row"
        value={preference.enabled}
      />
    </SettingsGroup>
  );
}

function NotificationPickerContent({ children }: { children: ReactNode }) {
  const viewport = usePaneViewport();
  return <View style={{ width: viewport.width }}>{children}</View>;
}
