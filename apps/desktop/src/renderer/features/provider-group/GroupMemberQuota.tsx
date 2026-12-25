import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { useDeviceProviderSubscriptionCard } from '@/components/settings/useProviderSubscriptionCard';
import { QuotaHoverCard } from '@/components/status/QuotaHoverCard';
import { providerUsageReaderSource } from '@/components/new-chat/useProviderWeeklyQuota';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import { useProviders } from '@/hooks/useProviders';
import { useDeviceLinkDeviceList, useDeviceLinkDeviceListRequestState } from '@/features/device-link/useDeviceLinkDeviceList';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { cn } from '@/lib/utils';
import { ProviderShareInsightsSection } from '@/features/provider-share/ProviderShareInsightsSection';
import { providersSettingsPath } from '@/features/provider-share/providerShareNavigation';
import { useProviderShareReceived } from '@/features/provider-share/providerShareStore';
import { providerShareIdOfAgentDeviceId } from '../../../shared/providerShare';

import { GroupMemberAccountList, useGroupMemberAccounts } from './GroupMemberAccounts';
import type { ProviderGroupMember } from '../../../shared/providerGroup';
import type { ProviderView } from '@cindy/model-providers';
import { isKimiCodingProviderView } from '../../../shared/kimiCodingUsage';
import { isOpenCodeGoProviderView } from '../../../shared/opencodeGoUsage';

export type GroupMemberQuotaTarget =
  | { kind: 'local'; providerId: string }
  | { kind: 'device'; deviceId: string; providerId: string }
  | { kind: 'share'; shareId: string | null };

const LOADING_GRACE_MS = 8_000;
const LOADING_REVEAL_MS = 200;
type QuotaRelayStatus = 'stopped' | 'connecting' | 'online';

interface GroupMemberQuotaProps {
  id: string;
  target: GroupMemberQuotaTarget;
  offline: boolean;
  inset?: string;
}

export function GroupMemberQuota(props: GroupMemberQuotaProps) {
  return props.target.kind === 'share'
    ? <GroupMemberShareQuota id={props.id} shareId={props.target.shareId} inset={props.inset ?? 'pl-11'} />
    : <GroupMemberDeviceQuota {...props} />;
}

