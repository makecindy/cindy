import { defineSettings, type SettingsSearchModule } from './settingsSearchTypes';

export const mediaDownloadSourcesSettings = defineSettings({
  sources: {
    id: 'settings.mediaDownloadSources',
    tab: 'model-groups',
    targetId: 'settings-media-download-sources',
    fallbackTargetId: 'settings-panel-model-groups',
    titleKey: 'settings.mediaDownloadSources.title',
    descriptionKey: 'settings.mediaDownloadSources.description',
    sectionKey: 'settings.mediaDownloadSources.title',
    keywordKeys: ['settings.mediaDownloadSources.inputLabel'],
    aliases: ['media download', 'trusted domain', 'allowlist', '媒体下载', '图片下载', '视频下载', '允许下载', '白名单', '可信域名'],
  },
});

export default {
  id: 'MediaDownloadSourcesSection',
  order: 31,
  entries: Object.values(mediaDownloadSourcesSettings),
} satisfies SettingsSearchModule;
