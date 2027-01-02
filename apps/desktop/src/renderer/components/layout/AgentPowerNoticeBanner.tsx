import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BatteryLow, X } from 'lucide-react';

import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import type { AgentPowerNotice, AgentPowerNoticeReason } from '../../../shared/agentPowerNotice';

const MESSAGE_KEYS: Record<AgentPowerNoticeReason, string> = {
  'low-battery': 'settings.agentResource.powerNotice.lowBattery',
  'losing-charge': 'settings.agentResource.powerNotice.losingCharge',
  'low-power-mode': 'settings.agentResource.powerNotice.lowPowerMode',
};

export function AgentPowerNoticeBanner() {
  const { t } = useTranslation();
  const [notice, setNotice] = useState<AgentPowerNotice | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    const api = window.electronAPI.agentPowerNotice;
    if (!api) return;
    let live = true;
    let pushed = false;
    const apply = (next: AgentPowerNotice | null) => {
      if (!live) return;
      setNotice(next);
      if (!next) setDismissed(false);
    };
    const stop = api.onChanged((next) => {
      pushed = true;
      apply(next);
    });
    api.read().then((next) => { if (!pushed) apply(next); }, () => {});
    return () => {
      live = false;
      stop();
    };
  }, []);

  if (!notice || dismissed) return null;

  const resume = () => {
    window.electronAPI.agentPowerNotice!.resumeSpeed().then(setNotice, () => {
      toast.error(t('settings.agentResource.powerNotice.resumeFailed'));
    });
  };

  return (
    <div
      role="status"
      className="flex shrink-0 select-none items-center gap-2 border-b border-[var(--border-default)] bg-[var(--warning-bg-soft)] px-4 py-2"
    >
      <BatteryLow className="h-4 w-4 shrink-0 text-[var(--warning-fg)]" strokeWidth={2} aria-hidden />
      <span className="min-w-0 flex-1 truncate text-xs text-[var(--text-primary)]">
        {t(MESSAGE_KEYS[notice.reason])}
      </span>
      <button
        type="button"
        onClick={resume}
        className="shrink-0 rounded-full text-xs underline underline-offset-2 text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
      >
        {t('settings.agentResource.powerNotice.resume')}
      </button>
      <Tip text={t('settings.agentResource.powerNotice.dismiss')}>
        <button
          type="button"
          onClick={() => setDismissed(true)}
          aria-label={t('settings.agentResource.powerNotice.dismiss')}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
        >
          <X className="h-3.5 w-3.5" strokeWidth={2} />
        </button>
      </Tip>
    </div>
  );
}
