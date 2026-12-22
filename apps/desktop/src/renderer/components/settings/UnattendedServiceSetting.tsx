import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FolderClock, Laptop, LockKeyhole, SquareTerminal, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { toast } from '@/lib/toast';
import { remoteControlSettings } from './RemoteControlSection.settings-search';

function Detail({ icon: Icon, text }: { icon: LucideIcon; text: string }) {
  return (
    <div className="flex items-start gap-3">
      <Icon aria-hidden size={16} className="mt-0.5 shrink-0 text-[var(--text-tertiary)]" />
      <p className="text-13 leading-[1.54] text-[var(--text-secondary)]">{text}</p>
    </div>
  );
}

export function UnattendedServiceSetting({ enabled, online }: { enabled: boolean; online: boolean }) {
  const { t } = useTranslation();
  const [dialog, setDialog] = useState<'confirm' | 'unavailable' | null>(null);
  const [pending, setPending] = useState(false);
  const service = window.electronAPI?.unattendedService;
  if (!service || window.electronAPI.hostSettings?.hostOwned) return null;
  const { active } = service;
  const setting = remoteControlSettings.unattended;
  const status = !enabled ? t('unattendedService.remoteOff') : online
    ? t('unattendedService.online') : t('unattendedService.offline');
  const launch = async () => {
    if (pending) return;
    setPending(true);
    try {
      const outcome = await service.openAssistant();
      if (outcome === 'opened') toast.info(t('unattendedService.opened'));
      else setDialog('unavailable');
    } catch {
      setDialog('unavailable');
    } finally {
      setPending(false);
    }
  };
  return (
    <section id={remoteControlSettings.unattended.targetId} className="mt-3 flex items-center justify-between gap-3">
      <div className="flex min-w-0 flex-col">
        <span className="text-12 text-[var(--text-primary)]">{t(setting.titleKey)}</span>
        <span className="text-11 text-[var(--text-tertiary)]">{active ? status : t(setting.descriptionKey)}</span>
      </div>
      <Button type="button" size="xs" variant="secondary" className="shrink-0" disabled={pending}
        data-setting-id={setting.id} onClick={() => setDialog('confirm')}>
        {active ? t('unattendedService.disable') : t('unattendedService.setup')}
      </Button>
      <ConfirmDialog
        open={dialog === 'confirm'}
        onOpenChange={open => { if (!open) setDialog(null); }}
        maxWidth={448}
        title={active ? t('unattendedService.stopTitle') : t('unattendedService.startTitle')}
        content={
          <div className="flex flex-col gap-3.5">
            {active ? <Detail icon={FolderClock} text={t('unattendedService.stopInfo')} /> : (
              <>
                <Detail icon={Laptop} text={t('unattendedService.shared')} />
                <Detail icon={FolderClock} text={t('unattendedService.history')} />
                <Detail icon={LockKeyhole} text={t('unattendedService.disk')} />
              </>
            )}
            <div className="rounded-lg bg-[var(--settings-input-bg)] p-3">
              <Detail icon={SquareTerminal} text={active ? t('unattendedService.stopStep') : t('unattendedService.startStep')} />
            </div>
          </div>
        }
        describeContent
        confirmText={t('unattendedService.open')}
        autoFocusConfirm={false}
        onConfirm={() => void launch()}
      />
      <ConfirmDialog
        open={dialog === 'unavailable'}
        onOpenChange={open => { if (!open) setDialog(null); }}
        title={t('unattendedService.unavailable')}
        description={t('unattendedService.manual', { command: active ? './disable-unattended.command' : './enable-unattended.command' })}
        contentSelectable
        confirmText={t('common.dismiss')}
        showCancel={false}
        onConfirm={() => setDialog(null)}
      />
    </section>
  );
}