function GroupMemberShareQuota({ id, shareId, inset }: { id: string; shareId: string | null; inset: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { received } = useProviderShareReceived();
  const share = shareId ? received.find((entry) => entry.shareId === shareId) : undefined;
  return (
    <div id={id} data-testid="provider-group-member-quota" className={inset}>
      {share ? (
        <ProviderShareInsightsSection
          share={share}
          variant="groupMember"
          onOpenUsage={() => navigate(providersSettingsPath({ shareId: share.shareId }))}
        />
      ) : (
        <p className="-mt-1 px-4 pb-3 text-12 leading-[1.5] text-[var(--text-tertiary)]">{t('providerShare.insights.denied')}</p>
      )}
    </div>
  );
}

function GroupMemberDeviceQuota({
  id,
  target,
  offline,
  inset = 'pl-11',
}: GroupMemberQuotaProps) {
  const { t } = useTranslation();
  const devices = useDeviceLinkDeviceList();
  const directoryRequest = useDeviceLinkDeviceListRequestState();
  const directoryRef = useRef(devices);
  const directoryStatusRef = useRef(directoryRequest.status);
  const targetDeviceId = target.kind === 'device' ? target.deviceId : null;
  const remoteTarget = target.kind === 'device';
  const owner = getDataOwnerGeneration();
  const confirmedDirectory = useRef<{ owner: typeof owner; deviceId: string } | null>(null);
  const confirmedControl = useRef<{ owner: typeof owner; deviceId: string } | null>(null);
  const previousGroupStatus = useRef({ owner, deviceId: targetDeviceId, offline });
  const offlineRecovery = useRef<{ owner: typeof owner; deviceId: string | null; directory: typeof devices } | null>(null);
  const groupWentOffline = previousGroupStatus.current.owner === owner &&
    previousGroupStatus.current.deviceId === targetDeviceId && !previousGroupStatus.current.offline && offline;
  const [relay, setRelay] = useState<{
    owner: typeof owner;
    status: QuotaRelayStatus;
    recovery: { directory: typeof devices } | null;
  } | null>(null);
  const relayRef = useRef<typeof relay>(null);
  useLayoutEffect(() => {
    directoryRef.current = devices;
    directoryStatusRef.current = directoryRequest.status;
    const current = relayRef.current;
    if (current?.owner === owner && current.status === 'online' && current.recovery &&
      devices !== current.recovery.directory && directoryRequest.status === 'ready') {
      relayRef.current = { ...current, recovery: null };
      setRelay(relayRef.current);
    }
  }, [devices, directoryRequest.status, owner, relay]);
  const [control, setControl] = useState<{ owner: typeof owner; disabledDeviceIds: string[] } | null>(null);
  const [presence, setPresence] = useState<{
    deviceId: string;
    directory: typeof devices;
    owner: typeof owner;
    online: boolean;
    remoteControlEnabled: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    if (groupWentOffline) {
      confirmedDirectory.current = null;
      setPresence(null);
      offlineRecovery.current = { owner, deviceId: targetDeviceId, directory: devices };
    } else if (!offline || offlineRecovery.current?.owner !== owner || offlineRecovery.current.deviceId !== targetDeviceId) {
      offlineRecovery.current = null;
    }
    previousGroupStatus.current = { owner, deviceId: targetDeviceId, offline };
  }, [owner, targetDeviceId, offline, groupWentOffline, devices]);
  useEffect(() => {
    const deviceLink = window.electronAPI?.deviceLink;
    if (!deviceLink) return;
    let disposed = false;
    let revision = 0;
    let controlRevision = 0;
    const applyControl = (disabledDeviceIds: string[]) => {
      if (!disposed && isDataOwnerGenerationCurrent(owner)) setControl({ owner, disabledDeviceIds });
    };
    const offControl = deviceLink.onControlTargetChanged?.(({ disabledControlDeviceIds }) => {
      controlRevision++;
      applyControl(disabledControlDeviceIds);
    });
    const apply = (status: QuotaRelayStatus) => {
      if (disposed || !isDataOwnerGenerationCurrent(owner)) return;
      const previous = relayRef.current?.owner === owner ? relayRef.current : null;
      const needsEvidence = previous ? previous.status !== 'online' : directoryStatusRef.current !== 'ready';
      const recovery = status === 'online' && needsEvidence
        ? { directory: directoryRef.current }
        : previous?.recovery ?? null;
      relayRef.current = { owner, status, recovery };
      setRelay(relayRef.current);
      if (status !== 'online') {
        confirmedDirectory.current = null;
        setPresence(null);
      }
    };
    const offStatus = deviceLink.onStatusChanged?.(({ status }) => {
      revision++;
      apply(status);
    });
    if (remoteTarget) {
      void deviceLink.getState?.().then(state => {
        if (revision === 0) apply(state.linkStatus);
        if (controlRevision === 0 && Array.isArray(state.disabledControlDeviceIds)) {
          applyControl(state.disabledControlDeviceIds);
        }
      }).catch(() => undefined);
    }
    return () => { disposed = true; offStatus?.(); offControl?.(); };
  }, [owner, remoteTarget]);
  useEffect(() => {
    setPresence(null);
    const deviceLink = window.electronAPI?.deviceLink;
    if (!deviceLink) return;
    const offPresence = targetDeviceId ? deviceLink.onPresenceChanged?.((snapshot) => {
      const currentRelay = relayRef.current;
      if (
        snapshot.deviceId !== targetDeviceId || !isDataOwnerGenerationCurrent(owner) ||
        (currentRelay && isDataOwnerGenerationCurrent(currentRelay.owner) && currentRelay.status !== 'online')
      ) return;
      if (!snapshot.online || !snapshot.remoteControlEnabled) confirmedDirectory.current = null;
      setPresence({
        deviceId: targetDeviceId, directory: devices, owner,
        online: snapshot.online, remoteControlEnabled: snapshot.remoteControlEnabled,
      });
    }) : undefined;
    return () => { offPresence?.(); };
  }, [targetDeviceId, devices, owner]);
  const currentPresence = !groupWentOffline && presence?.deviceId === targetDeviceId && presence.directory === devices &&
    isDataOwnerGenerationCurrent(presence.owner) ? presence : null;
  const device = target.kind === 'device' ? devices?.find((entry) => entry.deviceId === target.deviceId) : undefined;
  const relayStatus = relay && isDataOwnerGenerationCurrent(relay.owner) ? relay.status : null;
  const awaitingPeer = relay?.owner === owner && relay.recovery &&
    (devices === relay.recovery.directory || directoryRequest.status !== 'ready') && currentPresence?.online !== true;
  const recovery = groupWentOffline ? { directory: devices } : offline &&
    offlineRecovery.current?.owner === owner && offlineRecovery.current.deviceId === targetDeviceId
      ? offlineRecovery.current : null;
  const awaitingGroupPeer = recovery && (devices === recovery.directory || directoryRequest.status !== 'ready') &&
    currentPresence?.online !== true;
  const directoryConfirmed = !groupWentOffline && confirmedDirectory.current?.owner === owner &&
    confirmedDirectory.current.deviceId === targetDeviceId;
  useLayoutEffect(() => {
    if (relayStatus !== 'online' || !targetDeviceId || !device || !device.online || !device.remoteControlEnabled ||
      currentPresence?.online === false || currentPresence?.remoteControlEnabled === false) {
      confirmedDirectory.current = null;
    } else if (directoryRequest.status === 'ready' && !awaitingPeer && !awaitingGroupPeer) {
      confirmedDirectory.current = { owner, deviceId: targetDeviceId };
    }
    if (!awaitingGroupPeer) offlineRecovery.current = null;
  }, [owner, targetDeviceId, device, directoryRequest.status, relayStatus, awaitingPeer, awaitingGroupPeer,
    currentPresence?.online, currentPresence?.remoteControlEnabled]);
  useLayoutEffect(() => {
    if (!targetDeviceId || !device?.controlEnabled) confirmedControl.current = null;
    else if (directoryRequest.status === 'ready') confirmedControl.current = { owner, deviceId: targetDeviceId };
  }, [owner, targetDeviceId, device, directoryRequest.status]);
  const hasDirectoryControl = directoryRequest.status === 'ready' ||
    (confirmedControl.current?.owner === owner && confirmedControl.current.deviceId === targetDeviceId);
  const controlEnabled = targetDeviceId !== null && control?.owner === owner
    ? !control.disabledDeviceIds.includes(targetDeviceId)
    : hasDirectoryControl && device?.controlEnabled;
  const quotaOffline = remoteTarget
    ? (relayStatus !== null && relayStatus !== 'online') || !device || awaitingPeer || awaitingGroupPeer ||
      (offline && directoryRequest.status !== 'ready' && !directoryConfirmed && currentPresence?.online !== true) ||
      !(currentPresence?.online ?? device.online) ||
      !(currentPresence?.remoteControlEnabled ?? device.remoteControlEnabled) || !controlEnabled
    : target.kind === 'local' ? false : offline;
  const remoteDeviceId = target.kind === 'device' && relayStatus === 'online' && !quotaOffline ? target.deviceId : null;
  const { providers: localProviders } = useProviders();
  const deviceCatalog = useDeviceProviders(remoteDeviceId ?? undefined);
  const provider =
    quotaOffline
      ? undefined
      : target.kind === 'local'
        ? localProviders.find((entry) => entry.id === target.providerId)
        : target.kind === 'device' && remoteDeviceId
          ? deviceCatalog.providers.find((entry) => entry.id === target.providerId)
          : undefined;
  const retainedStructuredQuota = useRef<{ owner: typeof owner; deviceId: string; provider: ProviderView } | null>(null);
  const controlDenied = targetDeviceId !== null && (
    (control?.owner === owner ? control.disabledDeviceIds.includes(targetDeviceId)
      : directoryRequest.status === 'ready' && device?.controlEnabled === false) ||
    (currentPresence?.remoteControlEnabled ?? device?.remoteControlEnabled) === false ||
    (directoryRequest.status === 'ready' && devices !== null && !device)
  );
  const pausedStructuredQuota = target.kind === 'device' && !controlDenied && !provider &&
    (quotaOffline || deviceCatalog.loading || deviceCatalog.error) && retainedStructuredQuota.current?.owner === owner &&
    retainedStructuredQuota.current.deviceId === target.deviceId && retainedStructuredQuota.current.provider.id === target.providerId
      ? retainedStructuredQuota.current : null;
  useLayoutEffect(() => {
    if (target.kind === 'device' && provider && (isKimiCodingProviderView(provider) || isOpenCodeGoProviderView(provider)) &&
      provider.connected && !provider.removed && !provider.suspended) {
      retainedStructuredQuota.current = { owner, deviceId: target.deviceId, provider };
    } else if (!pausedStructuredQuota) retainedStructuredQuota.current = null;
  }, [owner, target, provider, pausedStructuredQuota]);
  const card = useDeviceProviderSubscriptionCard(
    provider ?? pausedStructuredQuota?.provider,
    pausedStructuredQuota?.deviceId ?? remoteDeviceId,
    { live: true, active: !quotaOffline && !!provider },
  );
  const { accounts, loading: accountsLoading } = useGroupMemberAccounts(
    target.kind === 'share' ? null : target.providerId,
    remoteDeviceId,
    !quotaOffline && !!provider && !provider.removed && provider.auth?.method === 'oauth' &&
      (!provider.access || provider.access.kind === 'subscription'),
  );
  const listedAccounts = accounts?.length ? accounts : null;
  const [waitedOut, setWaitedOut] = useState(false);
  const [loadingVisible, setLoadingVisible] = useState(false);
  const waitKey = target.kind === 'share' ? '' : `${remoteDeviceId ?? ''}\n${target.providerId}`;
  useEffect(() => {
    setWaitedOut(false);
    setLoadingVisible(false);
    const reveal = window.setTimeout(() => setLoadingVisible(true), LOADING_REVEAL_MS);
    const timer = window.setTimeout(() => setWaitedOut(true), LOADING_GRACE_MS);
    return () => {
      window.clearTimeout(reveal);
      window.clearTimeout(timer);
    };
  }, [waitKey]);
  const visibleCard = (accountsLoading && !waitedOut) || accounts?.length === 0 ? null : card;

  let note: string | null = null;
  if (quotaOffline) note = t('providerGroup.member.quota.offline');
  else if (accounts?.length === 0) note = t('providerGroup.member.quota.unavailable');
  else if (!visibleCard && !listedAccounts) {
    if (!accountsLoading && provider && !providerUsageReaderSource({ ...provider, suspended: false })) {
      note = t('providerGroup.member.quota.none');
    } else if (waitedOut || (target.kind === 'device' && deviceCatalog.error)) {
      note = t('providerGroup.member.quota.unavailable');
    } else if (loadingVisible) {
      note = t('providerGroup.member.quota.loading');
    }
  }

  return (
    <div id={id} data-testid="provider-group-member-quota" className={cn((listedAccounts || visibleCard || note) && '-mt-1', inset)}>
      {listedAccounts && target.kind !== 'share' ? (
        <GroupMemberAccountList accounts={listedAccounts} providerId={target.providerId} hideAccountNames={listedAccounts.length === 1} />
      ) : visibleCard ? (
        <QuotaHoverCard variant="embedded" hideIdentity account={visibleCard} />
      ) : note ? (
        <p className="px-4 pb-3 text-12 leading-[1.5] text-[var(--text-tertiary)]">{note}</p>
      ) : null}
    </div>
  );
}

export function groupMemberQuotaTarget(
  member: Pick<ProviderGroupMember, 'kind' | 'agentDeviceId' | 'providerId'>,
  ownerDeviceId: string | null,
  selfDeviceId: string | null,
): GroupMemberQuotaTarget {
  if (member.kind === 'share') return { kind: 'share', shareId: providerShareIdOfAgentDeviceId(member.agentDeviceId) };
  const deviceId = member.kind === 'local' ? ownerDeviceId : member.agentDeviceId;
  if (!deviceId || deviceId === selfDeviceId) return { kind: 'local', providerId: member.providerId };
  return { kind: 'device', deviceId, providerId: member.providerId };
}
