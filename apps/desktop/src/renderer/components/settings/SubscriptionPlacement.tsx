import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowRightLeft, GitMerge } from 'lucide-react';
import type { ProviderView } from '@cindy/model-providers';
import type { SubscriptionProvider } from '../../../shared/subscriptionAccounts';
import type { OpenAiGroupAccount } from '../../../shared/openAiAccountGroup';
import { openAiGroupFailureKey } from './OpenAiAccountGroupSection';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import { useProvidersPageApi } from './providersPageApi';

export interface PlacementTarget {
  id: string;
  name: string;
  remoteEnabled?: boolean;
  shareSupported?: boolean;
}

const REMOTE_EXPOSURE_CONFIRMATION_REQUIRED = 'target_remote_access_confirmation_required';

export function isRemoteExposureRequiredError(error: unknown): boolean {
  const ipc = extractIpcError(error);
  return ipc?.code === 'PRECONDITION_FAILED' && ipc.message === REMOTE_EXPOSURE_CONFIRMATION_REQUIRED;
}

export async function confirmRemoteExposureAdd(
  confirm: ReturnType<typeof useConfirmDialog>['confirm'],
  t: ReturnType<typeof useTranslation>['t'],
  target: Pick<PlacementTarget, 'name' | 'shareSupported'>,
): Promise<boolean> {
  return confirm({
    title: t('subscriptionAccounts.placement.addTitle', { target: target.name }),
    description: t(
      target.shareSupported
        ? 'subscriptionAccounts.placement.addSharedDescription'
        : 'subscriptionAccounts.placement.addRemoteDescription',
      { target: target.name },
    ),
    confirmText: t('subscriptionAccounts.placement.signInContinue'),
  });
}

function placementDescription(
  t: ReturnType<typeof useTranslation>['t'],
  kind: 'move' | 'merge',
  target: PlacementTarget | null,
  remoteEnabled: boolean,
): string {
  if (!target || !remoteEnabled) {
    return t(kind === 'move' ? 'subscriptionAccounts.placement.moveDescription' : 'subscriptionAccounts.placement.mergeDescription');
  }
  const key = kind === 'move'
    ? (target.shareSupported ? 'subscriptionAccounts.placement.moveSharedDescription' : 'subscriptionAccounts.placement.moveRemoteDescription')
    : (target.shareSupported ? 'subscriptionAccounts.placement.mergeSharedDescription' : 'subscriptionAccounts.placement.mergeRemoteDescription');
  return t(key, { target: target.name });
}

export function placementErrorKey(error: unknown): string {
  if (isRemoteExposureRequiredError(error)) return 'subscriptionAccounts.placement.remoteExposureRequired';
  const code = extractIpcError(error)?.code;
  return code === 'UNSUPPORTED_CAPABILITY' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED'
    ? 'subscriptionAccounts.placement.needsUpdate'
    : 'subscriptionAccounts.placement.failed';
}

export function placementTargets(
  providers: readonly ProviderView[],
  kind: SubscriptionProvider,
  excludeId: string,
): PlacementTarget[] {
  return providers
    .filter((provider) => provider.id !== excludeId && provider.connected && !provider.removed
      && !provider.subscriptionPoolAlias
      && (provider.id === kind || provider.subscriptionAccountPool === kind || provider.subscriptionPool === kind
        || (kind === 'openai' && provider.source === 'user' && provider.auth.native === 'codex')))
    .map((provider) => ({ id: provider.id, name: provider.name }));
}

export function useSubscriptionPlacementTargets(kind: SubscriptionProvider | null, excludeId: string): PlacementTarget[] {
  return useLoadedSubscriptionPlacementTargets(kind, excludeId) ?? [];
}

export function useLoadedSubscriptionPlacementTargets(
  kind: SubscriptionProvider | null,
  excludeId: string,
): PlacementTarget[] | null {
  const pageApi = useProvidersPageApi();
  const [providers, setProviders] = useState<ProviderView[] | null>(null);
  useEffect(() => {
    if (!kind) return;
    let current = true;
    const load = () => {
      void pageApi.maker.listProviders()
        .then((scope) => { if (current) setProviders(scope.providers); })
        .catch(() => { if (current) setProviders((previous) => previous ?? []); });
    };
    load();
    const off = pageApi.subscriptionAccounts.onChanged((event) => { if (event.providerId === kind) load(); });
    return () => { current = false; off(); };
  }, [kind]);
  return kind && providers ? placementTargets(providers, kind, excludeId) : null;
}

