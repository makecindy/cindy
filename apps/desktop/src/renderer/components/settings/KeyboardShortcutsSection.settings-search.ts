import { TAB_LABEL_KEY } from '@/lib/tabLabels';
import {
  APP_SHORTCUT_DEFINITIONS,
  isAppShortcutAvailableOnPlatform,
} from '../../../shared/appShortcuts';
import { defineSettings, type SettingsSearchContext, type SettingsSearchModule } from './settingsSearchTypes';

export const keyboardShortcutsSettings = defineSettings({
  shortcuts: {
    id: 'shortcuts',
    tab: 'shortcuts',
    targetId: 'settings-panel-shortcuts',
    titleKey: TAB_LABEL_KEY['shortcuts'],
    descriptionKey: 'settings.shortcuts.subtitle',
    sectionKey: 'settings.sections.shortcuts',
  },
  workLouderBotBinding: {
    id: 'settings.shortcuts.workLouderCodex.actions.openBot',
    tab: 'shortcuts',
    targetId: 'settings-search-work-louder-layout',
    fallbackTargetId: 'settings-search-settings-shortcuts-accessories-title',
    titleKey: 'settings.shortcuts.workLouderCodex.actions.openBot',
    descriptionKey: 'settings.shortcuts.workLouderCodex.actions.openBotDescription',
    sectionKey: 'settings.tabs.shortcuts',
    aliases: ['打开伙伴对话', 'open buddy chat'],
  },
  shortcutsAccessoriesTitle: {
    id: 'settings.shortcuts.accessories.title',
    fallbackTargetId: 'settings-panel-shortcuts',
    tab: 'shortcuts',
    targetId: 'settings-search-settings-shortcuts-accessories-title',
    titleKey: 'settings.shortcuts.accessories.title',
    sectionKey: 'settings.tabs.shortcuts',
    descriptionKey: 'settings.shortcuts.accessories.description',
  },
  quickSwitchRange: {
    id: 'settings.shortcuts.quickSwitchRange',
    fallbackTargetId: 'settings-panel-shortcuts',
    tab: 'shortcuts',
    targetId: 'settings-shortcut-quick-switch-range',
    titleKey: 'settings.shortcuts.quickSwitchRange.label',
    sectionKey: 'settings.tabs.shortcuts',
    descriptionKey: 'settings.shortcuts.quickSwitchRange.description',
  },
  terminalPreferCtrlShortcuts: {
    id: 'settings.shortcuts.compatibility.terminalPreferCtrl',
    fallbackTargetId: 'settings-panel-shortcuts',
    tab: 'shortcuts',
    targetId: 'settings-shortcut-terminal-prefer-ctrl',
    titleKey: 'settings.shortcuts.compatibility.terminalPreferCtrl.label',
    sectionKey: 'settings.shortcuts.compatibility.title',
    descriptionKey: 'settings.shortcuts.compatibility.terminalPreferCtrl.description',
  },
  vimMode: {
    id: 'settings.shortcuts.compatibility.vimMode',
    fallbackTargetId: 'settings-panel-shortcuts',
    tab: 'shortcuts',
    targetId: 'settings-shortcut-vim-mode',
    titleKey: 'settings.shortcuts.compatibility.vimMode.label',
    sectionKey: 'settings.shortcuts.compatibility.title',
    descriptionKey: 'settings.shortcuts.compatibility.vimMode.description',
    aliases: ['vim', 'vimium', 'normal mode', 'hint'],
  },
  relatedVoiceInputShortcut: {
    id: 'settings.shortcuts.compatibility.voiceInput',
    fallbackTargetId: 'settings-panel-shortcuts',
    tab: 'shortcuts',
    targetId: 'settings-shortcut-related-voice-input',
    titleKey: 'settings.shortcuts.compatibility.voiceInput.label',
    sectionKey: 'settings.shortcuts.compatibility.title',
    descriptionKey: 'settings.shortcuts.compatibility.voiceInput.description',
  },
  relatedMessageSendShortcut: {
    id: 'settings.shortcuts.compatibility.messageSend',
    fallbackTargetId: 'settings-panel-shortcuts',
    tab: 'shortcuts',
    targetId: 'settings-shortcut-related-message-send',
    titleKey: 'settings.shortcuts.compatibility.messageSend.label',
    sectionKey: 'settings.shortcuts.compatibility.title',
    descriptionKey: 'settings.shortcuts.compatibility.messageSend.description',
  },
});

export const appShortcutSettings = defineSettings(Object.fromEntries(
  APP_SHORTCUT_DEFINITIONS.filter((definition) => !definition.hiddenInSettings).map((definition) => [definition.id, {
    id: 'shortcuts.' + definition.id,
    tab: 'shortcuts' as const,
    targetId: 'settings-shortcut-' + definition.id,
    fallbackTargetId: 'settings-panel-shortcuts',
    titleKey: definition.labelKey,
    descriptionKey: definition.descriptionKey,
    descriptionKeyForContext: definition.id === 'region-screenshot'
      ? ({ platform, linuxX11, waylandGlobalShortcuts }: SettingsSearchContext) =>
          platform === 'linux' && !linuxX11 && waylandGlobalShortcuts?.isWayland
            ? 'settings.shortcuts.waylandScreenshotUnavailable'
            : undefined
      : undefined,
    aliases: definition.id === 'region-screenshot' ? ['screen capture'] : undefined,
    sectionKey: 'settings.tabs.shortcuts',
    isVisible: ({ platform, linuxX11, osRelease, waylandGlobalShortcuts }: SettingsSearchContext) =>
      isAppShortcutAvailableOnPlatform(definition.id, platform, linuxX11, osRelease)
      || (definition.id === 'region-screenshot' && platform === 'linux' && waylandGlobalShortcuts?.isWayland === true),
  }]),
));

export default {
  id: 'shortcuts',
  order: 7,
  entries: [
    ...Object.values(keyboardShortcutsSettings),
    ...Object.values(appShortcutSettings),
  ],
} satisfies SettingsSearchModule;
