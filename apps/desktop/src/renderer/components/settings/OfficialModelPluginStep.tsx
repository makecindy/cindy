import * as Dialog from '@radix-ui/react-dialog';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { installReviewedMarketRelease } from '@/features/plugin/lib/installReviewedMarketRelease';
import { marketDetailAccessRejected } from '@/features/plugin/lib/marketDetailCache';
import { marketItemMatchesInstalledGhost } from '@/features/plugin/lib/pluginMarketPresentation';
import { pluginMarketErrorKey } from '@/features/plugin/lib/pluginMarketErrorKey';
import { requestPluginEnginesRefresh, usePluginEngines } from '@/hooks/usePluginEngines';
import { extractIpcError } from '@/utils/ipcError';
import { isPureHostRoutedHarnessDecl } from '@cindy/plugin-protocol';
import { ghostInstallApprovalToken } from '../../../shared/ghost';
import { installedGhostStoragePart, sameDeliveryNamespaceState } from '../../../shared/pluginIdentity';
import type { OfficialModelPlugin, PluginMarketDetail } from '../../../shared/pluginMarket';

import { invalidateOfficialModelPlugin } from './useOfficialModelPlugins';

const GhostSettingsWebview = lazy(async () => ({ default: (await import('@/cindy-brain/GhostSettingsWebview')).GhostSettingsWebview }));