export function MoveAccountMenu({
  targets,
  canTakeOut,
  disabled,
  onMove,
}: {
  targets: readonly PlacementTarget[];
  canTakeOut: boolean;
  disabled?: boolean;
  onMove: (target: PlacementTarget | null) => void;
}) {
  const { t } = useTranslation();
  if (!canTakeOut && targets.length === 0) return null;
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={disabled}>
        <ArrowRightLeft size={18} className="mr-2.5" />
        {t('subscriptionAccounts.placement.moveTo')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        {canTakeOut && (
          <DropdownMenuItem onSelect={() => onMove(null)}>
            {t('subscriptionAccounts.placement.separate')}
          </DropdownMenuItem>
        )}
        {canTakeOut && targets.length > 0 && <DropdownMenuSeparator />}
        {targets.map((target) => (
          <DropdownMenuItem key={target.id} onSelect={() => onMove(target)}>
            {target.name}
          </DropdownMenuItem>
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

export function useMoveSubscriptionAccount(providerId: string, onDone?: () => void) {
  const pageApi = useProvidersPageApi();
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  return async (account: { id: string; name: string }, target: PlacementTarget | null) => {
    const title = target
      ? t('subscriptionAccounts.placement.moveTitle', { name: account.name, target: target.name })
      : t('subscriptionAccounts.placement.takeOutTitle', { name: account.name });
    const confirmText = t('subscriptionAccounts.placement.moveConfirm');
    const warnRemote = target?.remoteEnabled === true;
    const ok = await confirm({
      title,
      description: placementDescription(t, 'move', target, warnRemote),
      confirmText,
    });
    if (!ok) return;
    const send = (allowRemoteExposure: boolean) => pageApi.subscriptionAccounts.command({
      action: 'place',
      providerId,
      accountId: account.id,
      target: target?.id ?? null,
      ...(allowRemoteExposure ? { allowRemoteExposure: true } : {}),
    });
    try {
      await send(warnRemote);
      onDone?.();
    } catch (error) {
      if (!warnRemote && target && isRemoteExposureRequiredError(error)) {
        const retryOk = await confirm({
          title,
          description: placementDescription(t, 'move', target, true),
          confirmText,
        });
        if (!retryOk) return;
        try {
          await send(true);
          onDone?.();
        } catch (retryError) {
          toast.error(t(placementErrorKey(retryError)));
        }
        return;
      }
      toast.error(t(placementErrorKey(error)));
    }
  };
}

export function MergeProviderButton({
  kind,
  targets: givenTargets,
  providerId,
  providerName,
  disabled,
  onDone,
  openAiAccounts,
}: {
  kind?: SubscriptionProvider | null;
  targets?: readonly PlacementTarget[];
  providerId: string;
  providerName: string;
  disabled?: boolean;
  onDone?: () => void;
  openAiAccounts?: readonly OpenAiGroupAccount[];
}) {
  const pageApi = useProvidersPageApi();
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const loadedTargets = useSubscriptionPlacementTargets(givenTargets ? null : kind ?? null, providerId);
  const source = openAiAccounts?.find(account => account.id === providerId);
  const mixedTargets = source?.connected ? openAiAccounts?.filter(account => account.mergeTarget) ?? [] : [];
  const mixedIds = new Set(mixedTargets.map(target => target.id));
  const targets = source?.kind === 'apiKey' ? []
    : (givenTargets ?? loadedTargets).filter(target => !mixedIds.has(target.id));
  const [merging, setMerging] = useState(false);
  if (targets.length === 0 && mixedTargets.length === 0) return null;
  const merge = async (target: PlacementTarget, apiKeyName?: string) => {
    const title = t('subscriptionAccounts.placement.mergeTitle', { name: providerName, target: target.name });
    const confirmText = t('subscriptionAccounts.placement.mergeConfirm');
    const warnRemote = apiKeyName === undefined && target.remoteEnabled === true;
    const ok = await confirm({
      title,
      description: apiKeyName === undefined ? placementDescription(t, 'merge', target, warnRemote)
        : t('openAiAccountGroup.mergeDescription', { apiKey: apiKeyName, target: target.name }),
      confirmText,
    });
    if (!ok) return;
    const sendMerge = (allowRemoteExposure: boolean) => pageApi.subscriptionAccounts.command({
      action: 'merge',
      providerId,
      target: target.id,
      ...(allowRemoteExposure ? { allowRemoteExposure: true } : {}),
    });
    setMerging(true);
    try {
      if (apiKeyName === undefined) {
        await sendMerge(warnRemote);
      } else {
        const result = await pageApi.providerGroup.command({
          action: 'account-merge', providerId, targetProviderId: target.id,
        });
        if (!result.ok) {
          toast.error(t(openAiGroupFailureKey(result.code)));
          return;
        }
      }
      onDone?.();
    } catch (error) {
      if (apiKeyName === undefined && !warnRemote && isRemoteExposureRequiredError(error)) {
        const retryOk = await confirm({
          title,
          description: placementDescription(t, 'merge', target, true),
          confirmText,
        });
        if (!retryOk) return;
        try {
          await sendMerge(true);
          onDone?.();
        } catch (retryError) {
          toast.error(t(placementErrorKey(retryError)));
        }
        return;
      }
      toast.error(t(placementErrorKey(error)));
    } finally {
      setMerging(false);
    }
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          data-settings-search-action="Merge this provider into another provider"
          variant="secondary"
          tone="quiet"
          size="sm"
          disabled={disabled || merging}
        >
          <GitMerge size={14} />
          {t('subscriptionAccounts.placement.mergeInto')}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {targets.map((target) => (
          <DropdownMenuItem key={target.id} onSelect={() => void merge(target)}>
            {target.name}
          </DropdownMenuItem>
        ))}
        {targets.length > 0 && mixedTargets.length > 0 && <DropdownMenuSeparator />}
        {mixedTargets.map(target => (
          <DropdownMenuItem key={target.id} onSelect={() => void merge(target, source?.kind === 'apiKey' ? source.name : target.name)}>
            {target.name}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
