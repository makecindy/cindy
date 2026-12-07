import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { SettingsBlock, SettingsCard, SettingsRow } from '@/components/ui/settings-rows';
import { refreshModelGroups } from '@/features/model-groups/modelGroupsClient';

type Listing = Awaited<ReturnType<Window['electronAPI']['modelGroups']['scanMagpie']>>;

export function MagpieRouteImport({ draftId, onDone }: { draftId: string; onDone(): void }) {
  const { t } = useTranslation();
  const [listing, setListing] = useState<Listing>();
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'failed' | 'busy'>();
  const running = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const run = async (apply: boolean) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(undefined);
    try {
      if (apply && listing) {
        const result = await window.electronAPI.modelGroups.importMagpie(listing.token, selected, draftId);
        if (result === 'busy') {
          setError('busy');
          return;
        }
        await refreshModelGroups();
        if (mounted.current) onDone();
      } else {
        setSelected([]);
        setListing(await window.electronAPI.modelGroups.scanMagpie(draftId));
      }
    } catch {
      setError('failed');
      setListing(undefined);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return <SettingsCard>
    <SettingsRow title={t('modelGroups.magpie.use')} onClick={busy ? undefined : () => void run(false)} chevron />
    {error && <SettingsBlock role="alert">{t(error === 'busy' ? 'modelGroups.magpie.busy' : 'modelGroups.magpie.failed')}</SettingsBlock>}
    {busy && <SettingsBlock role="status">{t('ccAgent.common.loading')}</SettingsBlock>}
    {listing?.groups.length === 0 && <SettingsBlock>{t('modelGroups.magpie.empty')}</SettingsBlock>}
    {listing?.groups.map(group => <SettingsRow key={group.id} title={group.name} hint={group.id}
      trailing={<Checkbox data-settings-search-action="Selects a discovered Magpie group for this import" aria-label={`${group.name} · ${group.id}`} disabled={busy} checked={selected.includes(group.id)}
        onChange={event => setSelected(event.target.checked ? [...selected, group.id] : selected.filter(id => id !== group.id))} />} />)}
    {!!listing?.groups.length && <SettingsBlock><Button data-settings-search-action="Imports the selected Magpie groups as smart routes" variant="secondary" size="md" disabled={busy || !selected.length}
      onClick={() => void run(true)}>{t('modelGroups.magpie.apply')}</Button></SettingsBlock>}
  </SettingsCard>;
}
