/**
 * DeviceStatusModal —— 主界面「状态与设备管理」居中弹窗（runcindy.com 风格，双壳复用）。
 * ---------------------------------------------------------------------------
 * 复用同一套 DeviceManagementCards、RemoteConnectionV2Section、useRecentPresence 与
 * MobileDownloadDialog，不离开当前对话即可管理所有同账号设备、查看连接拓扑与活动。
 * 弹窗关闭时所有拉取与轮询均传 active=false，后台零额外开销。
 */

import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useLocation } from 'react-router-dom';
import {
  Activity,
  ArrowUpRight,
  ChevronRight,
  History,
  Laptop,
  LayoutGrid,
  Link2,
  Monitor,
  Plus,
  ShieldCheck,
  Waypoints,
  X,
} from 'lucide-react';

import { CindyMark } from '@/components/icons/CindyMark';
import { Button } from '@/components/ui/button';
import {
  SETTINGS_SECTION_TITLE_CLASS,
  SettingsCard,
  SettingsSection,
} from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { useAuth } from '@/contexts/AuthContext';
import { useDeviceLinkSettings } from '@/hooks/useDeviceLinkSettings';
import { AutoUpdateToggleRow } from '@/components/settings/AboutSection';
import { MyDevicesPanel } from '@/components/settings/MyDevicesPanel';
import { RelayServicePanel, useSelfHostedRelayState } from '@/components/settings/RelayServicePanel';
import { RemoteDesktopSetting } from '@/components/settings/RemoteDesktopSetting';
import { SshAccessSetting } from '@/components/settings/SshAccessSetting';
import { remoteControlSettings } from '@/components/settings/RemoteControlSection.settings-search';
import { canBeControlledPlatform, resolveActiveConnectionIssue } from '@/components/settings/myDevicesModel';
import { deviceLabel, selfDeviceName } from '@/components/settings/deviceLabels';
import { useSshDeviceHosts } from '@/components/settings/SshDeviceHostRow';
import { MobileDownloadDialog } from '@/components/sidebar/MobileDownloadDialog';
import {
  CloudComputerSlotProvider,
  mergeCloudSlots,
} from '@/features/cloud-computers/CloudComputerSlotProvider';
import { CloudDeviceDirectory } from '@/features/cloud-settings/CloudDeviceDirectory';
import {
  openCloudComputerPage,
  useCloudComputerEntry,
} from '@/features/device-link/cloudComputerEntry';
import { DeviceIdentityConflictRow, useDeviceIdentityConflict } from '@/features/device-link/DeviceIdentityConflict';
import { DeviceIcon } from './DeviceIcon';
import { NetworkProtocolCard } from '@/features/remote-connection-v2/NetworkProtocolCard';
import { RemoteConnectionV2Section } from '@/features/remote-connection-v2/RemoteConnectionV2Section';
import { usePeerLinks } from '@/features/remote-connection-v2/usePeerLinks';
import { useRecentPresence } from '@/features/remote-connection-v2/useRecentPresence';
import { useRemoteConnectionV2 } from '@/features/remote-connection-v2/useRemoteConnectionV2';
import { formatRtt, relativeTime, relayRouteLabel } from '@/features/remote-connection-v2/topologyPresentation';
import type { RemoteDevicesDeepLink } from '@/components/settings/useRemoteDevicesDeepLink';
import type { AgentNetSwitchRejoin } from '../../../shared/selfHostedRelay';

import { DeviceManagementCards } from './DeviceManagementCards';
import { MonitorWallPanel } from './MonitorWallPanel';
import { acknowledgeNewDevices, forgetSeenDevice, useNewDeviceArrival } from './deviceSeenRegistry';
import {
  closeDeviceStatusModal,
  setDeviceStatusModalTab,
  useDeviceStatusModalState,
  type DeviceStatusModalTab,
} from './deviceStatusModalStore';

const NOOP_TOPOLOGY_DEEP_LINK: RemoteDevicesDeepLink = {
  devicesOpen: true,
  toggleDevices: () => undefined,
  focusDeviceId: null,
  focusRequestKey: null,
};

