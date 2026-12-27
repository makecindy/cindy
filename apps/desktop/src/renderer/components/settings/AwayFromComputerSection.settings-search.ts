import { isAwayGuardSupportedPlatform } from '../../../shared/awayGuard';
import { defineSettings, type SettingsSearchModule } from './settingsSearchTypes';

function showsAwayModes(platform: string, osRelease: string | undefined): boolean {
  return platform === 'linux' || isAwayGuardSupportedPlatform(platform, osRelease ?? '');
}

export const awayFromComputerSettings = defineSettings({
  awayModeSystem: {
    id: 'settings.awayFromComputer.mode.system',
    fallbackTargetId: 'settings-away-from-computer',
    tab: 'general',
    targetId: 'settings-away-mode-system',
    titleKey: 'settings.awayFromComputer.mode.system.label',
    sectionKey: 'settings.awayFromComputer.title',
    descriptionKey: 'settings.awayFromComputer.mode.system.hint',
    aliases: ['休眠', '熄屏', 'sleep', 'display off'],
    isVisible: ({ platform, osRelease, managedCloudInstance }) =>
      !managedCloudInstance && showsAwayModes(platform, osRelease),
  },
  devicesKeepAwake: {
    id: 'settings.devices.keepAwake',
    fallbackTargetId: 'settings-away-from-computer',
    tab: 'general',
    targetId: 'settings-search-settings-devices-keepAwake',
    titleKey: 'settings.awayFromComputer.mode.awake.label',
    sectionKey: 'settings.awayFromComputer.title',
    descriptionKey: 'settings.awayFromComputer.mode.awake.hint',
    keywordKeys: ['settings.devices.keepAwake'],
    aliases: ['休眠', '睡眠', '保持唤醒', '不休眠', 'sleep', 'keep awake', 'stay awake'],
    isVisible: ({ managedCloudInstance }) => !managedCloudInstance,
  },
  keepAwakeOnBattery: {
    id: 'settings.awayFromComputer.keepAwakeOnBattery',
    fallbackTargetId: 'settings-away-from-computer',
    tab: 'general',
    targetId: 'settings-away-keep-awake-on-battery',
    titleKey: 'settings.awayFromComputer.keepAwakeOnBattery',
    sectionKey: 'settings.awayFromComputer.title',
    descriptionKey: 'settings.awayFromComputer.batteryHint',
    isVisible: ({ platform, managedCloudInstance }) => !managedCloudInstance && ['darwin', 'win32'].includes(platform),
  },
  awayGuard: {
    id: 'settings.windowBehavior.awayGuard.label',
    fallbackTargetId: 'settings-away-from-computer',
    tab: 'general',
    targetId: 'settings-search-away-guard',
    titleKey: 'settings.windowBehavior.awayGuard.label',
    aliases: ['锁屏', '防窥', '隐私屏', '离开时继续工作', '遮挡屏幕', 'lock screen', 'privacy screen'],
    sectionKey: 'settings.awayFromComputer.title',
    descriptionKey: 'settings.windowBehavior.awayGuard.hint',
    descriptionKeyForContext: ({ platform }) =>
      platform === 'linux' ? 'settings.windowBehavior.awayGuard.hintLinux' : undefined,
    isVisible: ({ platform, managedCloudInstance }) => !managedCloudInstance && ['darwin', 'linux'].includes(platform),
  },
  awayGuardDelay: {
    id: 'settings.windowBehavior.awayGuard.delay.label',
    fallbackTargetId: 'settings-away-from-computer',
    tab: 'general',
    targetId: 'settings-search-away-guard-delay',
    titleKey: 'settings.windowBehavior.awayGuard.delay.label',
    sectionKey: 'settings.awayFromComputer.title',
    descriptionKey: 'settings.windowBehavior.awayGuard.delay.hint',
    options: [
      { value: '30', labelKey: 'settings.windowBehavior.awayGuard.delay.30' },
      { value: '60', labelKey: 'settings.windowBehavior.awayGuard.delay.60' },
      { value: '120', labelKey: 'settings.windowBehavior.awayGuard.delay.120' },
      { value: '300', labelKey: 'settings.windowBehavior.awayGuard.delay.300' },
      { value: 'system', labelKey: 'settings.windowBehavior.awayGuard.delay.system' },
    ],
    isVisible: ({ platform, managedCloudInstance }) => !managedCloudInstance && ['darwin', 'linux'].includes(platform),
  },
  awayGuardAppearance: {
    id: 'settings.windowBehavior.awayGuard.appearance.label',
    fallbackTargetId: 'settings-away-from-computer',
    tab: 'general',
    targetId: 'settings-search-away-guard-appearance',
    titleKey: 'settings.windowBehavior.awayGuard.appearance.label',
    sectionKey: 'settings.awayFromComputer.title',
    descriptionKey: 'settings.windowBehavior.awayGuard.appearance.hint',
    options: [
      { value: 'default', labelKey: 'settings.windowBehavior.awayGuard.appearance.default' },
      { value: 'black', labelKey: 'settings.windowBehavior.awayGuard.appearance.black' },
      { value: 'custom', labelKey: 'settings.windowBehavior.awayGuard.appearance.custom', descriptionKey: 'settings.windowBehavior.awayGuard.appearance.customHint' },
    ],
    aliases: ['隐私屏外观', '纯黑', '黑屏', '自定义图片', '自定义', 'privacy screen appearance', 'solid black', 'black', 'custom image', 'custom'],
    isVisible: ({ platform, osRelease, managedCloudInstance }) =>
      !managedCloudInstance && isAwayGuardSupportedPlatform(platform, osRelease ?? ''),
  },
  awayGuardShortcut: {
    id: 'settings.windowBehavior.awayGuard.shortcut.label',
    fallbackTargetId: 'settings-away-from-computer',
    tab: 'general',
    targetId: 'settings-search-away-guard-shortcut',
    titleKey: 'settings.windowBehavior.awayGuard.shortcut.label',
    sectionKey: 'settings.awayFromComputer.title',
    descriptionKey: 'settings.windowBehavior.awayGuard.shortcut.hint',
    aliases: ['隐私屏快捷键', '锁屏快捷键', 'privacy screen shortcut', 'lock shortcut'],
    isVisible: ({ platform, osRelease, managedCloudInstance }) =>
      !managedCloudInstance && isAwayGuardSupportedPlatform(platform, osRelease ?? ''),
  },
});

export default {
  id: 'AwayFromComputerSection',
  order: 31,
  entries: Object.values(awayFromComputerSettings),
} satisfies SettingsSearchModule;
