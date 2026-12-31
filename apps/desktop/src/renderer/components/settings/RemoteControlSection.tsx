import { remoteControlSettings } from './RemoteControlSection.settings-search';

import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';

import { useDeviceLinkSettings, type DeviceLinkSettings } from '@/hooks/useDeviceLinkSettings';
import { MyDevicesPanel } from './MyDevicesPanel';
import { RelayServicePanel, useSelfHostedRelayState } from './RelayServicePanel';
import { RemoteDesktopSetting } from './RemoteDesktopSetting';
import { AiVirtualDisplaySetting } from './AiVirtualDisplaySetting';
import { RemoteTerminalSetting } from './RemoteTerminalSetting';
import { RemotePowerControlSetting } from './RemotePowerControlSetting';
import { SshAccessSetting } from './SshAccessSetting';
import { useSshDeviceHosts } from './SshDeviceHostRow';
import { selfDeviceName } from './deviceLabels';
import { RemoteSection } from './RemoteSection';
import { CollapsibleSubSection } from './CollapsibleSubSection';
import { CloudComputerRow } from './CloudComputerRow';
import { useRemoteDevicesDeepLink } from './useRemoteDevicesDeepLink';
import { useAuth } from '@/contexts/AuthContext';
import { CloudDeviceDirectory } from '@/features/cloud-settings/CloudDeviceDirectory';
import {
  CloudComputerSlotProvider,
  mergeCloudSlots,
} from '@/features/cloud-computers/CloudComputerSlotProvider';
import { useCloudComputerEntry } from '@/features/device-link/cloudComputerEntry';
import { useSettingsSearchNavigation } from './SettingsSearchNavigation';
import { useRemoteConnectionV2 } from '@/features/remote-connection-v2/useRemoteConnectionV2';
import { NetworkProtocolCard, networkProtocolErrorMessage } from '@/features/remote-connection-v2/NetworkProtocolCard';
import { RemoteConnectionV2Section } from '@/features/remote-connection-v2/RemoteConnectionV2Section';
import { DeviceSharePanel } from '@/features/device-link/DeviceSharePanel';
import { usePeerLinks } from '@/features/remote-connection-v2/usePeerLinks';
import { forgetSeenDevice } from '@/features/remote-device/deviceSeenRegistry';
import { toast } from '@/lib/toast';
import type { AgentNetSwitchRejoin } from '../../../shared/selfHostedRelay';
import { SETTINGS_SECTION_TITLE_CLASS, SettingsPageHeader } from '@/components/ui/settings-rows';

export { CollapsibleSubSection } from './CollapsibleSubSection';

const SSH_PROGRESS_STATUSES: ReadonlySet<RemoteHostSnapshot['status']> = new Set([
  'connecting',
  'authenticating',
  'reconnecting',
]);

function deviceSummary(
  s: DeviceLinkSettings,
  t: (k: string, o?: Record<string, unknown>) => string,
  standaloneCount = 0,
): string | null {
  if (s.devices === null) return null;
  const others = s.devices.filter((d) => !d.isSelf).length + standaloneCount;
  return others === 0
    ? t('settings.remoteControl.summary.noOtherDevices')
    : t('settings.remoteControl.summary.otherDevices', { count: others });
}

function sshSummary(
  hosts: RemoteHostSnapshot[] | null,
  t: (k: string, o?: Record<string, unknown>) => string,
): { text: string; dot: string } | null {
  if (hosts === null) return null;
  if (hosts.length === 0) {
    return {
      text: t('settings.remoteControl.summary.noHosts'),
      dot: 'var(--remote-status-disconnected)',
    };
  }
  const connected = hosts.filter((h) => h.status === 'ready').length;
  const inProgress = hosts.some((h) => SSH_PROGRESS_STATUSES.has(h.status));
  const failed = hosts.some((h) => h.status === 'failed');
  const parts = [t('settings.remoteControl.summary.hostCount', { count: hosts.length })];
  if (connected > 0) {
    parts.push(t('settings.remoteControl.summary.hostsConnected', { count: connected }));
  }
  const dot =
    connected > 0
      ? 'var(--remote-status-ready)'
      : inProgress
        ? 'var(--remote-status-progress)'
        : failed
          ? 'var(--remote-status-failed)'
          : 'var(--remote-status-disconnected)';
  return { text: parts.join(' · '), dot };
}

