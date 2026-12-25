import { useMemo, useState } from 'react';
import { Check, CornerDownRight, Minus, Play } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { SettingsBlock, SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import {
  modelGroupExceptionText,
  modelGroupWhyText,
  useModelGroupCandidateNames,
} from '@/features/model-groups/modelGroupsClient';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';

import { modelGroupHarnessLabel } from '../../../shared/modelGroupRouteNoteText';
import { modelGroupCandidateKey, type ModelGroupResolveResult, type ModelGroupRoute } from '../../../shared/modelGroups';
import { pluginEngineHostProviderIdFromProviderId } from '../../../shared/pluginEngines';
import { useProvidersPageApi } from './providersPageApi';

const log = createLogger('ModelGroupRoutePreview');

export function ModelGroupRoutePreview({ routes, nameCandidates, resetKey }: {
  resetKey: string;
  routes: readonly ModelGroupRoute[];
  nameCandidates: Parameters<typeof useModelGroupCandidateNames>[0];
}) {
  const pageApi = useProvidersPageApi();
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const namesOf = useModelGroupCandidateNames(nameCandidates);
  const [chosen, setChosen] = useState<string | null>(null);
  const target = routes.find((route) => route.id === chosen) ?? routes[0];
  const [preview, setPreview] = useState<{ routeId: string; resetKey: string; result: ModelGroupResolveResult } | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const shown = target && preview?.routeId === target.id && preview.resetKey === resetKey ? preview.result : null;
  const modelOptions = useMemo(() => routes.map((route) => ({ value: route.id, label: route.name })), [routes]);
  const run = async () => {
    if (!target) return;
    setPreviewing(true);
    try {
      const result = await pageApi.modelGroups.resolve({ selection: { type: 'route', id: target.id }, dryRun: true });
      setPreview({ routeId: target.id, resetKey, result });
    } catch (error) {
      log.warn('preview failed', error);
      toast.error(t('modelGroups.settings.try.failed'));
    } finally {
      setPreviewing(false);
    }
  };
  const picked = shown?.trace.find((item) => item.state === 'picked');
  const orderedTrace = useMemo(() => {
    if (!shown) return [];
    if (target?.strategy !== 'expiring') return shown.trace;
    const rank = (entry: (typeof shown.trace)[number]) => {
      if (entry.state === 'picked') return 0;
      if (entry.state === 'standby') {
        if (entry.why === 'paygReserve' || entry.why === 'tierReserve') return 3;
        if (entry.why === 'secondaryReserve') return 2;
        return 1;
      }
      return 4;
    };
    return shown.trace
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => rank(a.entry) - rank(b.entry) || a.index - b.index)
      .map((item) => item.entry);
  }, [shown, target?.strategy]);
  return (
    <SettingsSection
      title={t('modelGroups.settings.try.title')}
      description={t('modelGroups.settings.try.hint')}
      action={
        <div className="flex min-w-0 items-center gap-2">
          {routes.length > 1 && (
            <Select data-settings-search-action="Chooses which model to preview; changes no setting" label={t('modelGroups.settings.try.model')} value={target?.id ?? ''} options={modelOptions}
              onValueChange={(value) => setChosen(value)} width="sm" className="shrink" />
          )}
          <Button variant="secondary" size="md" loading={previewing} disabled={!target || target.candidates.length === 0} onClick={() => void run()}
            data-settings-search-action="Previews which source a route would pick; changes no setting">
            <Play size={14} aria-hidden />
            {t('modelGroups.settings.try.run')}
          </Button>
        </div>
      }
    >
      {shown && (
        <SettingsCard data-testid="model-group-preview" className="animate-fade-in">
          {shown.outcome === 'routed' && shown.exceptions && shown.exceptions.length > 0 && (
            <SettingsBlock data-model-group-preview-exception className="text-13 leading-[1.5] text-[var(--text-secondary)]">
              {modelGroupExceptionText(shown.exceptions, t)}
            </SettingsBlock>
          )}
          {shown.outcome !== 'routed' && (
            <SettingsBlock className="text-13 leading-[1.5] text-[var(--text-secondary)]">{t('modelGroups.settings.try.unavailable')}</SettingsBlock>
          )}
          {orderedTrace.map((entry) => {
            const Icon = entry.state === 'picked' ? Check : entry.state === 'standby' ? CornerDownRight : Minus;
            const ownerOf = (item: Pick<typeof entry, 'providerId' | 'agentDeviceId'>) =>
              (!item.agentDeviceId ? pluginEngineHostProviderIdFromProviderId(item.providerId) : null) ?? item.providerId;
            const sameSource = !!picked
              && ownerOf(entry) === ownerOf(picked)
              && (entry.agentDeviceId ?? null) === (picked.agentDeviceId ?? null)
              && (entry.accountId ?? null) === (picked.accountId ?? null);
            const sameQuota = entry.state === 'standby' && sameSource && !!picked?.quota && !!entry.quota
              && picked.quota.resetAtMs === entry.quota.resetAtMs && picked.quota.usedPercent === entry.quota.usedPercent;
            const names = namesOf(entry, entry);
            return (
              <SettingsRow
                key={modelGroupCandidateKey(entry)}
                data-model-group-trace={entry.state}
                lead={<Icon size={15} aria-hidden className={entry.state === 'picked' ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]'} />}
                title={[names.modelName, names.sourceLabel, names.harnessName ?? modelGroupHarnessLabel(entry.agentKind)].filter(Boolean).join(' · ')}
                tag={t(`modelGroups.settings.try.${entry.state}`)}
                hint={modelGroupWhyText(sameQuota ? { ...entry, quota: null } : entry, t, locale, picked)}
              />
            );
          })}
        </SettingsCard>
      )}
    </SettingsSection>
  );
}
