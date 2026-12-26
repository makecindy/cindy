import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import { useSelfHostedRelayState } from '@/components/settings/RelayServicePanel';
import { useSshDeviceHosts } from '@/components/settings/SshDeviceHostRow';
import { MobileDownloadDialog } from '@/components/sidebar/MobileDownloadDialog';
import { useAuth } from '@/contexts/AuthContext';
import { useCloudComputerEntry } from '@/features/device-link/cloudComputerEntry';
import { useDeviceIdentityConflict } from '@/features/device-link/DeviceIdentityConflict';
import { networkProtocolErrorMessage } from '@/features/remote-connection-v2/NetworkProtocolCard';
import { usePeerLinks } from '@/features/remote-connection-v2/usePeerLinks';
import { useRecentPresence } from '@/features/remote-connection-v2/useRecentPresence';
import { useRemoteConnectionV2 } from '@/features/remote-connection-v2/useRemoteConnectionV2';
import { useDeviceLinkSettings } from '@/hooks/useDeviceLinkSettings';
import { toast } from '@/lib/toast';
import type { AgentNetSwitchRejoin } from '../../../shared/selfHostedRelay';
import { acknowledgeNewDevices, useNewDeviceArrival } from './deviceSeenRegistry';
import {
  closeDeviceStatusModal,
  showDeviceStatusList,
  useDeviceStatusModalState,
} from './deviceStatusModalStore';
import { CloudSlotSource, createCloudSlotStore } from './status/cloudSlot';
import { TipIconButton } from './status/parts';
import { StatusScreen, focusStatusScreen } from './status/StatusScreen';

const NO_DRAG = { WebkitAppRegion: 'no-drag' } as CSSProperties;

function useConnectionResultToasts(active: boolean): void {
  const { t } = useTranslation();
  useEffect(() => {
    if (!active) return;
    const failed = (event: Event) => {
      toast.error(networkProtocolErrorMessage(event, t));
    };
    const rejoined = (event: Event) => {
      const result = (event as CustomEvent<{ result: AgentNetSwitchRejoin }>).detail?.result;
      if (result === 'rejoined') toast.success(t('settings.devices.rejoin.done'));
      else if (result === 'agent-net-unavailable') toast.success(t('settings.devices.rejoin.doneWithoutAgentNet'));
      else toast.error(t(`settings.devices.rejoin.${result === 'unsupported' ? 'unsupported' : 'failed'}`));
    };
    window.addEventListener('agent-net-preference-error', failed);
    window.addEventListener('agent-net-rejoin-result', rejoined);
    return () => {
      window.removeEventListener('agent-net-preference-error', failed);
      window.removeEventListener('agent-net-rejoin-result', rejoined);
    };
  }, [active, t]);
}

function useFreshDevices(active: boolean, accountKey: string | null, highlighted: readonly string[]): ReadonlySet<string> {
  const { pendingNewDevices } = useNewDeviceArrival();
  const [arrived, setArrived] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => () => setArrived(new Set()), [accountKey, active]);
  useEffect(() => {
    if (!active || !accountKey || pendingNewDevices.length === 0) return;
    const ids = pendingNewDevices.map(({ deviceId }) => deviceId);
    setArrived((known) => new Set([...known, ...ids]));
    acknowledgeNewDevices(accountKey, ids);
  }, [accountKey, active, pendingNewDevices]);
  return useMemo(() => new Set([...highlighted, ...arrived]), [arrived, highlighted]);
}

function useCloseWhenLeaving(pathname: string): void {
  const openedOn = useRef(pathname);
  useEffect(() => {
    if (openedOn.current !== pathname) closeDeviceStatusModal();
  }, [pathname]);
  useEffect(() => closeDeviceStatusModal, []);
}

