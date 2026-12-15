import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { TriangleAlert, X } from 'lucide-react';
import { useNavigate } from 'react-router-dom';

import { useAuth } from '@/contexts/AuthContext';
import { Tip } from '@/components/ui/tooltip';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import {
  isPluginInstalledTabVisible,
  subscribePluginInstalledTab,
} from '@/features/plugin/lib/pluginInstalledTab';
import {
  pluginUpdateAttentionBatchKey,
  shouldShowPluginUpdateAttention,
  type PluginUpdateAttentionHold,
} from '../../../shared/pluginUpdateAttention';

export function PluginUpdateAttentionBanner() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { dataOwnerId, dataOwnerGeneration } = useAuth();
  const [holds, setHolds] = useState<readonly PluginUpdateAttentionHold[]>([]);
  const [dismissedBatchKey, setDismissedBatchKey] = useState<string | null>(null);
  const [owner, setOwner] = useState({ id: dataOwnerId, generation: dataOwnerGeneration });
  const installedTab = useSyncInstalledTab();
  const suppressedWindow = isSecondaryWindow() || isSidebarWindow();

  useEffect(() => {
    if (owner.id === dataOwnerId && owner.generation === dataOwnerGeneration) return;
    setOwner({ id: dataOwnerId, generation: dataOwnerGeneration });
    setDismissedBatchKey(null);
    setHolds([]);
  }, [dataOwnerId, dataOwnerGeneration, owner.generation, owner.id]);

  useEffect(() => {
    if (suppressedWindow) {
      setHolds([]);
      return;
    }
    let alive = true;
    let requestId = 0;
    const load = () => {
      const current = ++requestId;
      void window.electronAPI.pluginMarket.listUpdateAttention().then((next) => {
        if (alive && current === requestId) setHolds(next);
      }).catch(() => {
        if (alive && current === requestId) setHolds([]);
      });
    };
    load();
    const unsubscribe = window.electronAPI.pluginMarket.onUpdateConsentHoldsChanged(() => {
      if (alive) load();
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [dataOwnerId, dataOwnerGeneration, suppressedWindow]);

  const sameOwner = owner.id === dataOwnerId && owner.generation === dataOwnerGeneration;
  const batchKey = pluginUpdateAttentionBatchKey(holds);
  if (!shouldShowPluginUpdateAttention({
    holds,
    dismissedBatchKey,
    sameOwner,
    installedTab,
    secondaryOrSidebarWindow: suppressedWindow,
  })) return null;

  return (
    <div className="flex shrink-0 justify-center">
      <div
        role="status"
        className="flex max-w-full min-w-0 shrink-0 select-none items-center gap-2 border-b border-[var(--border-default)] bg-[var(--warning-bg-soft)] px-4 py-2"
      >
        <TriangleAlert className="h-4 w-4 shrink-0 text-[var(--warning-fg)]" strokeWidth={2} aria-hidden />
        <span className="min-w-0 truncate text-xs text-[var(--text-primary)]">
          {t('settings.ghosts.page.updateAttention')}
        </span>
        <button
          type="button"
          onClick={() => {
            navigate('/plugins', { state: { pluginCatalogTab: 'installed' } });
          }}
          className="shrink-0 text-xs underline underline-offset-2 text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
        >
          {t('settings.ghosts.page.updateAttentionView')}
        </button>
        <Tip text={t('settings.ghosts.page.updateAttentionDismiss')}>
          <button
            type="button"
            onClick={() => setDismissedBatchKey(batchKey)}
            aria-label={t('settings.ghosts.page.updateAttentionDismiss')}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" strokeWidth={2} />
          </button>
        </Tip>
      </div>
    </div>
  );
}

function useSyncInstalledTab(): boolean {
  return useSyncExternalStore(subscribePluginInstalledTab, isPluginInstalledTabVisible, () => false);
}