export function DeviceStatusModal() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { mode, dataOwnerId } = useAuth();
  const modal = useDeviceStatusModalState();
  const { pendingNewDevices } = useNewDeviceArrival();
  const [pairDialogOpen, setPairDialogOpen] = useState(false);
  const pairButtonRef = useRef<HTMLButtonElement>(null);

  const active = modal.open && mode === 'cloud';
  const accountKey = mode === 'cloud' && dataOwnerId ? dataOwnerId : null;

  const s = useDeviceLinkSettings(active);
  const deviceCardsSettings = useMemo(
    () => (mode === 'cloud' ? s : { ...s, devices: [] }),
    [mode, s],
  );
  const visibleDevices = deviceCardsSettings.devices;
  const peerLinks = usePeerLinks(active);
  const relay = useSelfHostedRelayState(active);
  const recent = useRecentPresence(active);
  const v2 = useRemoteConnectionV2();
  const sshHosts = useSshDeviceHosts(active);
  const cloudComputerEntry = useCloudComputerEntry(active);
  const identityConflict = useDeviceIdentityConflict();

  // 在弹窗内切换 Agent-Net 时的失败与自动重新加入提示（设置页已挂监听时避免重复 toast）。
  useEffect(() => {
    if (!active || location.pathname.startsWith('/settings')) return;
    const report = (event: Event) => {
      const code = (event as CustomEvent<{ code: string }>).detail?.code;
      const known = ['NOT_SIGNED_IN', 'SECURE_STORAGE_UNAVAILABLE', 'PORT_IN_USE', 'START_FAILED', 'FAILED'].includes(code)
        ? code
        : 'FAILED';
      toast.error(t(`settings.remoteControl.relay.errors.${known}`));
    };
    const rejoined = (event: Event) => {
      const result = (event as CustomEvent<{ result: AgentNetSwitchRejoin }>).detail?.result;
      if (result === 'rejoined') toast.success(t('settings.devices.rejoin.done'));
      else if (result === 'agent-net-unavailable') toast.success(t('settings.devices.rejoin.doneWithoutAgentNet'));
      else toast.error(t(result === 'unsupported' ? 'settings.devices.rejoin.unsupported' : 'settings.devices.rejoin.failed'));
    };
    window.addEventListener('agent-net-preference-error', report);
    window.addEventListener('agent-net-rejoin-result', rejoined);
    return () => {
      window.removeEventListener('agent-net-preference-error', report);
      window.removeEventListener('agent-net-rejoin-result', rejoined);
    };
  }, [active, location.pathname, t]);

  // 打开设备管理弹窗即视为「已看过」当前新设备提醒，写入已见基线不再重复打扰。
  useEffect(() => {
    if (!active || !accountKey || pendingNewDevices.length === 0) return;
    acknowledgeNewDevices(
      accountKey,
      pendingNewDevices.map((d) => d.deviceId),
    );
  }, [active, accountKey, pendingNewDevices]);

  const newlyArrivedIds = useMemo(
    () => new Set(modal.highlightNewIds),
    [modal.highlightNewIds],
  );

  const deviceNames = useMemo(
    () => new Map((visibleDevices ?? []).map((device) => [device.deviceId, device.name] as const)),
    [visibleDevices],
  );
  const onlineDeviceIds = useMemo(
    () => new Set((visibleDevices ?? []).filter((device) => device.online).map((device) => device.deviceId)),
    [visibleDevices],
  );

  const self = (visibleDevices ?? []).find((d) => d.isSelf) ?? null;
  const selfName = self ? selfDeviceName(self) : t('settings.devices.thisDevice');
  const others = useMemo(() => (visibleDevices ?? []).filter((d) => !d.isSelf), [visibleDevices]);
  const onlineOtherCount = useMemo(() => others.filter((d) => d.online).length, [others]);
  const onlineDesktopCount = useMemo(
    () => others.filter((d) => d.online && canBeControlledPlatform(d.platform)).length,
    [others],
  );

  const relayName =
    relay.state?.mode === 'self-hosted' && relay.state.relay?.name
      ? relay.state.relay.name
      : t('settings.remoteControl.v2.relay.official');

  const activeIssue = resolveActiveConnectionIssue(s.linkStatus, s.connectionIssue);
  const connectionIssueText =
    activeIssue &&
    !(identityConflict && (activeIssue.kind === 'replaced' || activeIssue.kind === 'unstable'))
      ? t(`settings.devices.connectionIssue.${activeIssue.kind}`)
      : null;
  const selfStatusColor = activeIssue
    ? 'var(--remote-status-disconnected)'
    : s.linkStatus === 'online'
      ? 'var(--remote-status-ready)'
      : s.linkStatus === 'connecting'
        ? 'var(--remote-status-progress)'
        : 'var(--remote-status-disconnected)';

  const isAgentNetActive = peerLinks.relayProtocol === 'agent-net' || v2.enabled;
  const routeSummary = relayRouteLabel(
    { protocol: peerLinks.relayProtocol, transport: peerLinks.relayTransport },
    t,
  );
  const selfSubParts = [
    relayName,
    routeSummary,
    peerLinks.relayRttMs != null ? formatRtt(peerLinks.relayRttMs, t) : null,
    !routeSummary ? t(`settings.devices.linkStatus.${s.linkStatus}`) : null,
  ].filter(Boolean);

  const openAdvancedSettings = () => {
    closeDeviceStatusModal();
    navigate('/settings?tab=remote-control');
  };

  const navItems: Array<{
    id: DeviceStatusModalTab;
    label: string;
    badge: string;
    badgeTone?: 'positive';
    Icon: typeof Monitor;
  }> = [
    {
      id: 'devices',
      label: t('remoteDevice.statusModal.nav.devices'),
      badge: visibleDevices ? `${onlineOtherCount}/${others.length}` : '—',
      Icon: Monitor,
    },
    {
      id: 'monitor-wall',
      label: t('remoteDevice.statusModal.nav.monitorWall'),
      badge: visibleDevices ? String(onlineDesktopCount) : '—',
      Icon: LayoutGrid,
    },
    {
      id: 'this-device',
      label: t('remoteDevice.statusModal.nav.thisDevice'),
      badge: s.enabled
        ? t('remoteDevice.statusModal.nav.thisDeviceOn')
        : t('remoteDevice.statusModal.nav.thisDeviceOff'),
      badgeTone: s.enabled ? 'positive' : undefined,
      Icon: Laptop,
    },
    {
      id: 'topology',
      label: t('remoteDevice.statusModal.nav.topology'),
      badge: v2.enabled
        ? t('remoteDevice.statusModal.nav.topologyLive')
        : t('remoteDevice.statusModal.nav.thisDeviceOff'),
      Icon: Waypoints,
    },
    {
      id: 'activity',
      label: t('remoteDevice.statusModal.nav.activity'),
      badge: String(recent.length),
      Icon: History,
    },
  ];

  const activeTitle =
    modal.tab === 'monitor-wall'
      ? t('remoteDevice.statusModal.nav.monitorWall')
      : modal.tab === 'this-device'
      ? t('remoteDevice.statusModal.thisDeviceTitle')
      : modal.tab === 'topology'
        ? t('remoteDevice.statusModal.nav.topology')
        : modal.tab === 'activity'
          ? t('remoteDevice.statusModal.nav.activity')
          : t('remoteDevice.statusModal.nav.devices');

  return (
    <>
      <Dialog.Root
        open={modal.open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) closeDeviceStatusModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay
            className="modal-scrim fixed inset-0 z-modal"
            style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}
          />
          <Dialog.Content
            onPointerDownOutside={(event) => event.preventDefault()}
            className={cn(
              'modal-panel fixed left-1/2 top-1/2 z-modal -translate-x-1/2 -translate-y-1/2',
              'flex h-[min(640px,calc(100vh-48px))] w-[min(960px,calc(100vw-48px))] overflow-hidden p-0',
            )}
            style={{ WebkitAppRegion: 'no-drag' } as CSSProperties}
          >
            {/* 左侧轻导航栏（对齐 runcindy.com 状态面板） */}
            <nav
              aria-label={t('remoteDevice.statusModal.title')}
              className="flex w-[208px] shrink-0 flex-col border-r border-[var(--border-default)] bg-[var(--surface)] px-2.5 pb-3 pt-4"
            >
              <div className="mb-3 flex items-center gap-2 px-2.5 text-14 font-medium text-[var(--text-primary)]">
                <Activity size={16} className="text-[var(--text-secondary)]" aria-hidden />
                <Dialog.Title className="text-14 font-medium text-[var(--confirm-title)]">
                  {t('remoteDevice.statusModal.title')}
                </Dialog.Title>
              </div>
              <Dialog.Description className="sr-only">
                {t('remoteDevice.statusModal.description')}
              </Dialog.Description>

              <div className="flex flex-col gap-0.5">
                {navItems.map(({ id, label, badge, badgeTone, Icon }) => {
                  const selected = modal.tab === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      data-testid={`device-status-nav-${id}`}
                      onClick={() => setDeviceStatusModalTab(id)}
                      className={cn(
                        'flex h-9 items-center gap-2.5 rounded-lg px-2.5 text-13 transition-colors',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                        selected
                          ? 'bg-[var(--surface-chip)] font-medium text-[var(--text-primary)]'
                          : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      <Icon size={15} className="shrink-0" aria-hidden />
                      <span className="truncate">{label}</span>
                      <span
                        className={cn(
                          'ml-auto rounded-full px-1.5 py-0.5 text-11 tabular-nums',
                          badgeTone === 'positive'
                            ? 'text-[var(--status-success)]'
                            : 'bg-[var(--surface-chip)] text-[var(--text-secondary)]',
                        )}
                        style={
                          badgeTone === 'positive'
                            ? {
                                backgroundColor:
                                  'color-mix(in srgb, var(--status-success) 12%, transparent)',
                              }
                            : undefined
                        }
                      >
                        {badge}
                      </span>
                    </button>
                  );
                })}
              </div>

              <div className="mt-auto flex flex-col gap-1.5 border-t border-[var(--border-default)] pt-3">
                <div
                  className={cn(
                    'inline-flex w-fit max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-11 font-medium',
                    isAgentNetActive
                      ? 'text-[var(--status-success)]'
                      : 'border-[var(--border-default)] text-[var(--text-secondary)]',
                  )}
                  style={
                    isAgentNetActive
                      ? {
                          borderColor:
                            'color-mix(in srgb, var(--status-success) 32%, transparent)',
                          backgroundColor:
                            'color-mix(in srgb, var(--status-success) 10%, transparent)',
                        }
                      : undefined
                  }
                >
                  {isAgentNetActive ? (
                    <ShieldCheck size={12} className="shrink-0" aria-hidden />
                  ) : (
                    <Link2 size={12} className="shrink-0" aria-hidden />
                  )}
                  <span className="truncate">
                    {isAgentNetActive
                      ? t('remoteDevice.statusModal.e2eeBadge')
                      : t('settings.remoteControl.v2.protocol.deviceLink')}
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => setDeviceStatusModalTab('this-device')}
                  className={cn(
                    'inline-flex w-fit max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-11 transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                    modal.tab === 'this-device'
                      ? 'border-transparent bg-[var(--surface-chip)] text-[var(--text-primary)]'
                      : 'border-[var(--border-default)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <DeviceIcon
                    deviceId={self?.deviceId}
                    platform={self?.platform ?? 'darwin'}
                    isMobile={false}
                    modelLabel={self?.deviceInfo?.modelLabel}
                    osVersion={self?.deviceInfo?.osVersion}
                    name={selfName}
                    app={self?.app}
                    size={12}
                  />
                  <span className="truncate">
                    {t('remoteDevice.statusModal.selfBadge', { name: selfName })}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={openAdvancedSettings}
                  className={cn(
                    'mt-1 flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-12 text-[var(--text-secondary)] transition-colors',
                    'hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                  )}
                >
                  <span className="truncate">{t('remoteDevice.statusModal.advancedSettings')}</span>
                  <ArrowUpRight size={13} className="shrink-0" aria-hidden />
                </button>
              </div>
            </nav>

            {/* 右侧主区域 */}
            <section className="flex min-w-0 flex-1 flex-col bg-[var(--surface)]">
              <header className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--surface-elevated)] px-5">
                <h2 className="text-15 font-medium text-[var(--confirm-title)]">{activeTitle}</h2>
                <div className="flex items-center gap-2">
                  {cloudComputerEntry && (() => {
                    const action =
                      'canAdd' in cloudComputerEntry && cloudComputerEntry.canAdd
                        ? 'addCloud'
                        : cloudComputerEntry.action;
                    return (
                      <Button
                        variant="secondary"
                        size="sm"
                        tone="quiet"
                        compact
                        type="button"
                        onClick={() =>
                          void openCloudComputerPage(cloudComputerEntry, action).catch(() =>
                            toast.error(t('settings.remoteControl.cloudComputer.openFailed')),
                          )
                        }
                      >
                        <CindyMark size={13} />
                        {t(`settings.remoteControl.cloudComputer.actions.${action}`)}
                      </Button>
                    );
                  })()}
                  <Button
                    ref={pairButtonRef}
                    variant="secondary"
                    size="sm"
                    compact
                    type="button"
                    onClick={() => setPairDialogOpen(true)}
                  >
                    <Plus size={13} aria-hidden />
                    {t('remoteDevice.statusModal.connectNewDevice')}
                  </Button>
                  <Dialog.Close asChild>
                    <Tip text={t('sidebar.mobileDownload.close')} side="bottom">
                      <button
                        type="button"
                        aria-label={t('sidebar.mobileDownload.close')}
                        className={cn(
                          'flex h-7 w-7 items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors',
                          'hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                        )}
                      >
                        <X size={15} aria-hidden />
                      </button>
                    </Tip>
                  </Dialog.Close>
                </div>
              </header>

              {modal.tab === 'devices' && (
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  {/* 可点击的本机概览卡：保留快捷开关，点击卡片跳到「本机」页做远程桌面/SSH/线路等详细设置 */}
                  <div className="shrink-0 border-b border-[var(--border-default)] bg-[var(--surface)] px-5 py-3">
                    <div
                      className={cn(
                        'group relative flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3.5 py-2.5 transition-colors',
                        'hover:border-[var(--settings-input-border-focus)] hover:bg-[var(--surface-hover)]',
                      )}
                    >
                      <button
                        type="button"
                        data-testid="device-status-self-strip"
                        aria-label={t('remoteDevice.statusModal.selfStrip.openAria')}
                        onClick={() => setDeviceStatusModalTab('this-device')}
                        className={cn(
                          'flex min-w-0 flex-1 items-center gap-2.5 text-left',
                          'focus-visible:outline-none',
                          'after:absolute after:inset-0 after:rounded-xl after:content-[""]',
                          'focus-visible:after:ring-2 focus-visible:after:ring-[var(--focus-ring)]',
                        )}
                      >
                        <span className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-chip)] text-[var(--text-primary)]">
                          <DeviceIcon
                            deviceId={self?.deviceId}
                            platform={self?.platform ?? 'darwin'}
                            isMobile={false}
                            modelLabel={self?.deviceInfo?.modelLabel}
                            osVersion={self?.deviceInfo?.osVersion}
                            name={selfName}
                            app={self?.app}
                            size={16}
                          />
                          <span
                            className="absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full ring-2 ring-[var(--surface-elevated)]"
                            style={{ backgroundColor: selfStatusColor }}
                            aria-hidden
                          />
                        </span>
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-13 font-medium text-[var(--text-primary)]">
                              {selfName}
                            </span>
                            <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 text-[var(--text-secondary)]">
                              {t('settings.devices.thisDevice')}
                            </span>
                            {!s.enabled ? (
                              <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 text-[var(--text-tertiary)]">
                                {t('remoteDevice.statusModal.selfStrip.controlOff')}
                              </span>
                            ) : null}
                          </div>
                          <div className="truncate text-11 tabular-nums text-[var(--text-tertiary)]">
                            {selfSubParts.join(' · ')}
                          </div>
                        </div>
                      </button>

                      <div className="flex shrink-0 items-center gap-3">
                        <Tip text={t('settings.devices.allowControl')} side="bottom">
                          <div className="relative z-10 flex items-center gap-2">
                            <span className="text-12 text-[var(--text-secondary)]">
                              {t('remoteDevice.statusModal.selfStrip.allowControlShort')}
                            </span>
                            <Switch
                              checked={s.enabled}
                              onCheckedChange={(next) => void s.setEnabled(next)}
                              aria-label={t('settings.devices.allowControl')}
                            />
                          </div>
                        </Tip>
                        <span className="h-4 w-px bg-[var(--border-default)]" aria-hidden />
                        <span className="inline-flex items-center gap-0.5 text-12 text-[var(--text-secondary)] transition-colors group-hover:text-[var(--text-primary)]">
                          {t('remoteDevice.statusModal.selfStrip.configure')}
                          <ChevronRight
                            size={14}
                            className="transition-transform group-hover:translate-x-0.5"
                            aria-hidden
                          />
                        </span>
                      </div>
                    </div>

                    {activeIssue?.kind === 'device-removed' && activeIssue.rejoinable ? (
                      <div className="mt-2 flex flex-wrap items-center gap-2 px-1">
                        <span className="text-11 text-[var(--error-fg)]">
                          {t('settings.devices.rejoin.hint')}
                        </span>
                        <Button
                          variant="secondary"
                          size="sm"
                          compact
                          loading={s.rejoining}
                          disabled={s.rejoining}
                          type="button"
                          onClick={() => void s.rejoin()}
                        >
                          {t('settings.devices.rejoin.action')}
                        </Button>
                      </div>
                    ) : connectionIssueText ? (
                      <p className="mt-2 px-1 text-11 text-[var(--error-fg)]">
                        {connectionIssueText}
                      </p>
                    ) : null}
                    <DeviceIdentityConflictRow conflict={identityConflict} />
                  </div>

                  {/* 复用同一套卡片网格与详情抽屉，并直接融合云主机与全设备远程设置/更新 */}
                  <CloudDeviceDirectory
                    enabled={active}
                    directory={s.listError ? [] : (visibleDevices?.map((d) => d.deviceId) ?? null)}
                    names={deviceNames}
                    offline={visibleDevices?.filter((d) => !d.online).map((d) => d.deviceId)}
                    devicesOpen
                  >
                    {(cisCloud) => (
                      <CloudComputerSlotProvider
                        enabled={active}
                        entry={cloudComputerEntry}
                        directory={s.listError ? [] : (visibleDevices?.map((d) => d.deviceId) ?? null)}
                        onlineDeviceIds={onlineDeviceIds}
                        sshHosts={sshHosts.hosts}
                      >
                        {({ slot: cloudComputerSlot }) => {
                          const cloud = mergeCloudSlots(cloudComputerSlot, cisCloud);
                          return (
                            <DeviceManagementCards
                              s={deviceCardsSettings}
                              peerLinks={peerLinks}
                              relayName={relayName}
                              presentation="modal"
                              cloud={cloud}
                              sshHosts={sshHosts}
                              focusDeviceId={modal.focusDeviceId}
                              focusRequestKey={modal.focusRequestKey}
                              newlyArrivedIds={newlyArrivedIds}
                              onBeforeNavigate={closeDeviceStatusModal}
                              onOpenPair={() => setPairDialogOpen(true)}
                              onDeviceRemoved={(deviceId) => forgetSeenDevice(accountKey, deviceId)}
                            />
                          );
                        }}
                      </CloudComputerSlotProvider>
                    )}
                  </CloudDeviceDirectory>
                </div>
              )}

              {modal.tab === 'monitor-wall' && (
                <MonitorWallPanel
                  active={active && modal.tab === 'monitor-wall'}
                  accountKey={accountKey}
                  devices={visibleDevices ?? []}
                />
              )}

              {modal.tab === 'this-device' && (
                <div
                  data-testid="device-status-this-device-panel"
                  className="min-h-0 flex-1 overflow-y-auto px-5 py-4"
                >
                  <div className="flex flex-col gap-5">
                    {/* 本机身份、重命名、被控总开关、局域网权限、远程桌面与本机 SSH 访问（完整复用设置页组件） */}
                    <div className="flex flex-col gap-2">
                      <MyDevicesPanel
                        s={s}
                        variant="self"
                        selfSettings={
                          <div className="flex flex-col gap-2">
                            <RemoteDesktopSetting />
                            <SshAccessSetting
                              selfName={self ? selfDeviceName(self) : undefined}
                              selfDeviceId={self?.deviceId}
                              deviceNames={deviceNames}
                            />
                          </div>
                        }
                      />
                      {!s.enabled ? (
                        <p className="px-1 text-12 text-[var(--text-tertiary)]">
                          {t('remoteDevice.statusModal.thisDeviceDisabledHint')}
                        </p>
                      ) : null}
                    </div>

                    {/* 连接线路（官方中转 / 自建中转） */}
                    <section className="flex flex-col gap-2.5">
                      <div className="flex flex-col gap-0.5">
                        <h3 className={SETTINGS_SECTION_TITLE_CLASS}>
                          {t(remoteControlSettings.relay.titleKey)}
                        </h3>
                        <p className="text-12 leading-[1.5] text-[var(--text-tertiary)]">
                          {t('settings.remoteControl.relay.route.hint')}
                        </p>
                      </div>
                      <RelayServicePanel controller={relay} />
                    </section>

                    {/* 本机空闲自动更新与更新时段（与设置 → 关于同源复用） */}
                    <SettingsSection title={t('settings.devices.actions.update')} headingLevel={3}>
                      <SettingsCard>
                        <AutoUpdateToggleRow />
                      </SettingsCard>
                    </SettingsSection>

                    {/* Agent 网络协议切换（Agent-Net / Device Link） */}
                    <NetworkProtocolCard v2={v2} />
                  </div>
                </div>
              )}

              {modal.tab === 'topology' && (
                <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                  {v2.enabled ? (
                    <RemoteConnectionV2Section
                      s={s}
                      relay={relay}
                      peerLinks={peerLinks}
                      deepLink={NOOP_TOPOLOGY_DEEP_LINK}
                      showProviderTab={false}
                      showRecentActivity={false}
                    />
                  ) : (
                    <NetworkProtocolCard v2={v2} />
                  )}
                </div>
              )}

              {modal.tab === 'activity' && (
                <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                  {recent.length > 0 ? (
                    <ul className="divide-y divide-[var(--border-default)] rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
                      {recent.map((event) => {
                        const title = t(
                          event.online
                            ? 'settings.remoteControl.v2.recent.online'
                            : 'settings.remoteControl.v2.recent.offline',
                          { name: deviceLabel(event, t) },
                        );
                        return (
                          <li
                            key={`${event.deviceId}:${event.at}`}
                            className="flex items-center justify-between gap-3 px-4 py-3 text-12"
                          >
                            <span className="flex min-w-0 items-center gap-2 text-[var(--text-primary)]">
                              <span
                                className="h-1.5 w-1.5 shrink-0 rounded-full"
                                style={{
                                  backgroundColor: event.online
                                    ? 'var(--remote-status-ready)'
                                    : 'var(--remote-status-disconnected)',
                                }}
                                aria-hidden
                              />
                              <span className="truncate" title={title}>
                                {title}
                              </span>
                            </span>
                            <span className="shrink-0 tabular-nums text-[var(--text-tertiary)]">
                              {relativeTime(new Date(event.at).toISOString(), t)}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-5 py-8 text-center text-12 text-[var(--text-tertiary)]">
                      {t('settings.remoteControl.v2.recent.empty')}
                    </div>
                  )}
                </div>
              )}
            </section>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* 复用现有扫码下载/登录配对弹窗 */}
      <MobileDownloadDialog
        open={pairDialogOpen}
        onOpenChange={setPairDialogOpen}
        remoteAvailable={mode === 'cloud'}
        onOpenRemoteSettings={() => {
          setPairDialogOpen(false);
          openAdvancedSettings();
        }}
        onOpenDevices={() => {
          setPairDialogOpen(false);
          setDeviceStatusModalTab('devices');
        }}
        triggerRef={pairButtonRef}
      />
    </>
  );
}
