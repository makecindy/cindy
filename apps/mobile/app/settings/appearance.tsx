import { useCallback, useMemo, useState } from 'react';
import { Alert, Platform, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { NativePullDownMenu, usesNativePullDownMenu } from '@/platform/chrome';
import { AppIconSettings, useAppIconChoice } from '@/settings/AppIconSettings';
import { ReadingAppearancePreview, ReadingSizeSetting, StatusColorsSetting } from '@/settings/ReadingAppearanceSettings';
import { SettingsSubpage } from '@/settings/SettingsSubpage';
import { UserBubbleSettings } from '@/settings/UserBubbleSettings';
import type { MobileChoiceOption } from '@/session/agentCapabilities';
import { computeContextSheetSnapHeights, type ContextSheetSnap } from '@/session/contextSheetModel';
import { MobileChoicePickerList } from '@/session/MobileChoicePickerList';
import { ActionInfoRow, ChoicePickerRow, SettingsGroup } from '@/session/SettingsGroupRows';
import { SheetModal } from '@/session/SheetModal';
import { SheetSurface } from '@/session/SheetSurface';
import { THEME_PREFERENCES, useTheme } from '@/theme';
import { supportsAppWallpaper, useAppWallpaper } from '@/theme/wallpaper';
import { useGuardedPush } from '@/utils/useGuardedPush';

/** 外观：显示模式、阅读字号与状态色、壁纸、我的气泡与 App 图标。 */
export default function AppearanceSettingsScreen() {
  const { t } = useTranslation();
  const push = useGuardedPush();
  const appIconChoice = useAppIconChoice();
  const { preference: themePreference, setPreference: setThemePreference } = useTheme();
  const { selected: wallpaper } = useAppWallpaper();
  const windowDimensions = useWindowDimensions();
  const safeAreaInsets = useSafeAreaInsets();
  const [appearancePickerOpen, setAppearancePickerOpen] = useState(false);
  const [appearancePickerSnap, setAppearancePickerSnap] = useState<ContextSheetSnap>('half');
  const wallpaperLabel = t('settings.appearance.wallpaper.title');
  const wallpaperName = t(`settings.appearance.wallpaper.options.${wallpaper}`);

  const appearancePickerOptions = useMemo<readonly MobileChoiceOption[]>(
    () => THEME_PREFERENCES.map((option) => ({
      id: option,
      label: t(`settings.appearance.options.${option}`),
    })),
    [t],
  );
  const openAppearancePicker = useCallback(() => {
    setAppearancePickerSnap('half');
    setAppearancePickerOpen(true);
  }, []);
  // 显示模式:默认跟随系统,手动选择浅色 / 深色即持久化 override(恢复跟随系统 = 清除 override)
  const selectAppearance = useCallback((next: string) => {
    const nextPreference = THEME_PREFERENCES.find((option) => option === next);
    if (!nextPreference) return;
    setAppearancePickerOpen(false);
    // 本次会话已切换;只有本机存储写失败时提示下次启动会回到原设置。
    setThemePreference(nextPreference).catch(() => {
      Alert.alert(t('settings.appearance.modeLabel'), t('settings.appearance.saveFailed'));
    });
  }, [setThemePreference, t]);
  const choicePickerHeights = useMemo(
    () => computeContextSheetSnapHeights({
      safeAreaTopInset: safeAreaInsets.top,
      screenHeight: windowDimensions.height,
    }),
    [safeAreaInsets.top, windowDimensions.height],
  );

  return (
    <SettingsSubpage
      testID="settings.appearancePage"
      title={t('settings.appearance.title')}
      overlays={
        <SheetModal
          backdropTestID="settings.appearancePicker.backdrop"
          nativePresentation
          onBackdropPress={() => setAppearancePickerOpen(false)}
          onRequestClose={() => setAppearancePickerOpen(false)}
          visible={appearancePickerOpen}
        >
          <SheetSurface
            bottomInset={safeAreaInsets.bottom}
            heights={choicePickerHeights}
            onClose={() => setAppearancePickerOpen(false)}
            onSnapChange={setAppearancePickerSnap}
            snap={appearancePickerSnap}
            testID="settings.appearancePicker"
            title={t('settings.appearance.modeLabel')}
          >
            <MobileChoicePickerList
              activeId={themePreference}
              onSelect={selectAppearance}
              options={appearancePickerOptions}
              testID="settings.appearancePicker.option"
            />
          </SheetSurface>
        </SheetModal>
      }
    >
      <SettingsGroup testID="settings.appearance">
        <NativePullDownMenu
          actions={THEME_PREFERENCES.map((option) => ({
            id: option,
            state: option === themePreference ? 'on' : 'off',
            title: t(`settings.appearance.options.${option}`),
          }))}
          onAction={selectAppearance}
        >
          <ChoicePickerRow
            expanded={appearancePickerOpen}
            label={t('settings.appearance.modeLabel')}
            onPress={usesNativePullDownMenu() ? () => undefined : openAppearancePicker}
            testID="settings.appearance.picker"
            value={t(`settings.appearance.options.${themePreference}`)}
          />
        </NativePullDownMenu>
        <ReadingSizeSetting />
        <StatusColorsSetting />
        <ReadingAppearancePreview />
        {supportsAppWallpaper(Platform.OS) && <ActionInfoRow
          label={wallpaperLabel}
          value={wallpaperName}
          accessibilityLabel={`${wallpaperLabel}: ${wallpaperName}`}
          onPress={() => push('/settings/wallpaper')}
          testID="settings.wallpaper.open"
        />}
        <UserBubbleSettings />
        {appIconChoice ? <AppIconSettings choice={appIconChoice} /> : null}
      </SettingsGroup>
    </SettingsSubpage>
  );
}
