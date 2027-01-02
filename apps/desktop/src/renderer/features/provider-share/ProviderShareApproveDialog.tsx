import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { useLocalProviderGroupsState } from '@/features/provider-group/useLocalProviderGroups';
import { providerManagementErrorKey, providerShareManagementCommand } from '@/features/provider-group/providerManagement';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import { usePluginEngines, useRemotePluginEngines } from '@/hooks/usePluginEngines';
import { useProviders } from '@/hooks/useProviders';
import { toast } from '@/lib/toast';
import { remoteProviderGroupOf } from '@/lib/remoteProviderGroups';
import { extractIpcError } from '@/utils/ipcError';
import { pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines';

import {
  ProviderShareDialog,
  ProviderShareDialogFooter,
  ProviderShareDialogTitle,
  ProviderSharePairingCode,
} from './ProviderShareDialog';
import { sharesClaudeLoginEmail, type ProviderSharePendingRequest } from './providerShareFormat';
import { removeProviderSharePendingRequest } from './providerShareStore';
import { ShareAvatar } from './ShareAvatar';
import { useShareTimeFormat } from './useShareTimeFormat';

export function ProviderShareApproveDialog({
  item,
  onClose,
  returnFocusTo,
}: {
  item: ProviderSharePendingRequest;
  onClose: () => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const { t } = useTranslation();
  const time = useShareTimeFormat();
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null);
  const { request, share, hostDeviceId } = item;
  const name = request.displayName;
  const isPluginEngine = pluginEngineKeyFromProviderId(share.providerId) !== null;
  const { providers } = useProviders();
  const remote = useDeviceProviders(isPluginEngine ? undefined : hostDeviceId);
  const localPluginEngines = usePluginEngines(isPluginEngine && !hostDeviceId);
  const remotePluginEngines = useRemotePluginEngines(isPluginEngine && hostDeviceId ? hostDeviceId : undefined, 'once');
  const pluginEngineForApproval = isPluginEngine
    ? (hostDeviceId ? remotePluginEngines.engines ?? [] : localPluginEngines).find((engine) => engine.providerId === share.providerId)
    : undefined;
  const provider = pluginEngineForApproval?.name || share.providerLabel;
  const providerForApproval = isPluginEngine
    ? undefined
    : (hostDeviceId ? remote.providers : providers).find((view) => view.id === share.providerId);
  const claudeEmail = !isPluginEngine && sharesClaudeLoginEmail(providerForApproval);
  const localGroups = useLocalProviderGroupsState();
  const grouped = isPluginEngine
    ? false
    : hostDeviceId
      ? providerForApproval !== undefined && remoteProviderGroupOf(providerForApproval) !== null
      : localGroups.groups[share.providerId] !== undefined;
  const calloutKey = grouped
    ? 'providerShare.approve.calloutGroup'
    : hostDeviceId ? 'providerShare.approve.calloutRemote' : 'providerShare.approve.callout';
  const providerClassificationReady = isPluginEngine
    ? (hostDeviceId ? remotePluginEngines.engines !== null : true)
      && pluginEngineForApproval?.remoteUse?.shareSupported === true
    : providerForApproval !== undefined
      && (hostDeviceId
        ? !remote.loading && remote.error === null
        : localGroups.ready && !localGroups.loading && !localGroups.failed);

  const decide = async (action: 'approve' | 'reject') => {
    if (busy) return;
    setBusy(action);
    try {
      await providerShareManagementCommand({ action, requestId: request.requestId }, hostDeviceId);
      removeProviderSharePendingRequest(request.requestId);
      toast.success(
        action === 'approve'
          ? t('providerShare.toast.approved', { name, provider })
          : t('providerShare.toast.rejected', { name }),
      );
      onClose();
    } catch (error) {
      toast.error(t(providerManagementErrorKey(error, Boolean(hostDeviceId))));
      if (extractIpcError(error)?.code === 'NOT_FOUND') {
        removeProviderSharePendingRequest(request.requestId);
        onClose();
        return;
      }
      setBusy(null);
    }
  };

  return (
    <ProviderShareDialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      closeLabel={t('providerShare.approve.later')}
      busy={busy !== null}
      returnFocusTo={returnFocusTo}
      testId="provider-share-approve-dialog"
    >
      <ProviderShareDialogTitle className="pr-9">
        {t('providerShare.approve.title', { name, provider })}
      </ProviderShareDialogTitle>
      <div className="mt-3.5 flex items-center gap-3 rounded-xl border border-[var(--border-default)] p-3">
        <ShareAvatar displayName={name} avatarUrl={request.avatarUrl} size="lg" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-14 font-medium text-[var(--text-primary)]">{name}</span>
          <span className="text-12 text-[var(--text-secondary)]">
            {t('providerShare.approve.requestedAt', { time: time.relative(Date.parse(request.createdAt)) })}
          </span>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-3.5">
        <ProviderSharePairingCode
          code={request.pairingCode}
          label={t('providerShare.pairing.label')}
          ariaLabel={t('providerShare.pairing.ariaLabel', { digits: request.pairingCode.split('').join(' ') })}
        />
        <p className="min-w-[180px] flex-1 text-12 leading-[1.5] text-[var(--text-secondary)]">
          {t('providerShare.approve.pairingHint')}
        </p>
      </div>
      <div className="mt-3.5 flex flex-col gap-1 rounded-lg bg-[var(--surface)] px-3 py-2.5 text-12 leading-[1.5] text-[var(--text-secondary)]">
        {!isPluginEngine && !hostDeviceId && localGroups.failed
          ? <p role="status">{t('providerGroup.section.loadFailed')}</p>
          : <p>{t(calloutKey, { name, provider })}</p>}
        {isPluginEngine ? <p>{t('providerShare.approve.calloutPluginEngine', { name })}</p> : null}
        {claudeEmail ? <p>{t('providerShare.approve.calloutClaudeEmail', { name })}</p> : null}
        <p>{t('providerShare.approve.calloutUnknown')}</p>
      </div>
      <ProviderShareDialogFooter>
        <Button
          variant="secondary"
          palette="confirmation"
          size="lg"
          loading={busy === 'reject'}
          disabled={busy !== null}
          onClick={() => void decide('reject')}
        >
          {t('providerShare.approve.reject')}
        </Button>
        <Button
          variant="cta"
          palette="confirmation"
          size="lg"
          loading={busy === 'approve'}
          disabled={busy !== null || !providerClassificationReady}
          onClick={() => void decide('approve')}
        >
          {t('providerShare.approve.approve')}
        </Button>
      </ProviderShareDialogFooter>
    </ProviderShareDialog>
  );
}
