import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { FolderClock, Laptop, LockKeyhole, SquareTerminal, type LucideIcon } from 'lucide-react';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { toast } from '@/lib/toast';

function Detail({ icon: Icon, text }: { icon: LucideIcon; text: string }) {
  return (
    <div className="flex items-start gap-3">
      <Icon aria-hidden size={16} className="mt-0.5 shrink-0 text-[var(--text-tertiary)]" />
      <p className="text-13 leading-[1.54] text-[var(--text-secondary)]">{text}</p>
    </div>
  );
}

export interface UnattendedServiceController {
  active: boolean;
  pending: boolean;
  ask(): void;
  dialogs: ReactNode;
}

export function useUnattendedService(): UnattendedServiceController | null {
  const { t } = useTranslation();
  const [dialog, setDialog] = useState<'confirm' | 'unavailable' | null>(null);
  const [pending, setPending] = useState(false);
  const service = window.electronAPI?.unattendedService;
  if (!service || window.electronAPI.hostSettings?.hostOwned) return null;
  const { active } = service;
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
  return {
    active,
    pending,
    ask: () => setDialog('confirm'),
    dialogs: (
      <>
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
      </>
    ),
  };
}
