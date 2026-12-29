import { defineSettings, type SettingsSearchModule } from './settingsSearchTypes';

export const sharedTasksSettings = defineSettings({
  sharedTasks: {
    id: 'sharedTasks',
    tab: 'shared-tasks',
    targetId: 'settings-panel-shared-tasks',
    titleKey: 'sharedTask.title',
    sectionKey: 'sharedTask.manageSharing',
    keywordKeys: ['sharedTask.join', 'sharedTask.invitation'],
  },
  guestDelegation: {
    id: 'sharedTasks.guestDelegation',
    tab: 'shared-tasks',
    targetId: 'settings-search-target-shared-task-guest-delegation',
    fallbackTargetId: 'settings-panel-shared-tasks',
    titleKey: 'sharedTask.guestDelegation',
    descriptionKey: 'sharedTask.guestDelegationHint',
    sectionKey: 'sharedTask.manageSharing',
    aliases: ['delegate', 'delegation', 'guest', '委派', '访客', '派活'],
  },
});

export default {
  id: 'shared-tasks',
  order: 3,
  entries: Object.values(sharedTasksSettings),
} satisfies SettingsSearchModule;
