import { defineSettings, type SettingsSearchModule } from './settingsSearchTypes';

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
  notificationsStrongReminderLabel: {
    id: 'settings.notifications.strongReminderLabel',
    fallbackTargetId: 'settings-notifications',
    tab: 'general',
    targetId: 'settings-search-settings-notifications-strongReminderLabel',
    titleKey: 'settings.notifications.strongReminderLabel',
    sectionKey: 'settings.sections.notifications',
    descriptionKey: 'settings.notifications.strongReminderHint',
  },
});

export default {
  id: 'NotificationSection',
  order: 30,
  entries: Object.values(notificationSettings),
} satisfies SettingsSearchModule;
