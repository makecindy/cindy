import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { remoteControlSettings } from './RemoteControlSection.settings-search';
import { useUnattendedService } from './useUnattendedService';

export function UnattendedServiceSetting({ enabled, online }: { enabled: boolean; online: boolean }) {
  const { t } = useTranslation();
  const service = useUnattendedService();
  if (!service) return null;
  const { active, pending } = service;
  const setting = remoteControlSettings.unattended;
  const status = !enabled ? t('unattendedService.remoteOff') : online
    ? t('unattendedService.online') : t('unattendedService.offline');
  return (
    <section id={remoteControlSettings.unattended.targetId} className="mt-3 flex items-center justify-between gap-3">
      <div className="flex min-w-0 flex-col">
        <span className="text-12 text-[var(--text-primary)]">{t(setting.titleKey)}</span>
        <span className="text-11 text-[var(--text-tertiary)]">{active ? status : t(setting.descriptionKey)}</span>
      </div>
      <Button type="button" size="xs" variant="secondary" className="shrink-0" disabled={pending}
        data-setting-id={setting.id} onClick={service.ask}>
        {active ? t('unattendedService.disable') : t('unattendedService.setup')}
      </Button>
      {service.dialogs}
    </section>
  );
}
