import { deviceDisplayName } from '@/lib/deviceName';
import { ProviderShareCustodySection } from './ProviderShareCustodySection';
import { ProviderShareVisibilitySection } from './ProviderShareVisibilitySection';
import { SubscriptionFastSetting } from './SubscriptionFastSetting';
import { RemoteModelAccessSection, RemoteModelAccessDialog } from './RemoteModelAccessSection';
import { ShareAccountStrategySection } from './ShareAccountStrategySection';
import { RemoteAgentLimitsSection, type RemoteAgentLimitsDraftsState } from './RemoteAgentLimitsSection';
import { ProviderSharePaneHeader } from './ProviderSharePaneHeader';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ProviderView } from '@cindy/model-providers';

import { Button } from '@/components/ui/button';
import { SettingsCard, SettingsSection } from '@/components/ui/settings-rows';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import { usePluginEngines, useRemotePluginEngines } from '@/hooks/usePluginEngines';
import { useProviders } from '@/hooks/useProviders';
import { startUnlockedInterval } from '@/hooks/screenLock';
import { pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines';
import { isSubscriptionProvider } from '../../../shared/subscriptionAccounts';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { ProviderGroupSection } from '@/features/provider-group/ProviderGroupSection';
import {
  isProviderManagementOutdated,
  providerManagementErrorKey,
  providerShareManagementCommand,
} from '@/features/provider-group/providerManagement';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { ProviderGroupConfig } from '../../../shared/providerGroup';

import type {
  ProviderOwnUsageView,
  ProviderShareMemberView,
  ProviderShareOwnerState,
  ProviderShareReshareView,
  ProviderUsageHistoryView,
} from '../../../shared/providerShare';
import { ProviderShareLinkDialog } from './ProviderShareLinkDialog';
import { ProviderShareMemberNoteDialog } from './ProviderShareMemberNoteDialog';
import { ProviderShareMemberTokenLimitDialog } from './ProviderShareMemberTokenLimitDialog';
import { providerShareMemberName } from '../../../shared/providerShareMemberNote';
import {
  formatShareExpiry,
  pendingResharesFromOwned,
  shareLinkRemainingMs,
  sharesClaudeLoginEmail,
  unusedLinksFromOwned,
  type ProviderShareGate,
  type ProviderSharePendingRequest,
} from './providerShareFormat';
import { ProviderUsageSection, type ProviderUsageStatus } from './ProviderUsageSection';
import { presentProviderShareApproval, publishProviderShareOwnerState, removeProviderSharePendingRequest } from './providerShareStore';
import { ShareAvatar } from './ShareAvatar';
import type { ProviderShareMemberActions } from './ShareMemberControls';
import { useShareTimeFormat } from './useShareTimeFormat';

export type { ProviderShareGate };

export function ProviderShareManagePage({
  providerId,
  providerName,
  providerIcon,
  backLabel,
  gate,
  deviceId,
  deviceName,
  initialGroup,
  remoteProvider,
  limitsDrafts,
  onBack,
}: {
  providerId: string;
  providerName: string;
  providerIcon: ReactNode;
  backLabel?: string;
  gate: ProviderShareGate;
  deviceId?: string;
  deviceName?: string;
  initialGroup?: ProviderGroupConfig;
  remoteProvider?: ProviderView;
  limitsDrafts?: RemoteAgentLimitsDraftsState;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const time = useShareTimeFormat();
  const devices = useDeviceLinkDeviceList();
  const isPluginEngine = pluginEngineKeyFromProviderId(providerId) !== null;
  const { providers } = useProviders();
  const remoteCatalog = useDeviceProviders(isPluginEngine ? undefined : deviceId);
  const localPluginEngines = usePluginEngines(isPluginEngine && !deviceId);
  const remotePluginEngines = useRemotePluginEngines(isPluginEngine && deviceId ? deviceId : undefined, 'once');
  const selfDeviceName = deviceId ? deviceName ?? devices?.find((device) => device.deviceId === deviceId)?.name ?? null
    : devices?.find((device) => device.isSelf)?.name ?? null;
  const [remoteGroup, setRemoteGroup] = useState<ProviderGroupConfig | null>(initialGroup ?? null);
  const [rosterRead, setRosterRead] = useState<{
    state: ProviderShareOwnerState; owner: ReturnType<typeof getDataOwnerGeneration>; deviceId?: string;
  } | null>(null);
  const state = rosterRead?.state ?? null;
  const [noteMemberId, setNoteMemberId] = useState<string | null>(null);
  const [modelMemberId, setModelMemberId] = useState<string | null>(null);
  const [tokenLimitMemberId, setTokenLimitMemberId] = useState<string | null>(null);
  const [ownerLimitOpen, setOwnerLimitOpen] = useState(false);
  const modelTriggerRef = useRef<HTMLButtonElement | null>(null);
  const tokenLimitTriggerRef = useRef<HTMLButtonElement | null>(null);
  const ownerLimitTriggerRef = useRef<HTMLButtonElement | null>(null);
  const noteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadErrorKey, setLoadErrorKey] = useState<string | null>(null);
  const [history, setHistory] = useState<ProviderUsageHistoryView | null>(null);
  const [usageStatus, setUsageStatus] = useState<ProviderUsageStatus>('loading');
  const [legacyOwn, setLegacyOwn] = useState<ProviderOwnUsageView | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [approvalRequestId, setApprovalRequestId] = useState<string | null>(null);
  const approvalTriggerRef = useRef<HTMLElement | null>(null);
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [now, setNow] = useState(() => Date.now());
  const loadSeq = useRef(0);
  const remoteLoading = useRef(false);
  const historySeq = useRef(0);
  const historyLoading = useRef(false);
  const removeConfirmSeq = useRef(0);
  const removeConfirmAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    removeConfirmSeq.current += 1;
    return () => {
      removeConfirmSeq.current += 1;
      removeConfirmAbortRef.current?.abort();
      removeConfirmAbortRef.current = null;
    };
  }, [providerId, deviceId]);

  const load = useCallback(async () => {
    if (deviceId && remoteLoading.current) return;
    remoteLoading.current = true;
    const seq = ++loadSeq.current;
    const owner = getDataOwnerGeneration();
    const owned = await providerShareManagementCommand({ action: 'owned', range: 'all' }, deviceId)
      .then((value) => ({ ok: true as const, value }), (reason: unknown) => ({ ok: false as const, reason }));
    if (seq !== loadSeq.current) return;
    remoteLoading.current = false;
    if (!isDataOwnerGenerationCurrent(owner)) return;
    if (owned.ok) {
      setRosterRead({ state: owned.value, owner, deviceId });
      setLoadFailed(false);
      setLoadErrorKey(null);
      publishProviderShareOwnerState(owned.value, deviceId ? { hostDeviceId: deviceId } : undefined);
    } else {
      setLoadFailed(true);
      setLoadErrorKey(providerManagementErrorKey(owned.reason, Boolean(deviceId)));
    }
  }, [deviceId]);

  const loadHistory = useCallback(async () => {
    if (historyLoading.current) return;
    historyLoading.current = true;
    const seq = ++historySeq.current;
    const owner = getDataOwnerGeneration();
    const current = () => seq === historySeq.current && isDataOwnerGenerationCurrent(owner);
    try {
      const result = await providerShareManagementCommand({ action: 'usage-history', providerId }, deviceId);
      if (!current()) return;
      setHistory(result);
      setLegacyOwn(null);
      setUsageStatus('ready');
    } catch (error) {
      if (!current()) return;
      if (deviceId && isProviderManagementOutdated(error)) {
        const legacy = await providerShareManagementCommand({ action: 'own-usage', providerId, range: 'all' }, deviceId)
          .catch(() => null);
        if (!current()) return;
        if (legacy) {
          setHistory(null);
          setLegacyOwn(legacy);
          setUsageStatus('legacy');
          return;
        }
      }
      setUsageStatus('failed');
    } finally {
      if (seq === historySeq.current) historyLoading.current = false;
    }
  }, [providerId, deviceId]);

  useEffect(() => {
    void load();
    void loadHistory();
  }, [load, loadHistory]);

  useEffect(() => {
    const off = window.electronAPI.providerShare.onOwnedChanged(() => {
      void load();
      void loadHistory();
    });
    return () => {
      off();
      loadSeq.current += 1;
      historySeq.current += 1;
      remoteLoading.current = false;
      historyLoading.current = false;
    };
  }, [load, loadHistory]);

  useEffect(() => {
    if (!deviceId) return;
    return startUnlockedInterval(() => { if (document.visibilityState !== 'hidden') void load(); }, 5_000);
  }, [deviceId, load]);

  useEffect(() => {
    return startUnlockedInterval(() => { if (document.visibilityState !== 'hidden') void loadHistory(); }, 60_000);
  }, [loadHistory]);

  const { members, requests, reshares, unusedLinks, linksSupported } = useMemo(() => {
    const shares = state?.ready ? state.shares.filter((share) => share.providerId === providerId) : [];
    const pending: ProviderSharePendingRequest[] = [];
    for (const share of shares) {
      for (const request of share.requests) {
        pending.push({
          request,
          share: { shareId: share.shareId, providerId: share.providerId, providerLabel: share.providerLabel },
          hostDeviceId: deviceId,
        });
      }
    }
    pending.sort((a, b) => Date.parse(a.request.createdAt) - Date.parse(b.request.createdAt));
    const links = unusedLinksFromOwned(shares, now);
    return {
      members: shares.flatMap((share) => share.members),
      requests: pending,
      reshares: pendingResharesFromOwned(shares),
      unusedLinks: links.links,
      linksSupported: links.supported,
    };
  }, [deviceId, now, providerId, state]);

  useEffect(() => {
    if (unusedLinks.length === 0) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [unusedLinks.length]);

  const approvalItem = requests.find((item) => item.request.requestId === approvalRequestId);
  const closeApproval = useCallback(() => {
    setApprovalRequestId(null);
    void load();
  }, [load]);
  useEffect(() => {
    if (!approvalItem) {
      setApprovalRequestId(null);
      return;
    }
    return presentProviderShareApproval(approvalItem, closeApproval, approvalTriggerRef.current);
  }, [approvalItem, closeApproval]);

  const withBusy = useCallback(async (key: string, run: () => Promise<void>) => {
    setBusy((current) => new Set(current).add(key));
    try {
      await run();
    } finally {
      setBusy((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  }, []);

  const decide = useCallback(
    (item: ProviderSharePendingRequest, action: 'approve' | 'reject') =>
      withBusy(item.request.requestId, async () => {
        try {
          await providerShareManagementCommand({ action, requestId: item.request.requestId }, deviceId);
          removeProviderSharePendingRequest(item.request.requestId);
          toast.success(
            action === 'approve'
              ? t('providerShare.toast.approved', { name: item.request.displayName, provider: providerName })
              : t('providerShare.toast.rejected', { name: item.request.displayName }),
          );
        } catch (error) {
          toast.error(t(providerManagementErrorKey(error, Boolean(deviceId))));
        }
        void load();
      }),
    [load, providerName, deviceId, t, withBusy],
  );

  const setMember = useCallback(
    (member: ProviderShareMemberView, status: 'pause' | 'resume' | 'remove') =>
      withBusy(member.memberId, async () => {
        try {
          await providerShareManagementCommand({ action: 'set-member', memberId: member.memberId, status }, deviceId);
          toast.success(
            t(
              status === 'pause'
                ? 'providerShare.toast.paused'
                : status === 'resume'
                  ? 'providerShare.toast.resumed'
                  : 'providerShare.toast.removed',
              { name: providerShareMemberName(member) },
            ),
          );
        } catch (error) {
          toast.error(t(providerManagementErrorKey(error, Boolean(deviceId))));
        }
        void load();
      }),
    [load, deviceId, t, withBusy],
  );

  const revokeLink = useCallback(
    (linkId: string) =>
      withBusy(linkId, async () => {
        try {
          await providerShareManagementCommand({ action: 'revoke-link', linkId }, deviceId);
          toast.success(t('providerShare.toast.linkRevoked'));
        } catch (error) {
          toast.error(t(providerManagementErrorKey(error, Boolean(deviceId))));
        }
        void load();
      }),
    [deviceId, load, t, withBusy],
  );

  const decideReshare = useCallback(
    (reshare: ProviderShareReshareView, owner: string, decision: 'approve' | 'reject') =>
      withBusy(reshare.id, async () => {
        try {
          await providerShareManagementCommand({ action: 'reshare-decide', id: reshare.id, decision }, deviceId);
          toast.success(
            decision === 'approve'
              ? t('providerShare.manage.reshare.toastApproved', { name: reshare.name, owner, provider: providerName })
              : reshare.state === 'approved'
                ? t('providerShare.manage.reshare.toastRevoked', { name: reshare.name })
                : t('providerShare.manage.reshare.toastRejected', { name: reshare.name }),
          );
        } catch (error) {
          toast.error(t(providerManagementErrorKey(error, Boolean(deviceId))));
        }
        void load();
      }),
    [load, providerName, deviceId, t, withBusy],
  );

  const removeMember = useCallback(
    async (member: ProviderShareMemberView) => {
      const ownerAtStart = getDataOwnerGeneration();
      const seq = removeConfirmSeq.current;
      removeConfirmAbortRef.current?.abort();
      const controller = new AbortController();
      removeConfirmAbortRef.current = controller;
      let ok = false;
      try {
        ok = await confirm(
          {
            title: t('providerShare.manage.removeConfirm.title', { name: providerShareMemberName(member) }),
            description: t('providerShare.manage.removeConfirm.description', {
              name: providerShareMemberName(member),
              provider: providerName,
            }),
            confirmText: t('providerShare.manage.removeConfirm.confirm'),
            confirmVariant: 'destructive',
          },
          controller.signal,
        );
      } finally {
        if (removeConfirmAbortRef.current === controller) {
          removeConfirmAbortRef.current = null;
        }
      }
      if (
        !ok
        || controller.signal.aborted
        || seq !== removeConfirmSeq.current
        || !isDataOwnerGenerationCurrent(ownerAtStart)
      ) {
        return;
      }
      await setMember(member, 'remove');
    },
    [confirm, providerName, setMember, t],
  );

  const ready = state?.ready === true;
  const canCreateLink = gate === 'on' && ready && !loadFailed;
  const remoteInvocationEnabled = gate === 'on'
    || (gate !== 'remote-off' && (deviceId ? remoteCatalog.providers : providers).some((provider) => provider.remoteInvocationEnabled === true));
  const providerForApproval = isPluginEngine
    ? undefined
    : (deviceId ? remoteCatalog.providers : providers).find((provider) => provider.id === providerId);
  const sharesClaudeEmail = !isPluginEngine && sharesClaudeLoginEmail(providerForApproval);
  const accountPoolKind = isPluginEngine || providerForApproval?.subscriptionPoolAlias ? undefined
    : isSubscriptionProvider(providerId) ? providerId
      : providerForApproval?.subscriptionAccountPool ?? providerForApproval?.subscriptionPool;
  const providerClassificationReady = isPluginEngine
    ? (deviceId
        ? remotePluginEngines.engines !== null && remotePluginEngines.engines.some((engine) => engine.providerId === providerId)
        : localPluginEngines.some((engine) => engine.providerId === providerId))
    : providerForApproval !== undefined
      && (!deviceId || (!remoteCatalog.loading && remoteCatalog.error === null));
  const memberActions = useMemo<ProviderShareMemberActions>(() => ({
    busy: (id) => loadFailed || busy.has(id),
    canApproveReshare: providerClassificationReady,
    onTogglePause: (member) => {
      if (member.pendingAcceptance) {
        void setMember(member, member.ownerPaused ? 'resume' : 'pause');
        return;
      }
      void setMember(member, member.status === 'paused' ? 'resume' : 'pause');
    },
    onRemove: (member) => void removeMember(member),
    onEditNote: (member, trigger) => { noteTriggerRef.current = trigger; setNoteMemberId(member.memberId); },
    onModelAccess: (member, trigger) => { modelTriggerRef.current = trigger; setModelMemberId(member.memberId); },
    onTokenLimit: (member, trigger) => { tokenLimitTriggerRef.current = trigger; setTokenLimitMemberId(member.memberId); },
    onReshare: (member, reshare, decision) => void decideReshare(reshare, providerShareMemberName(member), decision),
  }), [busy, decideReshare, loadFailed, providerClassificationReady, removeMember, setMember]);
  const ownerActions = useMemo(() => ({
    disabled: loadFailed || busy.has('owner-token-limit'),
    onOpen: (trigger: HTMLButtonElement | null) => { ownerLimitTriggerRef.current = trigger; setOwnerLimitOpen(true); },
  }), [busy, loadFailed]);
  const noteMember = members.find((member) => member.memberId === noteMemberId);
  const modelMember = members.find((member) => member.memberId === modelMemberId);
  const tokenLimitMember = members.find((member) => member.memberId === tokenLimitMemberId);

  return (
    <section
      aria-label={t('providerGroup.page.title', { provider: providerName })}
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col"
      data-testid="provider-share-manage"
    >
      <ProviderSharePaneHeader
        icon={providerIcon}
        name={providerName}
        deviceName={deviceId ? deviceDisplayName(deviceId, selfDeviceName) : undefined}
        backLabel={backLabel}
        onBack={onBack}
        actions={<>
        {!deviceId && rosterRead && !rosterRead.deviceId && members.length > 0 && (
          <Button variant="secondary" size="md" disabled={!ready || loadFailed || busy.has('export-roster')}
            onClick={() => void withBusy('export-roster', async () => {
              const { owner } = rosterRead;
              if (!isDataOwnerGenerationCurrent(owner)) return;
              try {
                await window.electronAPI.providerShare.exportRoster(providerId, {
                  dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation,
                });
              } catch {
                if (isDataOwnerGenerationCurrent(owner)) toast.error(t('providerShare.manage.exportRosterFailed'));
              }
            })}>
            {t('providerShare.manage.exportRoster')}
          </Button>
        )}
        <Button variant="cta" size="md" disabled={!canCreateLink} onClick={() => setLinkOpen(true)}>
          {t('providerShare.manage.createLink')}
        </Button>
        </>}
      />

      <div
        data-testid="provider-share-scroll"
        className="scrollbar-hide flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden px-5 pb-8 [container-type:inline-size]"
      >
      {deviceId && (
        <p className="mt-4 shrink-0 text-12 leading-[1.5] text-[var(--settings-section-desc)]">
          {t('providerGroup.management.note', { device: deviceDisplayName(deviceId ?? '', selfDeviceName) })}
        </p>
      )}

      {(gate !== 'on' || (state && !ready) || loadFailed) && (
        <p
          role="status"
          className="mt-4 shrink-0 rounded-lg bg-[var(--surface-chip)] px-3 py-2.5 text-12 leading-[1.5] text-[var(--text-secondary)]"
        >
          {state?.unsupported
            ? t('hostClient.shareOut')
            : gate === 'remote-off'
              ? t('providerShare.manage.gateRemoteControl')
              : gate === 'invocation-off'
                ? t('providerShare.manage.gateInvocation')
                : loadFailed
                  ? t(deviceId && loadErrorKey ? loadErrorKey : 'providerShare.manage.loadFailed')
                  : t('providerShare.manage.notReady')}
        </p>
      )}

      {(requests.length > 0 || reshares.length > 0) && (
        <SettingsSection
          className="mt-6 shrink-0"
          aria-labelledby="provider-share-pending-title"
          headingLevel={3}
          titleId="provider-share-pending-title"
          title={t('providerShare.manage.pending.title')}
        >
          <SettingsCard>
            {requests.map((item, index) => (
              <div
                key={item.request.requestId}
                data-testid="provider-share-pending-row"
                className={cn(
                  'flex flex-wrap items-center gap-3 px-4 py-3',
                  index > 0 && 'border-t border-[var(--settings-theme-card-border)]',
                )}
              >
                <ShareAvatar displayName={item.request.displayName} avatarUrl={item.request.avatarUrl} />
                <div className="flex min-w-[min(100%,200px)] flex-1 flex-col gap-0.5">
                  <div className="flex flex-wrap items-baseline gap-2 text-13">
                    <span className="font-medium text-[var(--text-primary)]">{item.request.displayName}</span>
                    <span className="text-12 text-[var(--text-secondary)]">{t('providerShare.manage.pending.applying')}</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5 text-12 text-[var(--text-secondary)]">
                    <span>
                      {t('providerShare.pairing.label')}{' '}
                      <span className="select-text font-medium tracking-[0.06em] text-[var(--text-primary)] [font-variant-numeric:tabular-nums]">
                        {item.request.pairingCode}
                      </span>
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{t('providerShare.manage.pending.requestedAt', { time: time.relative(Date.parse(item.request.createdAt)) })}</span>
                    <span aria-hidden="true">·</span>
                    <span>{t('providerShare.manage.pending.expiresHint')}</span>
                  </div>
                  {sharesClaudeEmail && (
                    <p data-testid="provider-share-claude-email-callout" className="text-12 leading-[1.5] text-[var(--text-secondary)]">
                      {t('providerShare.approve.calloutClaudeEmail', { name: item.request.displayName })}
                    </p>
                  )}
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <Button
                    variant="secondary"
                    size="sm"
                    compact
                    disabled={loadFailed || busy.has(item.request.requestId)}
                    onClick={() => void decide(item, 'reject')}
                  >
                    {t('providerShare.approve.reject')}
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    compact
                    disabled={loadFailed || !providerClassificationReady || busy.has(item.request.requestId)}
                    onClick={(event) => {
                      approvalTriggerRef.current = event.currentTarget;
                      setApprovalRequestId(item.request.requestId);
                    }}
                  >
                    {t('providerShare.approve.approve')}
                  </Button>
                </div>
              </div>
            ))}
            {reshares.map((item, index) => (
              <div
                key={item.reshare.id}
                data-testid="provider-share-reshare-row"
                className={cn(
                  'flex flex-wrap items-center gap-3 px-4 py-3',
                  (requests.length > 0 || index > 0) && 'border-t border-[var(--settings-theme-card-border)]',
                )}
              >
                <ShareAvatar displayName={item.reshare.name} avatarUrl={item.reshare.avatarUrl} />
                <div className="flex min-w-[min(100%,200px)] flex-1 flex-col gap-0.5">
                  <div className="flex flex-wrap items-baseline gap-2 text-13">
                    <span className="font-medium text-[var(--text-primary)]">{item.reshare.name}</span>
                    <span className="text-12 text-[var(--text-secondary)]">
                      {t('providerShare.manage.reshare.applying', { owner: providerShareMemberName(item.owner) })}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5 text-12 text-[var(--text-secondary)]">
                    <span>{t('providerShare.manage.reshare.requestedAt', { time: time.relative(item.reshare.requestedAt) })}</span>
                    <span aria-hidden="true">·</span>
                    <span>{t('providerShare.manage.reshare.usageHint', { name: item.reshare.name, owner: providerShareMemberName(item.owner) })}</span>
                  </div>
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <Button
                    variant="secondary"
                    size="sm"
                    compact
                    disabled={loadFailed || busy.has(item.reshare.id)}
                    onClick={() => void decideReshare(item.reshare, providerShareMemberName(item.owner), 'reject')}
                  >
                    {t('providerShare.manage.reshare.reject')}
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    compact
                    disabled={loadFailed || !providerClassificationReady || busy.has(item.reshare.id)}
                    onClick={() => void decideReshare(item.reshare, providerShareMemberName(item.owner), 'approve')}
                  >
                    {t('providerShare.manage.reshare.approve')}
                  </Button>
                </div>
              </div>
            ))}
          </SettingsCard>
        </SettingsSection>
      )}

      {unusedLinks.length > 0 && (
        <SettingsSection
          className="mt-6 shrink-0"
          aria-labelledby="provider-share-unused-links-title"
          headingLevel={3}
          titleId="provider-share-unused-links-title"
          title={t('providerShare.manage.unusedLinks.title')}
        >
          <SettingsCard>
            {unusedLinks.map((item, index) => (
              <div
                key={item.linkId}
                data-testid="provider-share-unused-link-row"
                className={cn(
                  'flex flex-wrap items-center justify-between gap-3 px-4 py-3',
                  index > 0 && 'border-t border-[var(--settings-theme-card-border)]',
                )}
              >
                <div className="flex min-w-[min(100%,200px)] flex-1 flex-col gap-0.5">
                  <span className="text-13 font-medium text-[var(--text-primary)]">
                    {t('providerShare.manage.unusedLinks.createdAt', { time: time.relative(Date.parse(item.createdAt)) })}
                  </span>
                  <div className="flex flex-wrap gap-1.5 text-12 text-[var(--text-secondary)] [font-variant-numeric:tabular-nums]">
                    <span>{t('providerShare.link.oneTime')}</span>
                    <span aria-hidden="true">·</span>
                    <span>{formatShareExpiry(shareLinkRemainingMs(item.expiresAt, now), t)}</span>
                  </div>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  compact
                  disabled={loadFailed || busy.has(item.linkId)}
                  onClick={() => void revokeLink(item.linkId)}
                >
                  {t('providerShare.manage.unusedLinks.revoke')}
                </Button>
              </div>
            ))}
          </SettingsCard>
        </SettingsSection>
      )}

      <ProviderShareCustodySection
        key={`custody:${deviceId ?? 'local'}:${providerId}`}
        providerId={providerId}
        providerName={providerName}
        gate={gate}
        deviceId={deviceId}
        selfDeviceName={selfDeviceName}
        existingMembersCount={members.length}
        onCustodyChanged={() => {
          loadSeq.current += 1;
          remoteLoading.current = false;
          void load();
        }}
      />

      {!isPluginEngine && deviceId && providerForApproval?.subscriptionFastPolicy && (
        <div className="mt-6 shrink-0">
          <SubscriptionFastSetting provider={providerForApproval} deviceId={deviceId} />
        </div>
      )}
      <RemoteModelAccessSection key={`models:${deviceId ?? 'local'}:${providerId}`} providerId={providerId} deviceId={deviceId}
        {...(providerForApproval?.subscriptionPoolAlias ? { poolName: (deviceId ? remoteCatalog.providers : providers)
          .find(entry => entry.id === (providerForApproval.subscriptionPoolTarget ?? 'openai'))?.name ?? 'OpenAI' } : {})} />
      {(isPluginEngine || accountPoolKind) && (
        <ShareAccountStrategySection key={`accounts:${deviceId ?? 'local'}:${providerId}`}
          providerId={providerId} poolKind={accountPoolKind} deviceId={deviceId} />
      )}

      {!isPluginEngine && (
        <ProviderGroupSection
          providerId={providerId} providerName={providerName} deviceId={deviceId} deviceName={deviceName}
          fastPolicySupported={Boolean(providerForApproval?.subscriptionFastPolicy)}
          initialConfig={initialGroup} remoteProvider={remoteProvider} onConfigChange={setRemoteGroup}
        />
      )}

      <ProviderShareVisibilitySection key={`${deviceId ?? 'local'}:${providerId}`} providerId={providerId} deviceId={deviceId} />

      <RemoteAgentLimitsSection
        key={deviceId ?? 'local'}
        deviceId={deviceId}
        drafts={limitsDrafts}
        remoteInvocationEnabled={remoteInvocationEnabled}
      />

      <ProviderUsageSection
        providerId={providerId}
        history={history}
        status={usageStatus}
        legacyOwn={legacyOwn}
        members={members}
        memberActions={memberActions}
        ownerActions={ownerActions}
        selfDeviceName={selfDeviceName}
        ownerDeviceId={deviceId}
        groupConfig={deviceId ? remoteGroup : undefined}
        time={time}
      />
      </div>

      {linkOpen && (
        <ProviderShareLinkDialog
          deviceId={deviceId}
          providerId={providerId}
          providerLabel={providerName}
          unusedLinks={linksSupported ? unusedLinks : undefined}
          onLinksChanged={() => {
            loadSeq.current += 1;
            remoteLoading.current = false;
            void load();
          }}
          onClose={() => setLinkOpen(false)}
        />
      )}
      {noteMember && (
        <ProviderShareMemberNoteDialog
          key={`${deviceId ?? 'local'}:${noteMember.memberId}`}
          member={noteMember}
          returnFocusTo={noteTriggerRef.current}
          deviceId={deviceId}
          onClose={() => setNoteMemberId(null)}
          onSaved={() => {
            setNoteMemberId(null);
            loadSeq.current += 1;
            remoteLoading.current = false;
            void load();
          }}
        />
      )}
      {modelMember && <RemoteModelAccessDialog key={`${deviceId ?? 'local'}:${modelMember.memberId}`}
        providerId={providerId} deviceId={deviceId} memberId={modelMember.memberId}
        memberName={providerShareMemberName(modelMember)} returnFocusTo={modelTriggerRef.current}
        onClose={() => setModelMemberId(null)} />}
      {ownerLimitOpen && <ProviderShareMemberTokenLimitDialog
        key={`${deviceId ?? 'local'}:${providerId}:owner-limit`}
        providerId={providerId} deviceId={deviceId} owner memberName={t('providerShare.insights.you')}
        returnFocusTo={ownerLimitTriggerRef.current}
        onClose={() => setOwnerLimitOpen(false)}
        onSaved={() => {
          setOwnerLimitOpen(false);
          loadSeq.current += 1;
          remoteLoading.current = false;
          void load();
        }} />}
      {tokenLimitMember && <ProviderShareMemberTokenLimitDialog key={`${deviceId ?? 'local'}:${tokenLimitMember.memberId}`}
        providerId={providerId} deviceId={deviceId} memberId={tokenLimitMember.memberId}
        memberName={providerShareMemberName(tokenLimitMember)} returnFocusTo={tokenLimitTriggerRef.current}
        onClose={() => setTokenLimitMemberId(null)}
        onSaved={() => {
          setTokenLimitMemberId(null);
          loadSeq.current += 1;
          remoteLoading.current = false;
          void load();
        }} />}
    </section>
  );
}
