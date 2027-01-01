import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { ProviderKeySyncAction } from '../../../shared/providerKeySyncView';
import type { ProviderUseView, ProviderUseViewEntry } from '../../../shared/providerUseView';
import { Button } from '@/components/ui/button';
import { actOnProviderKeySync } from '@/hooks/useProviderUseView';
import { toast } from '@/lib/toast';

export function useProviderKeySyncAct() {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const act = (action: ProviderKeySyncAction) => {
    setBusy(true);
    void actOnProviderKeySync(action)
      .catch(() => toast.error(t('settings.providers.use.switch.writeFailed')))
      .finally(() => setBusy(false));
  };
  return { busy, act };
}

export function ProviderKeyEntryRow({ entry, view }: { entry: ProviderUseViewEntry; view: ProviderUseView }) {
  const { t } = useTranslation();
  const { busy, act } = useProviderKeySyncAct();
  const state = view.keys?.entries[entry.key];
  if (!view.keys?.enabled || !view.keys.approved || entry.kind !== 'api' || !state) return null;
  return (
    <div data-testid="provider-key-entry" data-state={state} className="flex min-h-10 flex-wrap items-center gap-2 py-1.5">
      <span className="min-w-0 flex-[1_1_200px] text-12 leading-[1.5] text-[var(--text-secondary)]">
        {t(`settings.providers.use.keys.entry.${state}`)}
      </span>
      {state === 'own' ? (
        <Button
          data-settings-search-action="Use the synced API key on this computer"
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={() => act({ type: 'use-synced', entryKey: entry.key })}
        >
          {t('settings.providers.use.keys.useSynced')}
        </Button>
      ) : null}
      <Button
        data-settings-search-action="Include or leave out this provider's API key when syncing"
        variant="secondary"
        size="sm"
        disabled={busy}
        onClick={() => act({ type: 'set-excluded', entryKey: entry.key, excluded: state !== 'excluded' })}
      >
        {t(state === 'excluded' ? 'settings.providers.use.keys.include' : 'settings.providers.use.keys.exclude')}
      </Button>
    </div>
  );
}
