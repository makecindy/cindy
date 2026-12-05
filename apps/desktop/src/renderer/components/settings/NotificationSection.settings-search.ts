import { defineSettings, type SettingsSearchModule } from './settingsSearchTypes';

/** Search entries owned by NotificationSection. */
export const notificationSettings = defineSettings({
  notificationsSessionDoneLabel: {
    id: 'settings.notifications.sessionDoneLabel',
    fallbackTargetId: 'settings-notifications',
    tab: 'general',
    targetId: 'settings-search-settings-notifications-sessionDoneLabel',
    titleKey: 'settings.notifications.sessionDoneLabel',
    sectionKey: 'settings.sections.notifications',
    descriptionKey: 'settings.notifications.sessionDoneHint',
  },
  notificationsAutomationCompletionLabel: {
    id: 'settings.notifications.automationCompletionLabel',
    fallbackTargetId: 'settings-notifications',
    tab: 'general',
    targetId: 'settings-search-settings-notifications-automationCompletionLabel',
    titleKey: 'settings.notifications.automationCompletionLabel',
    sectionKey: 'settings.sections.notifications',
    descriptionKey: 'settings.notifications.automationCompletionHint',
  },
});

export default {
  id: 'NotificationSection',
  order: 30,
  entries: Object.values(notificationSettings),
} satisfies SettingsSearchModule;