export function RemoteControlSection({ children }: { children?: ReactNode }) {
  const { entry, activation } = useSettingsSearchNavigation();
  const { t } = useTranslation();
  const { mode, dataOwnerId, dataOwnerGeneration, isAuthenticated, ownerBoundaryPending } = useAuth();
  const deviceLinkAvailable = mode === 'cloud';
  const relay = useSelfHostedRelayState(deviceLinkAvailable);
  const s = useDeviceLinkSettings(deviceLinkAvailable, isAuthenticated === true && !ownerBoundaryPending && relay.state?.mode !== 'self-hosted');
  const v2 = useRemoteConnectionV2();
  useEffect(() => {
    const report = (event: Event) => {
      toast.error(networkProtocolErrorMessage(event, t));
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
  }, [t]);
  const deepLink = useRemoteDevicesDeepLink();
  const [dismissedFocusKey, setDismissedFocusKey] = useState<string | null>(null);
  const focusDismissed = dismissedFocusKey === deepLink.focusRequestKey;
  const topologyDeepLink = { ...deepLink, focusDeviceId: null, focusRequestKey: null };
  const deviceNames = useMemo(
    () => new Map((s.devices ?? []).map((device) => [device.deviceId, device.name] as const)),
    [s.devices],
  );
  const onlineDeviceIds = useMemo(
    () => new Set((s.devices ?? []).filter((device) => device.online).map((device) => device.deviceId)),
    [s.devices],
  );
  const cloudComputerEntry = useCloudComputerEntry();
  const selfDevice = s.devices?.find((device) => device.isSelf);
  const sshHosts = useSshDeviceHosts(deviceLinkAvailable);
  const peerLinks = usePeerLinks(deviceLinkAvailable && (deepLink.devicesOpen || v2.enabled));
  const relayName =
    relay.state?.mode === 'self-hosted' && relay.state.relay?.name
      ? relay.state.relay.name
      : t('settings.remoteControl.v2.relay.official');
  const location = useLocation();
  const [sshOpen, setSshOpen] = useState(
    () => new URLSearchParams(location.search).get('section') === 'remoteControl.ssh',
  );

  const [hosts, setHosts] = useState<RemoteHostSnapshot[] | null>(null);

  useLayoutEffect(() => {
    if (
      entry?.targetId === 'settings-search-target-remote-ssh' ||
      new URLSearchParams(location.search).get('section') === 'remoteControl.ssh'
    ) {
      setSshOpen(true);
    }
  }, [entry, activation, location.search]);

  const refreshHosts = useCallback(async () => {
    try {
      const res = await window.electronAPI.remoteSsh.list();
      setHosts(res.hosts);
    } catch {
    }
  }, []);

  useEffect(() => {
    void refreshHosts();
    const off = window.electronAPI.remoteSsh.onStatusChanged((snap) => {
      setHosts((prev) => {
        if (!prev) return prev;
        const idx = prev.findIndex((h) => h.config.id === snap.config.id);
        if (idx < 0) return [...prev, snap];
        const copy = prev.slice();
        copy[idx] = snap;
        return copy;
      });
    });
    const offHosts = window.electronAPI.remoteSsh.onHostsChanged?.((result) => setHosts(result.hosts));
    return () => {
      off();
      offHosts?.();
    };
  }, [refreshHosts]);

  const toggleSsh = useCallback(() => {
    setSshOpen((v) => !v);
    void refreshHosts();
  }, [refreshHosts]);

  const sshSum = sshSummary(hosts, t);

  return (
    <div className="flex flex-col gap-2">
      <SettingsPageHeader
        title={t('settings.remoteControl.title')}
        description={t('settings.remoteControl.description')}
      />

      <div className="mt-4 flex flex-col gap-6">
        {deviceLinkAvailable ? (
          <>
            <CloudDeviceDirectory
              enabled={deviceLinkAvailable}
              directory={s.listError ? [] : (s.devices?.map((device) => device.deviceId) ?? null)}
              names={deviceNames}
              offline={s.devices?.filter((device) => !device.online).map((device) => device.deviceId)}
              devicesOpen={deepLink.devicesOpen}
            >
              {(cisCloud) => (
                <CloudComputerSlotProvider
                  enabled={deviceLinkAvailable}
                  entry={cloudComputerEntry}
                  directory={s.listError ? [] : (s.devices?.map((device) => device.deviceId) ?? null)}
                  onlineDeviceIds={onlineDeviceIds}
                  sshHosts={sshHosts.hosts}
                >
                  {({ slot: cloudComputerSlot, machinesCount }) => {
                    const cloud = mergeCloudSlots(cloudComputerSlot, cisCloud);
                    return (
                      <CollapsibleSubSection
                        id={remoteControlSettings.devices.targetId}
                        title={t(remoteControlSettings.devices.titleKey)}
                        summary={deviceSummary(s, t, cloud?.standaloneCards?.length ?? 0)}
                        dotColor={null}
                        open={deepLink.devicesOpen}
                        onToggle={deepLink.toggleDevices}
                        pinned={
                          <div className="flex flex-col gap-2">
                            <MyDevicesPanel
                              s={s}
                              variant="self"
                              devicesOpen={deepLink.devicesOpen}
                              selfSettings={
                                <div className="flex flex-col gap-2">
                                  {!window.electronAPI?.unattendedService?.active && (
                                    <>
                                      <RemoteDesktopSetting />
                                      <RemoteTerminalSetting />
                                    </>
                                  )}
                                  <RemotePowerControlSetting />
                                  <SshAccessSetting
                                    selfName={selfDevice ? selfDeviceName(selfDevice) : undefined}
                                    selfDeviceId={selfDevice?.deviceId}
                                    deviceNames={deviceNames}
                                  />
                                </div>
                              }
                              focusDeviceId={deepLink.focusDeviceId}
                              focusRequestKey={deepLink.focusRequestKey}
                            />
                            <CloudComputerRow
                              entry={cloudComputerEntry}
                              hasMachines={machinesCount > 0}
                            />
                          </div>
                        }
                      >
                        <MyDevicesPanel
                          s={s}
                          variant="others"
                          devicesOpen={deepLink.devicesOpen}
                          cloud={cloud}
                          sshHosts={sshHosts}
                          peerLinks={peerLinks}
                          relayName={relayName}
                          onDeviceRemoved={(deviceId) => forgetSeenDevice(dataOwnerId ?? null, deviceId)}
                          focusDeviceId={focusDismissed ? null : deepLink.focusDeviceId}
                          focusRequestKey={focusDismissed ? null : deepLink.focusRequestKey}
                          onDismissDeviceFocus={setDismissedFocusKey}
                        />
                      </CollapsibleSubSection>
                    );
                  }}
                </CloudComputerSlotProvider>
              )}
            </CloudDeviceDirectory>
            {v2.enabled ? <RemoteConnectionV2Section s={s} relay={relay} peerLinks={peerLinks} deepLink={topologyDeepLink} /> : null}
            {isAuthenticated && !ownerBoundaryPending && dataOwnerId && window.electronAPI?.deviceShare && (
              <DeviceSharePanel key={dataOwnerGeneration} />
            )}
            <section id={remoteControlSettings.relay.targetId} className="flex flex-col gap-3">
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
            <div className="h-px w-full bg-[var(--border-default)]" />
          </>
        ) : null}

        <AiVirtualDisplaySetting />

        <CollapsibleSubSection
          id={remoteControlSettings.ssh.targetId}
          title={t(remoteControlSettings.ssh.titleKey)}
          summary={sshSum?.text ?? null}
          dotColor={sshSum?.dot ?? null}
          open={sshOpen}
          onToggle={toggleSsh}
        >
          <RemoteSection showTitle={false} />
        </CollapsibleSubSection>

        {children}

        {deviceLinkAvailable ? (
          <NetworkProtocolCard
            guidance={s.rejoinGuidance}
            v2={v2}
            id={remoteControlSettings.v2.targetId}
            settingId={remoteControlSettings.v2.id}
          />
        ) : null}
      </div>
    </div>
  );
}
