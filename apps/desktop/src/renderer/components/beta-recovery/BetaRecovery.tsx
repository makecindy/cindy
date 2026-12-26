import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { BetaRecoveryResult } from '../../../shared/betaRecovery';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';

export function useBetaRecoveryStatus() {
  const [status, setStatus] = useState<BetaRecoveryResult>();
  useEffect(() => {
    if (!window.electronAPI?.betaRecovery) return;
    let active = true;
    void window.electronAPI.betaRecovery('status').then((result) => {
      if (active) setStatus(result);
    }).catch(() => {
      if (active) setStatus(undefined);
    });
    return () => { active = false; };
  }, []);
  return status;
}

export function useBetaRollback(disabled: boolean) {
  const { t, i18n } = useTranslation();
  const status = useBetaRecoveryStatus();
  const [plan, setPlan] = useState<BetaRecoveryResult['plan']>();
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const installStarted = useRef(false);

  const preview = useCallback(async () => {
    const owner = getDataOwnerGeneration();
    setChecking(true);
    try {
      const result = await window.electronAPI.betaRecovery('preview');
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (result.plan) setPlan(result.plan);
      else toast.error(t('settings.betaChannel.recovery.previewFailed'));
    } catch {
      toast.error(t('settings.betaChannel.recovery.previewFailed'));
    } finally {
      setChecking(false);
    }
  }, [t]);

  const install = async () => {
    if (!plan || installStarted.current) return;
    installStarted.current = true;
    setInstalling(true);
    try {
      await window.electronAPI.betaRecovery('install');
    } catch {
      toast.error(t('settings.betaChannel.recovery.installFailed'));
    } finally {
      installStarted.current = false;
      setInstalling(false);
      setPlan(undefined);
    }
  };

  const entry = status?.available && (
    checking ? (
      <span role="status" className="text-13 text-[var(--text-secondary)]">
        {t('settings.betaChannel.recovery.installing')}
      </span>
    ) : (
      <Button
        variant="secondary"
        size="sm"
        compact
        aria-haspopup="dialog"
        className="h-auto min-h-7 max-w-full whitespace-normal py-1"
        disabled={disabled || !!plan}
        onClick={() => void preview()}
      >
        {t('settings.betaChannel.recovery.preview')}
      </Button>
    )
  );
  const dialog = plan && (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open && !installStarted.current) setPlan(undefined);
      }}
      title={t('settings.betaChannel.recovery.title', { version: plan.version })}
      description={
        plan.mode === 'current'
          ? t('settings.betaChannel.recovery.current')
          : plan.mode === 'backup' && plan.restoredAt !== null
            ? t('settings.betaChannel.recovery.backup', {
                date: new Date(plan.restoredAt).toLocaleString(i18n.language),
              })
            : t('settings.betaChannel.recovery.empty')
      }
      content={
        <div className="space-y-2 text-13 text-[var(--confirm-desc)]">
          {plan.multiple && <p>{t('settings.betaChannel.recovery.multiple')}</p>}
          <p>{t('settings.betaChannel.recovery.restart')}</p>
          {installing && <p role="status">{t('settings.betaChannel.recovery.installing')}</p>}
        </div>
      }
      describeContent
      loading={installing}
      confirmText={t('settings.betaChannel.recovery.install')}
      onConfirm={() => void install()}
    />
  );
  return { status, preview, entry, dialog, busy: checking || !!plan };
}
