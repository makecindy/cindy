import { defineSettings, type SettingsSearchModule } from './settingsSearchTypes';

/** Search entries owned by WorktreeRecycleCard (storage governance + recycle queue). */
export const worktreeRecycleCardSettings = defineSettings({
  worktreeStorageTitle: {
    id: 'settings.worktreeStorage.title',
    fallbackTargetId: 'settings-panel-storage',
    tab: 'storage',
    targetId: 'settings-search-settings-worktreeStorage-title',
    titleKey: 'settings.worktreeStorage.title',
    sectionKey: 'settings.tabs.storage',
    keywordKeys: [
      'settings.worktreeStorage.description',
      'settings.worktreeStorage.overviewTitle',
    ],
  },
  worktreeStorageAutoClean: {
    id: 'settings.worktreeStorage.autoCleanTitle',
    fallbackTargetId: 'settings-search-settings-worktreeStorage-title',
    tab: 'storage',
    targetId: 'settings-search-settings-worktreeStorage-autoCleanTitle',
    titleKey: 'settings.worktreeStorage.autoCleanTitle',
    sectionKey: 'settings.tabs.storage',
    keywordKeys: [
      'settings.worktreeStorage.autoCleanDesc',
      'settings.worktreeStorage.idleDaysTitle',
      'settings.worktreeStorage.deleteBranchesTitle',
    ],
  },
  worktreeRecycleTitle: {
    id: 'settings.worktreeRecycle.title',
    fallbackTargetId: 'settings-panel-storage',
    tab: 'storage',
    targetId: 'settings-search-settings-worktreeRecycle-title',
    titleKey: 'settings.worktreeRecycle.title',
    sectionKey: 'settings.tabs.storage',
    keywordKeys: [
      'settings.worktreeRecycle.attentionTitle',
      'settings.worktreeRecycle.remote.title',
      'settings.worktreeRecycle.remote.description',
      'settings.worktreeRecycle.remote.confirmKeepTitle',
      'settings.worktreeRecycle.remote.confirmKeepDescription',
      'settings.worktreeRecycle.remote.sessionLabel',
    ],
  },
});

export default {
  id: 'WorktreeRecycleCard',
  order: 30,
  entries: Object.values(worktreeRecycleCardSettings),
} satisfies SettingsSearchModule;