export function DeviceStatusModal({ onOpenReleaseNotes }: { onOpenReleaseNotes(version: string): void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { mode, dataOwnerId, isAuthenticated, ownerBoundaryPending } = useAuth();
  const { open, tab, deviceId, pane, highlightNewIds } = useDeviceStatusModalState();
  const [pairOpen, setPairOpen] = useState(false);
  const pairTrigger = useRef<HTMLButtonElement | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const [cloudSlots] = useState(createCloudSlotStore);

  const signedIn = mode === 'cloud';
  const active = open && signedIn;
  const accountKey = signedIn && dataOwnerId ? dataOwnerId : null;
  const relay = useSelfHostedRelayState(active);
  const selfHosted = relay.state?.mode === 'self-hosted';
  const s = useDeviceLinkSettings(active, isAuthenticated === true && !ownerBoundaryPending && !selfHosted);
  const peerLinks = usePeerLinks(active);
  const recent = useRecentPresence(active);
  const v2 = useRemoteConnectionV2();
  const sshHosts = useSshDeviceHosts(active);
  const cloudEntry = useCloudComputerEntry(active);
  const identityConflict = useDeviceIdentityConflict();
  const freshIds = useFreshDevices(active, accountKey, highlightNewIds);
  useConnectionResultToasts(active && !pathname.startsWith('/settings'));
  useCloseWhenLeaving(pathname);

  const openPair = () => {
    const focused = document.activeElement;
    pairTrigger.current = focused instanceof HTMLButtonElement
      ? focused
      : content.current?.querySelector<HTMLButtonElement>('[data-status-add]') ?? null;
    setPairOpen(true);
  };

  return (
    <>
      <Dialog.Root
        open={open}
        onOpenChange={(next) => {
          if (!next) closeDeviceStatusModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" style={NO_DRAG} />
          <Dialog.Content
            ref={content}
            onPointerDownOutside={(event) => event.preventDefault()}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              if (content.current) focusStatusScreen(content.current);
            }}
            onEscapeKeyDown={(event) => {
              if ((event.target as HTMLElement | null)?.dataset?.escape === 'local') event.preventDefault();
            }}
            className="modal-panel fixed left-1/2 top-1/2 z-modal h-[min(640px,calc(100vh-48px))] w-[min(960px,calc(100vw-48px))] -translate-x-1/2 -translate-y-1/2 overflow-hidden p-0 focus:outline-none"
            style={NO_DRAG}
          >
            <Dialog.Description className="sr-only">{t('remoteDevice.statusModal.description')}</Dialog.Description>
            <CloudSlotSource
              store={cloudSlots}
              enabled={active}
              devices={s.devices}
              listFailed={s.listError !== null}
              entry={cloudEntry}
              sshHosts={sshHosts.hosts}
            />
            <StatusScreen
              title={
                <Dialog.Title className="min-w-0 truncate text-14 font-medium text-[var(--text-primary)]">
                  {t('remoteDevice.menu.devicesStatus')}
                </Dialog.Title>
              }
              signedIn={signedIn}
              accountKey={accountKey}
              freshIds={freshIds}
              s={s}
              relay={relay}
              relayName={(selfHosted && relay.state?.relay?.name) || t('settings.remoteControl.v2.relay.official')}
              peerLinks={peerLinks}
              recent={recent}
              v2={v2}
              cloudEntry={cloudEntry}
              cloudSlots={cloudSlots}
              sshHosts={sshHosts}
              identityConflict={identityConflict}
              page={{ tab, deviceId, pane }}
              openPair={openPair}
              openReleaseNotes={onOpenReleaseNotes}
            />
            <TipIconButton
              label={t('sidebar.mobileDownload.close')}
              icon={X}
              className="absolute right-3 top-3 z-raised"
              onClick={closeDeviceStatusModal}
            />
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      <MobileDownloadDialog
        open={pairOpen}
        onOpenChange={setPairOpen}
        remoteAvailable={signedIn}
        onOpenRemoteSettings={() => {
          closeDeviceStatusModal();
          navigate('/settings?tab=remote-control');
        }}
        onOpenDevices={() => {
          setPairOpen(false);
          showDeviceStatusList();
        }}
        triggerRef={pairTrigger}
      />
    </>
  );
}
