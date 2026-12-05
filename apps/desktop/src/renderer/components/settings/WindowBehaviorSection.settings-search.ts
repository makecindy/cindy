import { defineSettings, type SettingsSearchModule } from './settingsSearchTypes';

/** Search entries owned by WindowBehaviorSection. */
export const windowBehaviorSettings = defineSettings({
  loginItemLabel: {
    id: 'settings.windowBehavior.loginItem.label',
    fallbackTargetId: 'settings-window-behavior',
    tab: 'general',
    targetId: 'settings-search-login-item',
    titleKey: 'settings.windowBehavior.loginItem.label',
    aliases: ['开机启动', '开机自启', '开机自动启动', 'startup', 'launch at login'],
    sectionKey: 'settings.sections.windowBehavior',
    descriptionKey: 'settings.windowBehavior.loginItem.hint',
    isVisible: ({ platform, managedCloudInstance }) =>
      platform === 'darwin' || platform === 'win32' || (platform === 'linux' && !managedCloudInstance),
  },
  menubarLabel: {
    id: 'settings.windowBehavior.menubar.label',
    fallbackTargetId: 'settings-window-behavior',
    tab: 'general',
    targetId: 'settings-search-menubar',
    titleKey: 'settings.windowBehavior.menubar.label',
    sectionKey: 'settings.sections.windowBehavior',
    descriptionKey: 'settings.windowBehavior.menubar.hint',
    isVisible: ({ platform }) => platform === 'darwin',
  },
  trayCardLabel: {
    id: 'settings.windowBehavior.trayCard.label',
    fallbackTargetId: 'settings-window-behavior',
    tab: 'general',
    targetId: 'settings-search-tray-card',
    titleKey: 'settings.windowBehavior.trayCard.label',
    // 用户按现象搜「托盘弹窗」「悬停弹窗」，看不到设置名「托盘悬浮卡片」就会以为
    // 没有这个开关（#14483）。别名只进搜索索引，不进界面文案。
    aliases: ['托盘弹窗', '悬停弹窗', '托盘自动弹出'],
    sectionKey: 'settings.sections.windowBehavior',
    descriptionKey: 'settings.windowBehavior.trayCard.hint',
    aliases: ['托盘弹窗', '悬停弹窗', '托盘自动弹出'],
    isVisible: ({ platform }) => platform === 'win32',
  },
  linuxTrayCardLabel: {
    id: 'settings.windowBehavior.linuxTrayCard.label',
    fallbackTargetId: 'settings-window-behavior',
    tab: 'general',
    targetId: 'settings-search-linux-tray-card',
    titleKey: 'settings.windowBehavior.linuxTrayCard.label',
    sectionKey: 'settings.sections.windowBehavior',
    descriptionKey: 'settings.windowBehavior.linuxTrayCard.hint',
    isVisible: ({ platform, linuxTrayCardAvailable }) =>
      platform === 'linux' && linuxTrayCardAvailable === true,
  },
  closeBehaviorLabel: {
    id: 'settings.windowBehavior.closeBehavior.label',
    fallbackTargetId: 'settings-window-behavior',
    tab: 'general',
    targetId: 'settings-search-settings-windowBehavior-closeBehavior-label',
    titleKey: 'settings.windowBehavior.closeBehavior.label',
    sectionKey: 'settings.sections.windowBehavior',
    descriptionKey: 'settings.windowBehavior.closeBehavior.hint',
    options: [
      { value: 'tray', labelKey: 'settings.windowBehavior.closeBehavior.tray', isVisible: ({ platform }) => platform === 'win32' },
      { value: 'minimize', labelKey: 'settings.windowBehavior.closeBehavior.minimize', isVisible: ({ platform }) => platform === 'linux' },
      { value: 'quit', labelKey: 'settings.windowBehavior.closeBehavior.quit' },
    ],
    isVisible: ({ platform, managedCloudInstance }) => (platform === 'linux' || platform === 'win32') && !managedCloudInstance,
  },
  swallowActivationClickLabel: {
    id: 'settings.windowBehavior.swallowActivationClickLabel',
    fallbackTargetId: 'settings-window-behavior',
    tab: 'general',
    targetId: 'settings-search-activation-click',
    titleKey: 'settings.windowBehavior.swallowActivationClickLabel',
    sectionKey: 'settings.sections.windowBehavior',
    descriptionKey: 'settings.windowBehavior.swallowActivationClickHint',
    isVisible: ({ platform, managedCloudInstance }) =>
      platform === 'darwin' || platform === 'win32' || (platform === 'linux' && !managedCloudInstance),
  },
});

export default {
  id: 'WindowBehaviorSection',
  order: 30,
  entries: Object.values(windowBehaviorSettings),
} satisfies SettingsSearchModule;
