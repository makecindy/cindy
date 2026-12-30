import { notificationSettings } from './NotificationSection.settings-search';

import { useTranslation } from 'react-i18next';

import { Switch } from '@/components/ui/switch';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { useNotificationSettings } from '@/hooks/useNotificationSettings';
import { setStrongReminderEnabled, useStrongReminderEnabled } from '@/lib/strongReminder';

export function NotificationSection() {
  const { enabled, setEnabled } = useNotificationSettings();
  const strongReminderEnabled = useStrongReminderEnabled();
  const { t } = useTranslation();

  return (
    <SettingsSection title={t('settings.notifications.title')}>
      <SettingsCard>
        <SettingsRow
          title={
            <span id={notificationSettings.notificationsSessionDoneLabel.targetId}>
              {t(notificationSettings.notificationsSessionDoneLabel.titleKey)}
            </span>
          }
          hint={t(notificationSettings.notificationsSessionDoneLabel.descriptionKey)}
          trailing={
            <Switch data-setting-id={notificationSettings.notificationsSessionDoneLabel.id}
              checked={enabled}
              onCheckedChange={setEnabled}
              aria-label={t('settings.notifications.sessionDoneAria')}
            />
          }
        />
        <SettingsRow
          title={
            <span id={notificationSettings.notificationsStrongReminderLabel.targetId}>
              {t(notificationSettings.notificationsStrongReminderLabel.titleKey)}
            </span>
          }
          hint={t(notificationSettings.notificationsStrongReminderLabel.descriptionKey)}
          trailing={
            <Switch data-setting-id={notificationSettings.notificationsStrongReminderLabel.id}
              checked={strongReminderEnabled}
              onCheckedChange={setStrongReminderEnabled}
              aria-label={t('settings.notifications.strongReminderAria')}
            />
          }
        />
      </SettingsCard>
    </SettingsSection>
  );
}
