import { TAB_LABEL_KEY } from '@/lib/tabLabels';
import { defineSettings, type SettingsSearchModule } from './settingsSearchTypes';

export const generalSettings = defineSettings({
  general: {
    id: 'general',
    tab: 'general',
    targetId: 'settings-panel-general',
    titleKey: TAB_LABEL_KEY['general'],
    sectionKey: 'settings.tabs.general',
  },
  user: {
    id: 'general.user',
    tab: 'general',
    targetId: 'settings-search-target-general-user',
    titleKey: 'settings.sections.user',
    sectionKey: 'settings.sections.user',
  },
  contactChange: {
    id: 'general.contactChange',
    tab: 'general',
    targetId: 'settings-search-target-general-contact-change',
    fallbackTargetId: 'settings-search-target-general-user',
    titleKey:
      import.meta.env.VITE_CINDY_AUTH_REGION === 'global'
        ? 'settings.contactChange.email.rowTitle'
        : 'settings.contactChange.phone.rowTitle',
    sectionKey: 'settings.sections.user',
    descriptionKey:
      import.meta.env.VITE_CINDY_AUTH_REGION === 'global'
        ? 'settings.contactChange.email.rowHint'
        : 'settings.contactChange.phone.rowHint',
    keywordKeys: ['settings.contactChange.codeLabel'],
  },
  myQrCode: {
    id: 'general.myQrCode',
    tab: 'general',
    targetId: 'settings-search-target-general-my-qr-code',
    fallbackTargetId: 'settings-search-target-general-user',
    titleKey: 'settings.userProfile.myQrCode',
    sectionKey: 'settings.sections.user',
    keywordKeys: ['sidebar.mobileDownload.scanToLogin', 'sidebar.mobileDownload.scanAnotherToLogin'],
    aliases: ['qr', 'qr code', 'scan to sign in', '二维码', '扫码', '扫码登录'],
  },
  firstRunGuide: {
    id: 'general.firstRunGuide',
    tab: 'general',
    targetId: 'settings-first-run-guide',
    titleKey: 'firstRunGuide.settings.title',
    sectionKey: 'firstRunGuide.settings.title',
    aliases: ['guide', 'onboarding', 'get started', 'welcome', '引导', '新手', '开始使用'],
  },
  setupMigration: {
    id: 'general.setupMigration',
    tab: 'general',
    targetId: 'settings-setup-migration',
    titleKey: 'setupMigration.settings.title',
    sectionKey: 'setupMigration.settings.title',
    aliases: ['migrate', 'migration assistant', 'new computer', '迁移', '迁移助理', '新电脑'],
  },
  language: {
    id: 'general.language',
    tab: 'general',
    targetId: 'settings-search-target-general-language',
    titleKey: 'settings.sections.language',
    sectionKey: 'settings.sections.language',
  },
  notifications: {
    id: 'general.notifications',
    tab: 'general',
    targetId: 'settings-notifications',
    titleKey: 'settings.sections.notifications',
    sectionKey: 'settings.sections.notifications',
  },
  bots: {
    id: 'general.bots',
    tab: 'general',
    targetId: 'settings-bots',
    titleKey: 'settings.sections.bots',
    sectionKey: 'settings.sections.bots',
  },
  windowBehavior: {
    id: 'general.windowBehavior',
    tab: 'general',
    targetId: 'settings-window-behavior',
    titleKey: 'settings.sections.windowBehavior',
    sectionKey: 'settings.sections.windowBehavior',
    isVisible: ({ managedCloudInstance }) => !managedCloudInstance,
  },
  awayFromComputer: {
    id: 'general.awayFromComputer',
    tab: 'general',
    targetId: 'settings-away-from-computer',
    titleKey: 'settings.sections.awayFromComputer',
    sectionKey: 'settings.sections.awayFromComputer',
    isVisible: ({ managedCloudInstance }) => !managedCloudInstance,
  },
  composer: {
    id: 'general.composer',
    tab: 'general',
    targetId: 'settings-composer',
    titleKey: 'settings.sections.composer',
    sectionKey: 'settings.sections.composer',
  },
  defaultNewTaskWorkingDir: {
    id: 'general.defaultNewTaskWorkingDir',
    tab: 'general',
    targetId: 'settings-default-new-task-working-dir',
    titleKey: 'settings.defaultNewTaskWorkingDir.title',
    sectionKey: 'settings.tabs.general',
    descriptionKey: 'settings.defaultNewTaskWorkingDir.hint',
    keywordKeys: ['settings.defaultNewTaskWorkingDir.label'],
  },
  collaboration: {
    id: 'general.collaboration',
    tab: 'general',
    targetId: 'settings-collaboration',
    titleKey: 'settings.sections.collaboration',
    sectionKey: 'settings.sections.collaboration',
    aliases: ['collaboration'],
  },
  newChatPermission: {
    id: 'general.newChatPermission',
    tab: 'general',
    targetId: 'settings-new-chat-default-permission',
    titleKey: 'settings.newChatDefaults.title',
    sectionKey: 'settings.newChatDefaults.title',
  },
  agentResource: {
    id: 'general.agentResource',
    tab: 'general',
    targetId: 'settings-agent-resource',
    titleKey: 'settings.sections.agentResource',
    sectionKey: 'settings.sections.agentResource',
  },
  gitSafety: {
    id: 'general.gitSafety',
    tab: 'general',
    targetId: 'settings-search-target-general-git-safety',
    titleKey: 'settings.sections.gitSafety',
    sectionKey: 'settings.sections.gitSafety',
  },
  outboundProxyBypass: {
    id: 'general.outboundProxyBypass',
    tab: 'general',
    targetId: 'settings-outbound-proxy-bypass',
    titleKey: 'settings.network.proxyBypass.title',
    sectionKey: 'settings.network.proxyBypass.section',
    descriptionKey: 'settings.network.proxyBypass.description',
    aliases: ['NO_PROXY', 'no_proxy', 'proxy', 'bypass', 'proxy bypass', 'tun', '代理', '代理旁路', '域名旁路', '绕过代理', '直连'],
    isVisible: ({ managedCloudInstance }) => !managedCloudInstance,
  },
  experimental: {
    id: 'general.experimental',
    tab: 'general',
    targetId: 'settings-search-target-general-experimental',
    titleKey: 'settings.sections.experimental',
    sectionKey: 'settings.sections.experimental',
  },
  piExtensions: {
    id: 'general.piExtensions',
    tab: 'general',
    targetId: 'settings-pi-extensions',
    titleKey: 'settings.piPackages.entryTitle',
    sectionKey: 'settings.piPackages.entryTitle',
  },
});

export default {
  id: 'general',
  order: 0,
  entries: Object.values(generalSettings),
} satisfies SettingsSearchModule;
