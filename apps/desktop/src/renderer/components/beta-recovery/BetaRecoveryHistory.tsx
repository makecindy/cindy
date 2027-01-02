import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import type { BetaRecoveryResult } from '../../../shared/betaRecovery';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { SettingsField } from '@/components/ui/settings-rows';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { useBetaRecoveryStatus } from './BetaRecovery';

export function BetaRecoveryStartup() {
  const status = useBetaRecoveryStatus();
  return status?.history?.prompt ? <BetaRecoveryHistory history={status.history} startup /> : null;
}

export function BetaRecoveryHistory({
  history,
  startup = false,
}: {
  history: NonNullable<BetaRecoveryResult['history']>;
  startup?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const [hidden, setHidden] = useState(false);
  const [pending, setPending] = useState<'export' | 'discard'>();
  const recovering = useRef(false);
  const owner = getDataOwnerGeneration();

  const dismiss = () => {
    setHidden(true);
    if (!isDataOwnerGenerationCurrent(owner)) return;
    void window.electronAPI.betaRecovery('dismiss').catch(() => {
      if (isDataOwnerGenerationCurrent(owner)) toast.error(t('settings.betaChannel.recovery.dismissFailed'));
    });
  };

  const recover = async () => {
    if (recovering.current || !isDataOwnerGenerationCurrent(owner)) return;
    recovering.current = true;
    setPending('export');
    try {
      const [{ report }, { startRecoveryTask }] = await Promise.all([
        window.electronAPI.betaRecovery('export'),
        import('./startRecoveryTask'),
      ]);
      if (!isDataOwnerGenerationCurrent(owner)) return;
      const id = report && await startRecoveryTask(t('settings.betaChannel.recovery.request', { path: report }));
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (id) void navigate(`/cc-agent/${id}`);
      else toast.error(t('settings.betaChannel.recovery.recoverFailed'));
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) toast.error(t('settings.betaChannel.recovery.recoverFailed'));
    } finally {
      if (startup) dismiss();
      recovering.current = false;
      setPending(undefined);
    }
  };

  const discard = async () => {
    const confirmed = await confirm({
      title: t('settings.betaChannel.recovery.discardTitle'),
      description: t('settings.betaChannel.recovery.discardDescription'),
      confirmText: t('settings.betaChannel.recovery.discardConfirm'),
      confirmVariant: 'destructive',
    });
    if (!confirmed || !isDataOwnerGenerationCurrent(owner)) return;
    setPending('discard');
    try {
      await window.electronAPI.betaRecovery('discard');
      setHidden(true);
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) toast.error(t('settings.betaChannel.recovery.discardFailed'));
    } finally {
      setPending(undefined);
    }
  };

  if (hidden) return null;
  const title = t('settings.betaChannel.recovery.history');
  const description = history.restoredAt === null
    ? t('settings.betaChannel.recovery.fresh')
    : t('settings.betaChannel.recovery.restored', {
        date: new Date(history.restoredAt).toLocaleString(i18n.language),
      });
  const explain = t('settings.betaChannel.recovery.explain');
  if (startup) {
    return (
      <ConfirmDialog
        open
        onOpenChange={(open) => {
          if (!open && !recovering.current) dismiss();
        }}
        title={title}
        description={description}
        content={
          <div className="space-y-2 text-13 text-[var(--confirm-desc)]">
            <p>{explain}</p>
            <p>{t('settings.betaChannel.recovery.later')}</p>
          </div>
        }
        describeContent
        loading={!!pending}
        cancelText={t('settings.betaChannel.restartLater')}
        confirmText={t('settings.betaChannel.recovery.recover')}
        onConfirm={() => void recover()}
      />
    );
  }
  return (
    <SettingsField title={title} hint={<>{description} {explain}</>}>
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          variant="secondary"
          tone="danger"
          compact
          size="sm"
          aria-haspopup="dialog"
          disabled={!!pending}
          loading={pending === 'discard'}
          onClick={() => void discard()}
        >
          {t('settings.betaChannel.recovery.discard')}
        </Button>
        <Button
          variant="secondary"
          compact
          size="sm"
          disabled={!!pending}
          loading={pending === 'export'}
          onClick={() => void recover()}
        >
          {t('settings.betaChannel.recovery.recover')}
        </Button>
      </div>
    </SettingsField>
  );
}
