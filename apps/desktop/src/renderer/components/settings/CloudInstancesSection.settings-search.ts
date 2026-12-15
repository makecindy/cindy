import type { SettingsSearchModule } from './settingsSearchTypes';

export default {
  id: 'cloud-instances',
  order: 3,
  entries: [
    {
      id: 'remoteControl.cloudInstances',
      tab: 'remote-control',
      targetId: 'settings-search-target-remote-devices',
      titleKey: 'cloudSettings.instance.title',
      sectionKey: 'settings.sections.remoteControl',
      keywordKeys: [
        'cloudSettings.onboarding.initialize',
        'cloudSettings.instance.autoUpdate',
        'cloudSettings.instance.schedule',
      ],
      isVisible: ({ mode, canAccessCloudInstances }) => mode === 'cloud' && canAccessCloudInstances === true,
    },
  ],
} satisfies SettingsSearchModule;
