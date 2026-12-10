import { useMemo, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';

import type { ProviderView } from '@cindy/model-providers';

import { Select } from '@/components/ui/select';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { subscribeDeviceProviders } from '@/hooks/useDeviceProviders';
import { useProviderBorrow, type BorrowedProviderCatalog } from '@/hooks/useProviderBorrow';
import { useRemoteControlAllowed } from '@/hooks/useRemoteControlAllowed';
import {
  RUN_LOCATION_LOCAL,
  type RunLocationCandidate,
} from '@/lib/providerRunLocation';
import { refreshRemoteCatalogSnapshot } from '@/lib/remoteCatalogSnapshot';

import { ReadOnlyProviderModelSection, readOnlyProviderModels } from './ReadOnlyProviderModels';
import { useProvidersPageApi } from './providersPageApi';

type LocatedProvider = ProviderView & { runLocation?: string };

function ProviderRunLocationPicker({
  provider,
  candidates,
  location,
  standalone,
}: {
  provider: LocatedProvider;
  candidates: readonly RunLocationCandidate[];
  location: string;
  standalone: boolean;
}) {
  const pageApi = useProvidersPageApi();
  const { t } = useTranslation();
  if (candidates.length === 0) return null;
  const localUsable = provider.connected && !provider.suspended;
  const remote = candidates.find((candidate) => candidate.deviceId === location);
  const hint = remote
    ? t('settings.providers.detail.runLocation.pinned', { device: remote.name })
    : t('settings.providers.detail.runLocation.local');
  const choose = (next: string) => {
    if (next === location) return;
    void pageApi.maker
      .setProviderRunLocation({ providerId: provider.id, location: next === RUN_LOCATION_LOCAL ? null : next })
      .catch(() => toast.error(t('settings.providers.detail.runLocation.writeFailed')));
  };
  return (
    <span data-testid="provider-run-location" className="flex shrink-0 items-center gap-1">
      {standalone ? null : <span aria-hidden="true">·</span>}
      <span>{t('settings.providers.detail.runLocation.inline')}</span>
      <Select
        data-settings-search-action="Choose which of your computers runs this provider"
        label={t('settings.providers.detail.runLocation.label')}
        value={location}
        truncateOptions
        size="inline"
        className="-my-1 max-w-[200px] text-13"
        contentClassName="w-72 max-w-[var(--radix-select-content-available-width)]"
        groups={[{
          label: hint,
          options: [
            {
              value: RUN_LOCATION_LOCAL,
              label: t('settings.providers.detail.runLocation.optionLocal'),
              endAdornment: localUsable ? undefined : (
                <span className="text-12 text-[var(--text-tertiary)]">
                  {t('settings.providers.detail.runLocation.notSignedIn')}
                </span>
              ),
            },
            ...candidates.map((candidate) => ({ value: candidate.deviceId, label: candidate.name, title: candidate.name })),
          ],
        }]}
        onValueChange={choose}
      />
    </span>
  );
}

export function borrowedProviderModelCount(catalog: BorrowedProviderCatalog): number {
  return readOnlyProviderModels(catalog.provider, catalog.modelVisibilityOverrides).length;
}

export function BorrowedProviderModels({ catalog, device }: {
  catalog: BorrowedProviderCatalog;
  device: RunLocationCandidate;
}) {
  const { t } = useTranslation();
  const models = useMemo(
    () => readOnlyProviderModels(catalog.provider, catalog.modelVisibilityOverrides),
    [catalog.provider, catalog.modelVisibilityOverrides],
  );
  const pending = useRef(false);
  const refresh = async () => {
    if (pending.current) return;
    pending.current = true;
    const owner = getDataOwnerGeneration();
    let failed = false;
    const unsubscribe = subscribeDeviceProviders(device.deviceId, (event) => {
      failed = event.status === 'error';
    });
    try {
      await refreshRemoteCatalogSnapshot(device.deviceId);
    } catch {
      failed = true;
    } finally {
      unsubscribe();
      pending.current = false;
    }
    if (failed && isDataOwnerGenerationCurrent(owner)) {
      toast.error(t('settings.providers.models.refreshFailed'), {
        action: {
          label: t('settings.providers.button.retry'),
          onClick: () => { if (isDataOwnerGenerationCurrent(owner)) void refresh(); },
        },
      });
    }
  };
  return (
    <>
      <div
        className="shrink-0 border-t px-5 py-3"
        style={{ borderColor: 'var(--settings-theme-card-border)' }}
      >
        <p className="text-13 leading-[1.5]" style={{ color: 'var(--settings-section-desc)' }}>
          {t('settings.providers.remote.detailNote', { device: device.name })}
        </p>
      </div>
      <ReadOnlyProviderModelSection
        title={t('settings.providers.remote.modelsTitle')}
        models={models}
        note={models.length === 0 ? t('settings.providers.remote.modelsEmpty') : null}
        onRefresh={() => void refresh()}
        refreshing={catalog.loading}
        testId="borrowed-provider-models"
      />
    </>
  );
}

export function ProviderRunLocationSubtitle({ provider, subtitle }: { provider: ProviderView; subtitle: ReactNode }) {
  const { candidates, location, borrowed } = useProviderBorrow(provider);
  return (
    <>
      {borrowed ? null : <span className="min-w-0 truncate">{subtitle}</span>}
      <ProviderRunLocationPicker
        key={provider.id}
        provider={provider as LocatedProvider}
        candidates={candidates}
        location={location}
        standalone={borrowed !== null}
      />
    </>
  );
}

export function ProviderOwnComputersStatus({ provider }: { provider: ProviderView }) {
  const { t } = useTranslation();
  const { borrowed } = useProviderBorrow(provider);
  const remoteControl = useRemoteControlAllowed();
  if (!remoteControl || provider.remoteInvocationEnabled !== true || borrowed || !provider.connected || provider.suspended || provider.agents.length === 0) return null;
  return (
    <span data-testid="provider-own-computers" className="min-w-0 truncate text-12 leading-tight">
      {t('settings.providers.detail.ownComputersCanUse')}
    </span>
  );
}