export function OfficialModelPluginStep({ item, owner, onBack, onDone }: {
  item: OfficialModelPlugin;
  owner: DataOwnerGeneration;
  onBack: () => void;
  onDone: (providerId?: string) => void;
}) {
  const { t } = useTranslation();
  const ghosts = useInstalledGhosts();
  // Ignore unrelated plugin notifications so a settings webview keeps its form and login state.
  const local = ghosts.find(g => marketItemMatchesInstalledGhost(item, g));
  const identity = local ? JSON.stringify([installedGhostStoragePart(local), local.manifest.version,
    ghostInstallApprovalToken(local.approval), local.enabled, Boolean(local.retirement)]) : '';
  const [reload, setReload] = useState(0);
  const [result, setResult] = useState<{ detail?: PluginMarketDetail; error?: string; identity: string }>();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const pending = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const detail = await window.electronAPI.pluginMarket.detail(item.pluginId);
        if (!active || !isDataOwnerGenerationCurrent(owner)) return;
        if (detail.pluginId !== item.pluginId || detail.ghostId !== item.ghostId || !sameDeliveryNamespaceState(item, detail) ||
            detail.scope !== 'public' || detail.sourceType !== 'server' || detail.publisherKind !== 'official' ||
            !detail.manifest.harnesses?.some(engine => engine.protocol === 'acp' && !isPureHostRoutedHarnessDecl(engine))) {
          invalidateOfficialModelPlugin(owner, item.pluginId);
          setResult({ error: 'settings.ghosts.market.errors.stateChanged', identity });
          return;
        }
        if (detail.name !== item.name || detail.description !== item.description)
          invalidateOfficialModelPlugin(owner, item.pluginId, { ...item, name: detail.name, description: detail.description });
        setResult({ detail, identity });
      } catch (error) {
        if (active && isDataOwnerGenerationCurrent(owner)) {
          if (marketDetailAccessRejected(error)) invalidateOfficialModelPlugin(owner, item.pluginId);
          setResult({ error: pluginMarketErrorKey(error), identity });
        }
      }
    }
    void load();
    return () => { active = false; };
  }, [item, owner, identity, reload]);
  const detail = result?.identity === identity ? result.detail : undefined;
  const title = t('settings.ghosts.detail.settingsTitle', { name: detail?.name ?? item.name });
  const description = detail ? detail.description : item.description;
  const installed = detail?.installState === 'installed' || detail?.installState === 'update-available';
  const ghost = installed ? local : undefined;
  const approved = ghost?.approval.state === 'approved' && !ghost.retirement;
  const instance = ghost && installedGhostStoragePart(ghost);
  const needsEngineUpdate = detail?.installState === 'update-available' && approved &&
    !ghost.manifest.harnesses?.some(engine => engine.protocol === 'acp' && !isPureHostRoutedHarnessDecl(engine));
  const configured = approved && ghost.enabled && !needsEngineUpdate;
  const engines = usePluginEngines(Boolean(configured)).filter(engine => engine.ghostId === instance);
  const canInstall = detail?.installState === 'not-installed';
  const error = actionError || result?.error || (detail?.installState === 'conflict' ? 'settings.ghosts.market.errors.conflict' :
    installed && !approved ? 'settings.ghosts.market.errors.stateChanged' : '');
  async function act() {
    if (!detail || pending.current || !isDataOwnerGenerationCurrent(owner)) return;
    pending.current = true;
    setBusy(true);
    setActionError('');
    try {
      let targetInstance = instance;
      if (canInstall || needsEngineUpdate) {
        const approval = needsEngineUpdate ? ghostInstallApprovalToken(ghost.approval) : undefined;
        targetInstance = installedGhostStoragePart((await installReviewedMarketRelease(detail, 'official_model_setup', approval)).ghost);
      } else if (approved && instance) await window.electronAPI.ghosts.setEnabled(instance, true, ghostInstallApprovalToken(ghost.approval));
      if (mounted.current && isDataOwnerGenerationCurrent(owner)) {
        setReload(v => v + 1);
        if (targetInstance) requestPluginEnginesRefresh(targetInstance);
      }
    } catch (cause) {
      if (mounted.current && isDataOwnerGenerationCurrent(owner) && extractIpcError(cause)?.code !== 'MUTATION_CANCELLED')
        setActionError(pluginMarketErrorKey(cause));
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return <>
    <Dialog.Title className="px-4 py-3 text-16 font-medium">{title}</Dialog.Title>
    <div className="min-h-0 space-y-3 overflow-y-auto px-4 py-3">
      {description && <p className="text-13 text-[var(--text-secondary)]">{description}</p>}
      {error && <p role="alert">{t(error)}</p>}
      {!detail && !error && <p role="status">{t('settings.providers.wizard.pluginLoading')}</p>}
      {configured && ghost.manifest.settingsHtml &&
        <Suspense fallback={<p role="status">{t('settings.providers.wizard.pluginLoading')}</p>}><GhostSettingsWebview key={instance} ghost={ghost} title={title} appearance="plugin" /></Suspense>}
      {configured && <div role="status">
        {engines.length ? engines.map(engine => <p key={engine.key}>{engine.name} · {t('settings.providers.wizard.engineState.' + engine.availability.state)} {engine.availability.message}</p>) :
          t('settings.providers.wizard.engineState.unknown')}
      </div>}
    </div>
    <div className="flex items-center justify-between px-4 py-3">
      <Button data-settings-search-action="Return to the provider list" variant="secondary" onClick={onBack}>{t('settings.providers.wizard.back')}</Button>
      {configured ? <Button data-settings-search-action="Finish configuring the selected plugin" variant="cta" onClick={() => { requestPluginEnginesRefresh(instance); onDone(engines[0]?.providerId); }}>{t('settings.providers.wizard.finish')}</Button> :
        canInstall || approved ? <Button data-settings-search-action="Install, update or enable the selected plugin" variant="cta" loading={busy} disabled={busy} onClick={() => void act()}>
          {t(canInstall ? 'settings.providers.wizard.installAndConfigure' : needsEngineUpdate ? 'settings.ghosts.market.update' : 'settings.ghosts.detail.enable')}</Button> :
        error ? <Button data-settings-search-action="Retry loading the selected plugin" variant="secondary" onClick={() => { setActionError(''); setReload(v => v + 1); }}>{t('settings.providers.wizard.retryPlugin')}</Button> : null}
    </div>
  </>;
}
