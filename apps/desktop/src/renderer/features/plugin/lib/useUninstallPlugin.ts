import { createElement } from 'react';
import { PluginQuickReview } from '../PluginQuickReview';
import { useTranslation } from 'react-i18next';
import { ghostInstallErrorKey } from '@/cindy-brain/installErrorKey';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import { ghostInstallApprovalToken, type ConfirmedGhostUninstall, type InstalledGhost } from '../../../../shared/ghost';
import { installedGhostPhysicalRelId, installedGhostStoragePart } from '../../../../shared/pluginIdentity';
import { pluginMarketErrorKey } from './pluginMarketErrorKey';

export function useUninstallPlugin() {
  const { confirm } = useConfirmDialog();
  const { t } = useTranslation();
  return async (ghost: InstalledGhost, name: string, marketId?: string, refreshMarket?: () => Promise<void>) => {
    const owner = getDataOwnerGeneration();
    const id = installedGhostStoragePart(ghost);
    const confirmed: ConfirmedGhostUninstall = {
      owner: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation },
      physicalId: installedGhostPhysicalRelId(ghost),
      approval: ghostInstallApprovalToken(ghost.approval),
      ...(ghost.approval.state === 'invalid' ? { fingerprint: ghost.approval.fingerprint } : {}),
      version: ghost.manifest.version,
    };
    let submitReview: (() => Promise<boolean>) | undefined;
    const ok = await confirm({
      title: t('settings.ghosts.uninstallConfirm.title', { name }),
      description: t('settings.ghosts.uninstallConfirm.description'),
      content: marketId ? createElement(PluginQuickReview, {
        pluginId: marketId, scene: 'uninstall',
        onPendingChange: submit => { submitReview = submit; },
      }) : undefined,
      confirmText: t('settings.ghosts.uninstall'),
      cancelText: t('settings.ghosts.uninstallConfirm.cancel'),
      confirmVariant: 'destructive',
    });
    if (!ok || !isDataOwnerGenerationCurrent(owner)) return;
    try {
      if (marketId) {
        if (submitReview) {
          const submitted = await submitReview();
          if (!isDataOwnerGenerationCurrent(owner)) return;
          if (!submitted) toast.warning(t('settings.ghosts.reviews.submitFailed'));
        }
        await window.electronAPI.pluginMarket.uninstall(marketId, confirmed);
        if (isDataOwnerGenerationCurrent(owner)) await refreshMarket?.();
      } else {
        await window.electronAPI.ghosts.uninstall(id, confirmed);
      }
      if (isDataOwnerGenerationCurrent(owner)) toast.success(t('settings.ghosts.toast.uninstalled', { name }));
    } catch (error) {
      if (isDataOwnerGenerationCurrent(owner)) {
        const code = extractIpcError(error)?.code;
        toast.error(t(marketId || code === 'PRECONDITION_FAILED' ? pluginMarketErrorKey(error) : ghostInstallErrorKey(code)));
      }
    }
  };
}
