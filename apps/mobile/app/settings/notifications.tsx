import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { AppState, Linking, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/auth/AuthContext';
import { formatRemoteError } from '@/device-link/remoteStatus';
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
import { usePaneViewport } from '@/platform/AdaptiveWindowContext';
import { SettingsSubpage } from '@/settings/SettingsSubpage';
import { computeContextSheetSnapHeights, type ContextSheetSnap } from '@/session/contextSheetModel';
import { MobileChoicePickerList } from '@/session/MobileChoicePickerList';
import { ChoicePickerRow, SettingsGroup, SettingsSwitchRow } from '@/session/SettingsGroupRows';
import { SheetModal } from '@/session/SheetModal';
import { SheetSurface } from '@/session/SheetSurface';
import { agentActivityNative } from '@/widgets/agentActivityPush';
import { saveLiveActivityPreference, useLiveActivityPreference } from '@/widgets/liveActivityPreference';

/** 通知：消息与任务推送、内容预览、后台接收，以及锁屏与灵动岛上的任务实时活动。 */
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
  const [chatBackground, setChatBackground] = useState<ChatBackgroundMode>('auto');
  const [backgroundPickerOpen, setBackgroundPickerOpen] = useState(false);
  const [backgroundPickerSnap, setBackgroundPickerSnap] = useState<ContextSheetSnap>('half');

  // 任务完成通知开关:开 → 请求系统权限 + 注册 APNs token 到 device-link server;
  // 关 → 注销 token。开关状态本机持久化,server 注册表是唯一发送依据。
  useEffect(() => {
    let cancelled = false;
    void readPushEnabled().then((enabled) => {
      if (!cancelled) setPushEnabled(enabled);
    });
    void readPushPreviewEnabled().then(value => { if (!cancelled) setPushPreview(value); });
    const refreshBackground = () => { void readChatBackgroundMode().then(value => { if (!cancelled) setChatBackground(value); }); };
    refreshBackground();
    const foreground = AppState.addEventListener('change', state => { if (state === 'active') refreshBackground(); });
    return () => {
      cancelled = true;
      foreground.remove();
    };
  }, []);

  const togglePushNotifications = useCallback(async () => {
    if (pushBusy) return;
    setPushBusy(true);
    setPushMessage(null);
    const next = !pushEnabled;
    try {
      if (!next) {
        // 关闭是用户明确的 opt-out:先落盘生效(离线也不允许开关弹回),
        // 注销请求失败则排队补偿,下次联网启动自动补上。
        await writePushEnabled(false);
        setPushEnabled(false);
        try {
          await syncPushRegistration({ enabled: false, apiFetch: auth.apiFetch });
        } catch {
          setPushMessage(t('settings.notifications.unregisterQueued'));
        }
        return;
      }
      const result = await enablePushNotifications({ apiFetch: auth.apiFetch,
        onEnabled: () => setPushEnabled(true) });
      if (result === 'permission-denied') {
        setPushMessage(t('settings.notifications.permissionDenied'));
        return; // 权限被拒:开关保持关闭,不落盘
      }
      if (result === 'local-only') setPushMessage(t('settings.notifications.googleUnavailable'));
    } catch (error) {
      setPushMessage(formatRemoteError(error));
    } finally {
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
                  void writeChatBackgroundMode(mode).then(() => setChatBackground(mode))
                    .catch(error => setPushMessage(formatRemoteError(error)));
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
          messages={[pushMessage ? { text: pushMessage, testID: 'settings.pushMessage' } : null]}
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

/**
 * 锁屏与灵动岛上的任务实时活动。iOS 把它和通知分开管理，这里也单独一个开关：
 * 关掉通知不影响它，关掉它也不影响通知。系统设置里关了「实时活动」时提示去系统开启。
 */
function LiveActivitySettingsGroup() {
  const { t } = useTranslation();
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
    return () => {
      cancelled = true;
      foreground.remove();
    };
  }, []);

  return (
    <SettingsGroup
      footer={t('settings.notifications.liveActivityHint')}
      footerAction={preference.enabled && systemDisabled ? {
        accessibilityLabel: t('settings.notifications.liveActivityOpenSystem'),
        accessibilityRole: 'link',
        label: t('settings.notifications.liveActivityOpenSystem'),
        onPress: () => { void Linking.openSettings().catch(() => undefined); },
        testID: 'settings.liveActivity.openSystem',
      } : null}
      messages={[
        preference.enabled && systemDisabled
          ? { text: t('settings.notifications.liveActivitySystemOff'), testID: 'settings.liveActivity.systemOff' }
          : null,
        saveFailed ? { text: t('settings.notifications.liveActivitySaveFailed'), testID: 'settings.liveActivity.saveFailed' } : null,
      ]}
      testID="settings.liveActivity"
    >
      <SettingsSwitchRow
        accessibilityLabel={t('settings.notifications.liveActivity')}
        disabled={!preference.ready}
        label={t('settings.notifications.liveActivity')}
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

// Native sheets measure RN contents intrinsically; use the actual sheet/pane width
// so the centered heading and choice rows do not shrink to the shortest label.
function NotificationPickerContent({ children }: { children: ReactNode }) {
  const viewport = usePaneViewport();
  return <View style={{ width: viewport.width }}>{children}</View>;
}
