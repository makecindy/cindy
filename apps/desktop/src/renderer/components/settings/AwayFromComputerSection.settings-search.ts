import { PRIVACY_SCREEN_WALLPAPERS } from '../../../shared/awayGuard';
import {
  defineSettings,
  type SettingsSearchEntry,
  type SettingsSearchModule,
} from './settingsSearchTypes';

/** One list feeds the picker and the search index, including every option label. */
export const privacyScreenImageOptions = [
  { value: 'default', labelKey: 'settings.windowBehavior.awayGuard.image.defaultOption' },
  ...PRIVACY_SCREEN_WALLPAPERS.map((id) => ({
    value: id,
    labelKey: `settings.appearance.wallpaper.options.${id}`,
  })),
  { value: 'custom', labelKey: 'settings.windowBehavior.awayGuard.image.customOption' },
] satisfies NonNullable<SettingsSearchEntry['options']>;

/** Search entries owned by AwayFromComputerSection (docs/product-rules/privacy-screen.md). */
export const awayFromComputerSettings = defineSettings({
  devicesKeepAwake: {
    id: 'settings.devices.keepAwake',
    fallbackTargetId: 'settings-away-from-computer',
    tab: 'general',
    targetId: 'settings-search-settings-devices-keepAwake',
    titleKey: 'settings.devices.keepAwake',
    sectionKey: 'settings.awayFromComputer.title',
    descriptionKey: 'settings.devices.keepAwakeHint',
    aliases: ['休眠', '睡眠', 'sleep'],
    isVisible: ({ managedCloudInstance }) => !managedCloudInstance,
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
    isVisible: ({ platform }) => ['darwin', 'linux'].includes(platform),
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
    isVisible: ({ platform }) => ['darwin', 'linux'].includes(platform),
  },
  awayGuardImage: {
    id: 'settings.windowBehavior.awayGuard.image.label',
    fallbackTargetId: 'settings-away-from-computer',
    tab: 'general',
    targetId: 'settings-search-away-guard-image',
    titleKey: 'settings.windowBehavior.awayGuard.image.label',
    sectionKey: 'settings.awayFromComputer.title',
    descriptionKey: 'settings.windowBehavior.awayGuard.image.hint',
    options: privacyScreenImageOptions,
    aliases: [
      '隐私屏图片',
      '隐私画面图片',
      '自定义图片',
      '壁纸',
      'privacy screen image',
      'cover image',
    ],
    isVisible: ({ platform }) => platform === 'darwin',
  },
});

export default {
  id: 'AwayFromComputerSection',
  order: 31,
  entries: Object.values(awayFromComputerSettings),
} satisfies SettingsSearchModule;
