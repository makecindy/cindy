import { useRef, useState } from 'react';
import { Cloud, CloudOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Switch } from '@/components/ui/switch';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { CompanionCloudFailureCode, CompanionLocalOnly } from '../../../shared/companionCloud';
import { companionCloudApi, refreshCompanionCloud } from './companionCloudStore';

const CLEAR_ID = 'clear-cloud';

const FAILURE_KEYS: Partial<Record<CompanionCloudFailureCode, string>> = {
  HOME_CONFLICT: 'bots.cloud.sync.notHere',
  OFFLINE: 'bots.cloud.sync.offline',
  BUSY: 'bots.cloud.sync.stillClearing',
  NOT_ENABLED: 'bots.cloud.notEnabled',
};

type Pending = 'off' | 'on' | 'clear' | null;

export function BotCloudSyncRow({ bot, localOnly }: { bot: { id: string; name: string }; localOnly: CompanionLocalOnly | undefined }) {
  const { t } = useTranslation();
  const [pending, setPending] = useState<Pending>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; whileClearing: boolean } | null>(null);
  const inFlight = useRef(false);
  const off = !!localOnly;
  const clearing = useRef(false);
  clearing.current = !!localOnly?.clearing;
  if (error?.whileClearing && !localOnly?.clearing) setError(null);

  const run = async (enabled: boolean, clearCloud: boolean) => {
    const api = companionCloudApi();
    if (!api || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const owner = getDataOwnerGeneration();
    try {
      const result = await api.setCompanionCloudSync(bot.id, enabled, clearCloud ? { clearCloud } : undefined);
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (!result.ok) {
        const code = result.code === 'BUSY' && !(enabled && clearing.current) ? 'FAILED' : result.code;
        setError({ text: t(FAILURE_KEYS[code] ?? 'bots.cloud.sync.failed', { name: bot.name }), whileClearing: code === 'BUSY' });
      }
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) setError({ text: t('bots.cloud.sync.failed', { name: bot.name }), whileClearing: false });
    } finally {
      inFlight.current = false;
      setBusy(false);
      setPending(null);
      refreshCompanionCloud();
    }
  };

  const hint = !off ? t('bots.cloud.sync.onHint')
    : localOnly.clearing ? t('bots.cloud.sync.clearing')
      : localOnly.cleared ? t('bots.cloud.sync.cleared')
        : t('bots.cloud.sync.offHint');
  const Icon = off ? CloudOff : Cloud;

  return (
    <div className="flex min-h-12 w-full items-start gap-3 px-4 py-3 text-left">
      <Icon size={18} className="mt-px shrink-0 text-[var(--text-secondary)]" aria-hidden />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="text-14 leading-[1.43] text-[var(--text-primary)]">{t('bots.cloud.sync.label')}</span>
        <span className="mt-0.5 text-12 leading-[1.5] text-[var(--text-secondary)] [overflow-wrap:anywhere]">{hint}</span>
        {off && !localOnly.clearing && !localOnly.cleared ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => { setError(null); setPending('clear'); }}
            className="mt-1 self-start rounded-sm text-12 font-medium leading-[1.5] text-[var(--settings-source-link)] underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-60"
          >
            {t('bots.cloud.sync.clearAction')}
          </button>
        ) : null}
        {error ? <p role="alert" className="mt-1 text-12 leading-[1.5] text-[var(--text-danger)]">{error.text}</p> : null}
      </div>
      <Switch
        aria-label={t('bots.cloud.sync.label')}
        data-testid="bot-cloud-sync-switch"
        className="mt-0.5"
        checked={!off}
        disabled={busy || (off && !!localOnly.clearing)}
        onCheckedChange={(checked) => { setError(null); setPending(checked ? 'on' : 'off'); }}
      />
      <ConfirmDialog
        open={pending === 'off'}
        onOpenChange={(open) => { if (!open && !inFlight.current) setPending(null); }}
        title={t('bots.cloud.sync.offTitle', { name: bot.name })}
        description={t('bots.cloud.sync.offDescription', { name: bot.name })}
        checkboxes={[{ id: CLEAR_ID, label: t('bots.cloud.sync.offClear') }]}
        resolveCheckedOverrides={(checked) => checked.has(CLEAR_ID) ? {
          description: t('bots.cloud.sync.offDescriptionClear', { name: bot.name }),
          confirmText: t('bots.cloud.sync.offConfirm'),
        } : undefined}
        content={<p className="text-base text-[var(--confirm-desc)]">{t('bots.cloud.sync.offLimits', { name: bot.name })}</p>}
        confirmText={t('bots.cloud.sync.offConfirm')}
        cancelText={t('bots.cancel')}
        loading={busy}
        onConfirm={(opts) => void run(false, !!opts?.checkedIds?.includes(CLEAR_ID))}
      />
      <ConfirmDialog
        open={pending === 'on'}
        onOpenChange={(open) => { if (!open && !inFlight.current) setPending(null); }}
        title={t('bots.cloud.sync.onTitle', { name: bot.name })}
        description={t('bots.cloud.sync.onDescription', { name: bot.name })}
        confirmText={t('bots.cloud.sync.onConfirm')}
        cancelText={t('bots.cancel')}
        loading={busy}
        onConfirm={() => void run(true, false)}
      />
      <ConfirmDialog
        open={pending === 'clear'}
        onOpenChange={(open) => { if (!open && !inFlight.current) setPending(null); }}
        title={t('bots.cloud.sync.clearTitle', { name: bot.name })}
        description={t('bots.cloud.sync.clearDescription', { name: bot.name })}
        confirmText={t('bots.cloud.sync.clearConfirm')}
        confirmVariant="destructive"
        cancelText={t('bots.cancel')}
        loading={busy}
        onConfirm={() => void run(false, true)}
      />
    </div>
  );
}
