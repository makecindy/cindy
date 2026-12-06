/**
 * 供应商组里一台电脑这个账号的剩余额度(docs/product-rules/provider-groups.md §10，2026-10-10 用户要求：
 * 组里展开看每台的用量)。与任务底部的用量条、供应商详情页底部的用量卡同一份数据：本机读本机账号，
 * 我的其他电脑经 device-link 查询那台的额度，OpenAI 优先原生查询。别人分享来的电脑只显示分享者开放的额度
 * (2026-11-19 用户裁决)，与分享详情同一读取与权限；开放了用量明细时给入口去分享详情。只在展开时挂载，收起的行不读任何电脑。
 */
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

/** 这台电脑的额度从哪读。 */
export type GroupMemberQuotaTarget =
  | { kind: 'local'; providerId: string }
  | { kind: 'device'; deviceId: string; providerId: string }
  | { kind: 'share'; shareId: string | null };

/** 读了这么久还没有额度就不再写「正在读取」：那台可能较旧或这个账号暂时没有额度数据。 */
const LOADING_GRACE_MS = 8_000;
/** 快速读取不闪过加载文字；慢读取仍及时反馈。 */
const LOADING_REVEAL_MS = 200;
type QuotaRelayStatus = 'stopped' | 'connecting' | 'online';

interface GroupMemberQuotaProps {
  id: string;
  target: GroupMemberQuotaTarget;
  /** 组里缓存的离线状态；远端须核验设备证据，本机直接使用当前本地账号。 */
  offline: boolean;
  /** 左侧缩进，让卡片内容与行里的电脑名对齐(卡片自带 16px 内边距)。 */
  inset?: string;
}

export function GroupMemberQuota(props: GroupMemberQuotaProps) {
  return props.target.kind === 'share'
    ? <GroupMemberShareQuota id={props.id} shareId={props.target.shareId} inset={props.inset ?? 'pl-11'} />
    : <GroupMemberDeviceQuota {...props} />;
}

/** 分享来的电脑：额度经该分享自己的授权读取，分享者没开放、离线或旧版本时说明原因。 */
function GroupMemberShareQuota({ id, shareId, inset }: { id: string; shareId: string | null; inset: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { received } = useProviderShareReceived();
  const share = shareId ? received.find((entry) => entry.shareId === shareId) : undefined;
  return (
    // 读到之前没有内容：负边距放在有内容的那一层，空的时候不把点击的格子拉矮。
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
  // Keep observing presence while offline, independently of quota/provider hooks.
  // The group's cached status can lag a reconnect; the shared device list lets
  // quota reads recover without waiting for that cache and the next group poll.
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
      // A successful new-generation directory remains valid through later
      // transient refresh failures, until the next relay interruption.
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
    // A newly offline group poll is newer than previously confirmed directory
    // or presence evidence. Initial cached offline state still permits recovery.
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
    // This local preference push is authoritative even if listDevices fails;
    // target presence cannot restore a permission revoked on this computer.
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
    // Subscribe before reading: a newer push must beat a delayed initial reply.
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
  // listDevices preserves its old array after a failed refresh. A target push
  // remains fresher until the directory changes; local control permission comes
  // from the local preference snapshot, falling back to directory data only when
  // that snapshot is unavailable and this mount has current directory evidence,
  // never from a remote online announcement.
  const currentPresence = !groupWentOffline && presence?.deviceId === targetDeviceId && presence.directory === devices &&
    isDataOwnerGenerationCurrent(presence.owner) ? presence : null;
  const device = target.kind === 'device' ? devices?.find((entry) => entry.deviceId === target.deviceId) : undefined;
  // A stopped relay clears the shared directory to null. Keep the stop signal
  // across that update instead of falling back to a stale online group row.
  const relayStatus = relay && isDataOwnerGenerationCurrent(relay.owner) ? relay.status : null;
  // A relay reconnect does not prove that its peers returned. Accept only a
  // target push or a ready directory published after this relay generation.
  const awaitingPeer = relay?.owner === owner && relay.recovery &&
    (devices === relay.recovery.directory || directoryRequest.status !== 'ready') && currentPresence?.online !== true;
  // A new offline group poll also invalidates an old ready/online directory.
  // Keep that snapshot fenced until a subsequent successful list or target push.
  const recovery = groupWentOffline ? { directory: devices } : offline &&
    offlineRecovery.current?.owner === owner && offlineRecovery.current.deviceId === targetDeviceId
      ? offlineRecovery.current : null;
  const awaitingGroupPeer = recovery && (devices === recovery.directory || directoryRequest.status !== 'ready') &&
    currentPresence?.online !== true;
  // Keep this target's successful directory evidence through unrelated refresh
  // loading/errors. It belongs to this owner/target/relay generation, and explicit
  // target offline/remote-control evidence invalidates it immediately.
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
  // A local grant confirmed while mounted survives unrelated list failures and
  // remote liveness changes. A new mount cannot inherit an unconfirmed old grant.
  const hasDirectoryControl = directoryRequest.status === 'ready' ||
    (confirmedControl.current?.owner === owner && confirmedControl.current.deviceId === targetDeviceId);
  const controlEnabled = targetDeviceId !== null && control?.owner === owner
    ? !control.disabledDeviceIds.includes(targetDeviceId)
    : hasDirectoryControl && device?.controlEnabled;
  // A group row or remote presence cannot supply a local control grant.
  // A matching directory row is still required for provider and quota reads.
  // During an unknown/failed directory refresh, an offline group row also wins
  // over unconfirmed retained online data until this target sends fresh evidence.
  const quotaOffline = remoteTarget
    ? (relayStatus !== null && relayStatus !== 'online') || !device || awaitingPeer || awaitingGroupPeer ||
      (offline && directoryRequest.status !== 'ready' && !directoryConfirmed && currentPresence?.online !== true) ||
      !(currentPresence?.online ?? device.online) ||
      !(currentPresence?.remoteControlEnabled ?? device.remoteControlEnabled) || !controlEnabled
    : target.kind === 'local' ? false : offline;
  // Unknown initial state cannot authorize a remote read from a cached group row.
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
  // A liveness gate pauses structured-quota observation without replacing an already
  // authorized query identity. Provider-list reads still stop while offline.
  // Retain through catalog recovery loading/errors, then use its fresh
  // identity (or removal). Explicit permission revocation cancels retention.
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
  // 每个账号使用自身额度；只有一个时省略重复的账号名。
  const { accounts, loading: accountsLoading } = useGroupMemberAccounts(
    target.kind === 'share' ? null : target.providerId,
    remoteDeviceId,
    // 枚举账号不要求已有登录有效，否则全部掉登录时连「需要登录」也看不到。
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
  // 先确定账号列表，避免先显示默认账号，随后整块换成多账号布局。沿用原来的等待上限，
  // 旧电脑不支持列表或长时间不回包时，仍可查看已有的默认账号额度。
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
    // 紧贴在电脑这一行下面：行本身已说明是哪台电脑，卡片不再出「Claude · 套餐」标题行。
    // 空内容不能带负边距，否则它会折叠到外层，把点击的格子先拉矮 4px。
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

/**
 * 组内一台电脑的额度从哪读。`ownerDeviceId` 是组所在电脑(null = 本机的组)，`selfDeviceId` 是本机：
 * 组里的「组所在电脑自己」读组所在电脑，组员就是本机时读本机账号。
 */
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
