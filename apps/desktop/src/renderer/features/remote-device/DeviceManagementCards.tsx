import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import appI18n from 'i18next';
import * as Dialog from '@radix-ui/react-dialog';
import { useNavigate, useLocation } from 'react-router-dom';
import {
  Activity,
  ArrowUpCircle,
  Ban,
  Check,
  ChevronDown,
  Cloud,
  Copy,
  Eye,
  Link2,
  Lock,
  Monitor,
  MonitorOff,
  Moon,
  Pencil,
  Power,
  PowerOff,
  RefreshCw,
  RotateCw,
  Settings,
  ShieldAlert,
  ShieldCheck,
  SquareTerminal,
  Trash2,
  Wifi,
  WifiOff,
  X,
  Zap,
} from 'lucide-react';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';

import { CindyMark } from '@/components/icons/CindyMark';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { useDeviceWol } from './useDeviceWol';
import { useRemoteDeviceControlState } from './useRemoteDeviceControlState';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { deviceDisplayName } from '@/lib/deviceName';
import { deviceInstanceSuffixes, formatDeviceInstanceName, isDevelopmentDevice } from '@/features/device-link/deviceInstanceIdentity';
import { DeviceInstanceLabel } from './DeviceInstanceLabel';
import type { DeviceLinkSettings } from '@/hooks/useDeviceLinkSettings';
import type {
  DeviceMenuPlace,
  MyDevicesCloudSlot,
  MyDevicesStandaloneCloudCard,
} from '@/components/settings/MyDevicesPanel';
import { useDeleteDeviceDialog } from '@/components/settings/useDeleteDeviceDialog';
import {
  canBeControlledPlatform,
  controlToggleState,
  inboundToggleState,
} from '@/components/settings/myDevicesModel';
import { appLabel, deviceLabel, platformLabel, relativeTime } from '@/components/settings/deviceLabels';
import { SshDeviceHostRow } from '@/components/settings/SshDeviceHostRow';
import { remoteControlSettings } from '@/components/settings/RemoteControlSection.settings-search';
import {
  DeviceUpdateDialog,
  type DeviceUpdateDialogTarget,
} from '@/features/device-link/DeviceUpdateDialog';
import { compareDevicesByName } from '@/features/device-link/deviceSort';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { untrustedTransportDevicesStore } from '@/features/device-link/untrustedTransportDevicesStore';
import {
  deviceSettingsPath,
  remoteControlReturnPath,
} from '@/features/cloud-settings/cloudInstancesLink';
import { DeviceIcon } from './DeviceIcon';
import {
  DeviceIconEditorDialog,
  type DeviceIconEditorTarget,
} from './DeviceIconEditorDialog';
import { forgetDeviceCustomIcon } from './deviceIconStore';
import { RouteChoicePanel } from '@/features/remote-connection-v2/RouteChoicePanel';
import { peerUpdateStore } from '@/features/remote-connection-v2/peerAppUpdate';
import { derivePeerNode, type TopologyNode } from '@/features/remote-connection-v2/topologyModel';
import {
  formatRtt,
  linkTransportLabel,
  peerTransportLabel,
  protocolLabel,
} from '@/features/remote-connection-v2/topologyPresentation';
import type { PeerLinksState } from '@/features/remote-connection-v2/usePeerLinks';
import type {
  DeviceLinkPeerPathPreference,
  DeviceLinkWolPowerAction,
} from '../../../shared/deviceLinkIpc';
import { DeviceActionsMenu, DeviceMenuRow } from './DeviceActionsMenu';
import type { SshDeviceHostView } from '../../../shared/sshAccess';

const OFFLINE_INITIAL_LIMIT = 9;

function hardwareLabel(deviceInfo: DeviceLinkDeviceInfo | null | undefined): string | null {
  const label = deviceInfo?.modelLabel?.trim() || deviceInfo?.cpuLabel?.trim();
  return label || null;
}

function memoryLabel(memoryGb: number | null | undefined): string | null {
  if (typeof memoryGb !== 'number' || !Number.isFinite(memoryGb) || memoryGb <= 0) return null;
  const formatted = new Intl.NumberFormat(appI18n.language, { maximumFractionDigits: 1 }).format(memoryGb);
  return `${formatted} GB`;
}

function SignalMeter({ rttMs, online }: { rttMs: number | null; online: boolean }) {
  if (!online) return null;
  const bars =
    rttMs == null
      ? 3
      : rttMs <= 40
        ? 4
        : rttMs <= 180
          ? 3
          : rttMs <= 400
            ? 2
            : 1;
  const activeColor =
    bars >= 3
      ? 'var(--remote-status-ready)'
      : bars === 2
        ? 'var(--warning-accent)'
        : 'var(--error-fg)';
  const geometry = [
    { x: 0, y: 7, h: 4 },
    { x: 3.8, y: 5, h: 6 },
    { x: 7.6, y: 2.5, h: 8.5 },
    { x: 11.4, y: 0, h: 11 },
  ] as const;

  return (
    <svg width={14} height={11} viewBox="0 0 14 11" aria-hidden className="shrink-0">
      {geometry.map((bar, index) => (
        <rect
          key={bar.x}
          x={bar.x}
          y={bar.y}
          width={2.4}
          height={bar.h}
          rx={1}
          fill={index < bars ? activeColor : 'var(--border-default)'}
        />
      ))}
    </svg>
  );
}

function AccessPill({
  label,
  ariaLabel,
  pressed,
  disabled,
  onToggle,
}: {
  label: string;
  ariaLabel: string;
  pressed: boolean;
  disabled?: boolean;
  onToggle: (next: boolean) => void;
}) {
  return (
    <button
      data-setting-id={remoteControlSettings.devices.id}
      type="button"
      aria-pressed={pressed}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onToggle(!pressed)}
      className={cn(
        'inline-flex h-7 select-none items-center gap-1 whitespace-nowrap rounded-full border text-12 transition-colors duration-[var(--motion-fast,150ms)]',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
        'disabled:cursor-not-allowed disabled:opacity-40',
        pressed
          ? 'border-transparent bg-[var(--surface-chip)] pl-2.5 pr-3 text-[var(--text-primary)]'
          : 'border-[var(--border-default)] px-3 text-[var(--text-tertiary)] enabled:hover:bg-[var(--surface-hover)] enabled:hover:text-[var(--text-primary)]',
      )}
    >
      {pressed ? <Check size={12} strokeWidth={2.25} aria-hidden /> : null}
      {label}
    </button>
  );
}

function AccessRow({
  label,
  reason,
  children,
}: {
  label: string;
  reason?: string | null;
  children: React.ReactNode;
}) {
  return (
    <>
      <span className="select-none pt-1.5 text-12 leading-[1.333] text-[var(--text-secondary)]">
        {label}
      </span>
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap gap-1.5">{children}</div>
        {reason ? <span className="text-11 text-[var(--text-tertiary)]">{reason}</span> : null}
      </div>
    </>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start justify-between gap-3 text-12 leading-[1.45]">
      <span className="shrink-0 text-[var(--text-tertiary)]">{label}</span>
      <span className="min-w-0 break-words text-right tabular-nums text-[var(--text-primary)]">
        {value}
      </span>
    </div>
  );
}

const DRAWER_ACTION_TILE_CLASS = cn(
  'inline-flex h-8 w-full min-w-0 items-center justify-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--surface)] px-2 text-12 font-medium text-[var(--text-primary)] transition-colors',
  'hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
  'data-[state=open]:bg-[var(--surface-hover)]',
  'disabled:cursor-not-allowed disabled:opacity-50',
);

function DrawerPowerMenu({
  deviceId,
  label,
  ariaLabel,
  busy,
  disabled,
  onOpen,
  children,
}: {
  deviceId: string;
  label: string;
  ariaLabel: string;
  busy: boolean;
  disabled: boolean;
  onOpen?: () => void;
  children: (handOffFocus: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const focusHandedOff = useRef(false);
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        if (next) {
          focusHandedOff.current = false;
          onOpen?.();
        }
        setOpen(next);
      }}
    >
      <Tip text={ariaLabel}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            data-testid={`device-drawer-power-menu-${deviceId}`}
            aria-label={ariaLabel}
            disabled={disabled}
            className={DRAWER_ACTION_TILE_CLASS}
          >
            {busy ? (
              <Spinner size={12} className="shrink-0" />
            ) : (
              <Power size={13} className="shrink-0 text-[var(--text-secondary)]" aria-hidden />
            )}
            <span className="truncate">{label}</span>
            <ChevronDown size={11} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
          </button>
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent
        align="end"
        className="min-w-[168px]"
        onCloseAutoFocus={(event) => {
          if (focusHandedOff.current) event.preventDefault();
          focusHandedOff.current = false;
        }}
      >
        {children(() => {
          focusHandedOff.current = true;
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface DeviceManagementCardsProps {
  s: DeviceLinkSettings;
  peerLinks: PeerLinksState;
  relayName: string;
  presentation: 'modal' | 'settings';
  cloud?: MyDevicesCloudSlot;
  sshHosts?: {
    hosts: ReadonlyMap<string, SshDeviceHostView>;
    restore: (deviceId: string) => Promise<void>;
  };
  excludeManagedCloud?: boolean;
  devicesOpen?: boolean;
  onBeforeNavigate?: () => void;
  focusDeviceId?: string | null;
  focusRequestKey?: string | null;
  newlyArrivedIds?: ReadonlySet<string>;
  onOpenPair?: () => void;
  onDeviceRemoved?: (deviceId: string) => void;
}

export function DeviceManagementCards({
  s,
  peerLinks,
  relayName,
  presentation,
  cloud,
  sshHosts,
  excludeManagedCloud = false,
  devicesOpen = true,
  onBeforeNavigate,
  focusDeviceId,
  focusRequestKey,
  newlyArrivedIds,
  onOpenPair,
  onDeviceRemoved,
}: DeviceManagementCardsProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [showAllOffline, setShowAllOffline] = useState(false);
  const [updateDialogTarget, setUpdateDialogTarget] = useState<DeviceUpdateDialogTarget | null>(null);
  const [iconEditorTarget, setIconEditorTarget] = useState<DeviceIconEditorTarget | null>(null);
  const [powerConfirmTarget, setPowerConfirmTarget] = useState<{
    deviceId: string;
    name: string;
    action: DeviceLinkWolPowerAction;
  } | null>(null);
  const [disconnectConfirmTarget, setDisconnectConfirmTarget] = useState<{
    deviceId: string;
    name: string;
    peerDeviceId?: string;
    peerName?: string;
    lockScreen?: boolean;
    canLock?: boolean;
  } | null>(null);
  const wol = useDeviceWol(s.devices, selectedId);
  const remoteControl = useRemoteDeviceControlState(s.devices, selectedId);
  const selfDeviceId = useMemo(
    () => (s.devices ?? []).find((d) => d.isSelf)?.deviceId ?? null,
    [s.devices],
  );
  const deviceNameById = useMemo(
    () =>
      new Map(
        (s.devices ?? []).map((d) => [d.deviceId, deviceDisplayName(d.deviceId, d.name)] as const),
      ),
    [s.devices],
  );
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const keepFocusOnDialogClose = useRef(false);

  const handleRemove = useCallback(
    async (deviceId: string) => {
      const removed = await s.remove(deviceId);
      if (removed) {
        forgetDeviceCustomIcon(deviceId);
        onDeviceRemoved?.(deviceId);
        setSelectedId((prev) => (prev === deviceId ? null : prev));
      }
      return removed;
    },
    [s, onDeviceRemoved],
  );
  const { requestDelete, deleting, dialog } = useDeleteDeviceDialog(handleRemove);

  const revokedByPeer = useSyncExternalStore(
    revokedDevicesStore.subscribe,
    revokedDevicesStore.getSnapshot,
    revokedDevicesStore.getSnapshot,
  );
  const unresponsive = useSyncExternalStore(
    unresponsiveDevicesStore.subscribe,
    unresponsiveDevicesStore.getSnapshot,
    unresponsiveDevicesStore.getSnapshot,
  );
  const untrustedTransport = useSyncExternalStore(
    untrustedTransportDevicesStore.subscribe,
    untrustedTransportDevicesStore.getSnapshot,
    untrustedTransportDevicesStore.getSnapshot,
  );
  const peerUpdateSnapshot = useSyncExternalStore(
    peerUpdateStore.subscribe,
    peerUpdateStore.getSnapshot,
    peerUpdateStore.getSnapshot,
  );

  const openDeviceSettings = useCallback(
    (deviceId: string, tab?: 'about') => {
      const returnTo =
        presentation === 'modal'
          ? `${location.pathname}${location.search}`
          : remoteControlReturnPath(devicesOpen);
      onBeforeNavigate?.();
      navigate(deviceSettingsPath(deviceId, tab), { state: { returnTo } });
    },
    [devicesOpen, location.pathname, location.search, navigate, onBeforeNavigate, presentation],
  );

  const revokedControllers = useMemo(() => new Set(s.revokedControllers), [s.revokedControllers]);
  const controlActivityById = useMemo(
    () => new Map(s.controlledBy.map((c) => [c.deviceId, c.activity ?? 'viewing'] as const)),
    [s.controlledBy],
  );
  const controllingIds = useMemo(
    () => new Set(controlActivityById.keys()),
    [controlActivityById],
  );
  const linkById = useMemo(
    () => new Map(peerLinks.links.map((l) => [l.deviceId, l] as const)),
    [peerLinks.links],
  );
  const routeById = useMemo(
    () => new Map((peerLinks.agentNetRoutes ?? []).map((r) => [r.deviceId, r] as const)),
    [peerLinks.agentNetRoutes],
  );

  const allOthers = useMemo(() => {
    if (s.listError) return [];
    const raw = (s.devices ?? []).filter((d) => !d.isSelf);
    const filtered =
      excludeManagedCloud && cloud ? raw.filter((d) => !cloud.isManaged(d.deviceId)) : raw;
    return filtered.sort(compareDevicesByName);
  }, [s.devices, s.listError, excludeManagedCloud, cloud]);

  type GridItem =
    | { kind: 'device'; deviceId: string; device: DeviceLinkDeviceView }
    | { kind: 'standalone'; deviceId: string; card: MyDevicesStandaloneCloudCard };

  const { onlineItems, offlineItems, nodeById, standaloneById } = useMemo(() => {
    const map = new Map<string, TopologyNode>();
    const standaloneMap = new Map<string, MyDevicesStandaloneCloudCard>();
    const online: GridItem[] = [];
    const offline: GridItem[] = [];
    for (const d of allOthers) {
      const node = derivePeerNode(
        d,
        linkById.get(d.deviceId),
        routeById.get(d.deviceId),
        controllingIds.has(d.deviceId),
        unresponsive.has(d.deviceId),
        untrustedTransport.has(d.deviceId),
      );
      map.set(d.deviceId, node);
      const cloudStatus = cloud?.status(d.deviceId) ?? null;
      const isLive = d.online || node.status !== 'offline' || Boolean(cloudStatus?.live || cloudStatus?.progress);
      if (isLive) online.push({ kind: 'device', deviceId: d.deviceId, device: d });
      else offline.push({ kind: 'device', deviceId: d.deviceId, device: d });
    }
    if (!excludeManagedCloud && cloud?.standaloneCards) {
      for (const card of cloud.standaloneCards) {
        if (map.has(card.deviceId) || standaloneMap.has(card.deviceId)) continue;
        standaloneMap.set(card.deviceId, card);
        if (card.live || card.progress) {
          online.push({ kind: 'standalone', deviceId: card.deviceId, card });
        } else {
          offline.push({ kind: 'standalone', deviceId: card.deviceId, card });
        }
      }
    }
    if (newlyArrivedIds && newlyArrivedIds.size > 0) {
      online.sort(
        (a, b) =>
          Number(newlyArrivedIds.has(b.deviceId)) - Number(newlyArrivedIds.has(a.deviceId)),
      );
    }
    return {
      onlineItems: online,
      offlineItems: offline,
      nodeById: map,
      standaloneById: standaloneMap,
    };
  }, [allOthers, cloud, controllingIds, excludeManagedCloud, linkById, newlyArrivedIds, routeById, unresponsive, untrustedTransport]);

  const cardRefs = useRef(new Map<string, HTMLElement>());
  const bindCard = (deviceId: string) => (node: HTMLElement | null) => {
    if (node) cardRefs.current.set(deviceId, node);
    else cardRefs.current.delete(deviceId);
  };

  const handledFocusKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!focusDeviceId || !focusRequestKey) return;
    if (handledFocusKeyRef.current === focusRequestKey) return;
    const exists = allOthers.some((d) => d.deviceId === focusDeviceId) || standaloneById.has(focusDeviceId);
    if (!exists) return;
    if (offlineItems.some((item) => item.deviceId === focusDeviceId)) {
      setShowAllOffline(true);
    }
    setSelectedId(focusDeviceId);
    let second = 0;
    const first = window.requestAnimationFrame(() => {
      second = window.requestAnimationFrame(() => {
        const el = cardRefs.current.get(focusDeviceId);
        if (!el) return;
        handledFocusKeyRef.current = focusRequestKey;
        const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        el.scrollIntoView?.({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
      });
    });
    return () => {
      window.cancelAnimationFrame(first);
      window.cancelAnimationFrame(second);
    };
  }, [focusDeviceId, focusRequestKey, allOthers, offlineItems, standaloneById]);

  useEffect(() => {
    if (
      selectedId &&
      !allOthers.some((d) => d.deviceId === selectedId) &&
      !standaloneById.has(selectedId)
    ) {
      setSelectedId(null);
    }
  }, [selectedId, allOthers, standaloneById]);

  const instanceSuffixes = useMemo(() => deviceInstanceSuffixes(s.devices ?? []), [s.devices]);
  const instanceOf = (d: DeviceLinkDeviceView) => {
    const suffix = instanceSuffixes.get(d.deviceId);
    const development = isDevelopmentDevice(d);
    const title = cloud?.displayName?.(d) ?? deviceLabel(
      { ...d, name: deviceDisplayName(d.deviceId, d.name, suffix ? [] : s.devices ?? []) },
      t,
    );
    return { title, suffix, development, actionName: formatDeviceInstanceName(title, suffix, development) };
  };

  const handleRename = useCallback(
    async (deviceId: string) => {
      const name = editingName.trim();
      const listed = allOthers.find((d) => d.deviceId === deviceId);
      const currentName = listed?.name.trim() ?? '';
      setEditingId(null);
      if (name === currentName) return;
      if (name && listed && name === cloud?.baseName?.(listed)) return;
      await s.rename(deviceId, name || null);
    },
    [allOthers, cloud, editingName, s],
  );

  const onInboundChange = useCallback(
    async (deviceId: string, next: boolean) => {
      if (next) await s.restore(deviceId);
      else await s.revoke(deviceId);
    },
    [s],
  );

  const handlePathPreference = useCallback(
    async (deviceId: string, preference: DeviceLinkPeerPathPreference) => {
      const setPref = window.electronAPI?.deviceLink?.setPeerPathPreference;
      if (!setPref) return;
      try {
        await setPref(deviceId, preference);
      } catch {
        toast.error(t('settings.remoteControl.v2.popover.routePreferenceFailed'));
      }
    },
    [t],
  );

  const activateCard = (deviceId: string) => {
    if (presentation === 'settings') {
      setSelectedId(deviceId);
      return;
    }
    setSelectedId((prev) => (prev === deviceId ? null : deviceId));
  };

  const startRename = (d: DeviceLinkDeviceView) => {
    if (presentation === 'settings' && selectedId !== null) {
      keepFocusOnDialogClose.current = true;
      setSelectedId(null);
    }
    setEditingId(d.deviceId);
    setEditingName(cloud?.baseName?.(d) ?? d.name);
  };

  const openRemoteDesktop = (deviceId: string, name: string) => {
    void window.electronAPI
      .openRemoteDesktop({ deviceId, name })
      .catch(() => toast.error(t('remoteDesktop.connectionError')));
  };

  const openDeviceTerminal = (deviceId: string, name: string) => {
    void window.electronAPI
      .openDeviceTerminal({ deviceId, name })
      .catch(() => toast.error(t('deviceTerminal.openFailed')));
  };

  const copySshCommand = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      toast.success(t('settings.remoteControl.sshAccess.copied'));
    } catch {
      toast.error(t('settings.remoteControl.sshAccess.copyFailed'));
    }
  };

  const deviceActionState = (d: DeviceLinkDeviceView) => {
    const peerRevoked = revokedByPeer.has(d.deviceId);
    const controllable = canBeControlledPlatform(d.platform, d.app) && !peerRevoked;
    const remoteActionDisabledReason = !d.online
      ? t('settings.devices.actions.offlineReason')
      : !d.remoteControlEnabled
        ? t('settings.remoteControl.myDevices.peerControlOff')
        : !d.controlEnabled
          ? t('settings.devices.actions.controlOffReason')
          : cloud?.remoteActionsReady && !cloud.remoteActionsReady(d.deviceId)
            ? t('settings.devices.actions.notReadyReason')
            : null;
    const canRemoteDesktop =
      controllable &&
      d.online &&
      d.remoteControlEnabled &&
      d.controlEnabled &&
      (cloud ? cloud.remoteDesktopReady(d.deviceId) : true);
    const sshView = sshHosts?.hosts.get(d.deviceId) ?? null;
    const sshCommand =
      sshView?.alias && sshView.state === 'ready' && sshView.hostId !== null ? `ssh ${sshView.alias}` : null;
    return {
      canTerminal: sshCommand !== null && d.online,
      peerRevoked,
      controllable,
      remoteActionDisabledReason,
      remoteActionsReady: remoteActionDisabledReason === null,
      canRemoteDesktop,
      showUniversalActions: controllable && !(cloud?.hideUniversalActions?.(d.deviceId) ?? false),
      sshCommand,
      isManagedCloud: Boolean(cloud?.isManaged(d.deviceId)),
    };
  };

  const renderDeviceMenuItems = (
    d: DeviceLinkDeviceView,
    actionName: string,
    place: DeviceMenuPlace,
    handOffFocus: () => void,
  ) => {
    const a = deviceActionState(d);
    const isLocalViewerOpen = remoteControl.activeLocalViewerIds.has(d.deviceId);
    const activeSessions = remoteControl.activityById[d.deviceId]?.sessions ?? [];
    const offlineWolTarget =
      !d.online && !isMobilePlatform(d.platform) && !a.isManagedCloud
        ? wol.offlineTargetOf(d.deviceId)
        : null;
    const menuWakePhase = wol.wakePhaseById[d.deviceId] ?? 'idle';
    const canMenuRemoteLock =
      d.online && a.showUniversalActions && a.remoteActionsReady && a.canRemoteDesktop && !a.isManagedCloud;
    const menuPowerActions =
      d.online && a.showUniversalActions && a.remoteActionsReady && !a.isManagedCloud
        ? wol.remotePowerActionsOf(d.deviceId)
        : [];
    const groups: ReactNode[] = [];
    if (place === 'card' && d.online && a.controllable) {
      const desktopReason = a.canRemoteDesktop
        ? null
        : a.remoteActionDisabledReason ?? t('settings.devices.actions.notReadyReason');
      const updateAvailable = peerUpdateSnapshot.entries.get(d.deviceId)?.kind === 'available';
      groups.push(
        <>
          <DeviceMenuRow
            icon={Monitor}
            label={
              isLocalViewerOpen
                ? t('settings.devices.control.showRemoteWindow')
                : t('remoteDesktop.title')
            }
            disabled={!a.canRemoteDesktop}
            reason={desktopReason}
            onSelect={() => openRemoteDesktop(d.deviceId, actionName)}
          />
          {activeSessions.length > 0 && (
            <DeviceMenuRow
              icon={MonitorOff}
              danger
              label={t('settings.devices.control.disconnectAll')}
              onSelect={() => {
                handOffFocus();
                setDisconnectConfirmTarget({
                  deviceId: d.deviceId,
                  name: actionName,
                  canLock: !a.isManagedCloud,
                });
              }}
            />
          )}
          {a.canTerminal && (
            <DeviceMenuRow
              icon={SquareTerminal}
              label={t('deviceTerminal.title')}
              onSelect={() => openDeviceTerminal(d.deviceId, actionName)}
            />
          )}
          {a.showUniversalActions && (
            <>
              <DeviceMenuRow
                icon={Settings}
                label={t('settings.devices.actions.settings')}
                disabled={!a.remoteActionsReady}
                reason={a.remoteActionDisabledReason !== desktopReason ? a.remoteActionDisabledReason : null}
                onSelect={() => openDeviceSettings(d.deviceId)}
              />
              <DeviceMenuRow
                icon={ArrowUpCircle}
                label={t('settings.devices.actions.update')}
                disabled={!a.remoteActionsReady}
                trailing={
                  updateAvailable ? (
                    <span
                      aria-hidden
                      className="ml-auto size-1.5 shrink-0 rounded-full bg-[var(--status-bar-accent)]"
                    />
                  ) : null
                }
                onSelect={() => {
                  handOffFocus();
                  setUpdateDialogTarget({
                    deviceId: d.deviceId,
                    deviceName: actionName,
                    appVersion: d.appVersion,
                    platform: d.platform,
                    cloudComputerId: cloud?.hostUpdateComputerId?.(d.deviceId) ?? null,
                  });
                }}
              />
            </>
          )}
        </>,
      );
      if (canMenuRemoteLock || menuPowerActions.length > 0) {
        const menuControlBusy = remoteControl.actionBusyById[d.deviceId] === true;
        const menuPowerBusy = wol.powerBusyById[d.deviceId] === true;
        const menuLockUnsupported = remoteControl.activityById[d.deviceId]?.controlUnsupported === true;
        groups.push(
          <>
            {canMenuRemoteLock && (
              <DeviceMenuRow
                icon={Lock}
                label={t('settings.devices.control.lockButton')}
                disabled={menuControlBusy || menuLockUnsupported}
                reason={menuLockUnsupported ? t('settings.devices.wol.powerUpdateMenuHint') : null}
                onSelect={() => void remoteControl.remoteLockScreen(d.deviceId, actionName)}
              />
            )}
            {menuPowerActions.includes('sleep') && (
              <DeviceMenuRow
                icon={Moon}
                label={t('settings.devices.wol.sleepButton')}
                disabled={menuPowerBusy}
                onSelect={() => {
                  handOffFocus();
                  setPowerConfirmTarget({ deviceId: d.deviceId, name: actionName, action: 'sleep' });
                }}
              />
            )}
            {menuPowerActions.includes('restart') && (
              <DeviceMenuRow
                icon={RotateCw}
                label={t('settings.devices.wol.restartButton')}
                disabled={menuPowerBusy}
                onSelect={() => {
                  handOffFocus();
                  setPowerConfirmTarget({ deviceId: d.deviceId, name: actionName, action: 'restart' });
                }}
              />
            )}
            {menuPowerActions.includes('shutdown') && (
              <DeviceMenuRow
                icon={PowerOff}
                danger
                label={t('settings.devices.wol.shutdownButton')}
                disabled={menuPowerBusy}
                onSelect={() => {
                  handOffFocus();
                  setPowerConfirmTarget({ deviceId: d.deviceId, name: actionName, action: 'shutdown' });
                }}
              />
            )}
          </>,
        );
      }
    } else if (place === 'card' && (offlineWolTarget?.canWake || menuWakePhase !== 'idle')) {
      groups.push(
        <DeviceMenuRow
          icon={Power}
          disabled={menuWakePhase !== 'idle'}
          label={
            menuWakePhase === 'waking'
              ? t('settings.devices.wol.waking')
              : menuWakePhase === 'waiting'
                ? t('settings.devices.wol.waitingOnline')
                : t('settings.devices.wol.wakeButton')
          }
          onSelect={() => void wol.wake(d.deviceId, actionName)}
        />,
      );
    }
    const cloudItems = cloud?.menuItems?.(d, place) ?? null;
    if (cloudItems) groups.push(cloudItems);
    groups.push(
      <>
        <DeviceMenuRow
          icon={Pencil}
          label={t('settings.devices.rename')}
          onSelect={() => {
            handOffFocus();
            startRename(d);
          }}
        />
        {a.sshCommand && (
          <DeviceMenuRow
            icon={Copy}
            label={t('settings.remoteControl.sshAccess.device.copy')}
            onSelect={() => void copySshCommand(a.sshCommand!)}
          />
        )}
      </>,
    );
    if (!a.isManagedCloud) {
      groups.push(
        <DeviceMenuRow
          icon={Trash2}
          danger
          label={t('settings.devices.delete')}
          disabled={d.online || deleting}
          reason={d.online ? t('settings.devices.actions.deleteOnlineReason') : null}
          onSelect={() => {
            handOffFocus();
            requestDelete(
              { deviceId: d.deviceId, name: actionName },
              () => cardRefs.current.get(d.deviceId) ?? null,
            );
          }}
        />,
      );
    }
    return groups.map((group, index) => (
      <Fragment key={index}>
        {index > 0 && <DropdownMenuSeparator />}
        {group}
      </Fragment>
    ));
  };

  const selectedDevice = selectedId ? allOthers.find((d) => d.deviceId === selectedId) ?? null : null;
  const selectedStandalone = !selectedDevice && selectedId ? standaloneById.get(selectedId) ?? null : null;
  const drawerOpen = selectedDevice !== null || selectedStandalone !== null;
  const visibleOffline = showAllOffline
    ? offlineItems
    : offlineItems.slice(0, OFFLINE_INITIAL_LIMIT);

  const renderCard = (d: DeviceLinkDeviceView, isOnlineGroup: boolean) => {
    const node = nodeById.get(d.deviceId);
    const { title, suffix, development, actionName } = instanceOf(d);
    const controlActivity = controlActivityById.get(d.deviceId);
    const isExecuting = controlActivity === 'executing';
    const isViewing = controlActivity === 'viewing';
    const isRevoked = revokedControllers.has(d.deviceId);
    const isNew = Boolean(newlyArrivedIds?.has(d.deviceId));
    const isSelected = selectedId === d.deviceId;
    const isEditing = editingId === d.deviceId;
    const isMobile = isMobilePlatform(d.platform);
    const isManagedCloud = Boolean(cloud?.isManaged(d.deviceId));
    const cloudStatus = cloud?.status(d.deviceId) ?? null;
    const updateEntry = peerUpdateSnapshot.entries.get(d.deviceId);
    const updateAvailable =
      updateEntry?.kind === 'available' && !(cloud?.hideUniversalActions?.(d.deviceId) ?? false);
    const wolTarget = !isOnlineGroup && !isMobile && !isManagedCloud ? wol.offlineTargetOf(d.deviceId) : null;
    const wakePhase = wol.wakePhaseById[d.deviceId] ?? 'idle';
    const showOfflineWakeAction = Boolean(wolTarget?.canWake) || wakePhase !== 'idle';
    const effectiveOnline = isOnlineGroup;
    const isLocalViewerOpen = effectiveOnline && remoteControl.activeLocalViewerIds.has(d.deviceId);
    const remoteActivity = effectiveOnline ? remoteControl.activityById[d.deviceId] : undefined;
    const activeSessions = remoteActivity?.sessions ?? [];
    const activeSessionCount =
      activeSessions.length > 0 ? activeSessions.length : isLocalViewerOpen ? 1 : 0;
    const runningTasks = remoteActivity?.runningTasks ?? 0;

    const isEncrypted = node?.encrypted === true;
    const path = node?.path ?? null;

    let borderColor: string | undefined;
    if (isSelected) {
      borderColor = 'var(--focus-ring)';
    } else if (isNew) {
      borderColor = 'color-mix(in srgb, var(--status-success) 48%, var(--border-default))';
    } else if (effectiveOnline) {
      if (isRevoked || node?.attention === 'identity-untrusted' || node?.attention === 'unresponsive') {
        borderColor = 'color-mix(in srgb, var(--error-fg) 38%, var(--border-default))';
      } else if (
        isExecuting
        || isViewing
        || d.busy
        || activeSessionCount > 0
        || runningTasks > 0
        || cloudStatus?.progress
        || (!isMobile && !d.remoteControlEnabled)
      ) {
        borderColor = 'color-mix(in srgb, var(--warning-accent) 34%, var(--border-default))';
      } else {
        borderColor = 'color-mix(in srgb, var(--status-success) 32%, var(--border-default))';
      }
    }

    let stateDotColor = 'var(--remote-status-ready)';
    let stateTextClass = 'text-[var(--status-success)]';
    let StateIcon = Wifi;
    let stateLabel = t('remoteDevice.statusModal.card.connected');

    if (cloudStatus) {
      stateDotColor = cloudStatus.progress
        ? 'var(--remote-status-progress)'
        : cloudStatus.live
          ? 'var(--remote-status-ready)'
          : 'var(--remote-status-disconnected)';
      stateTextClass = cloudStatus.progress
        ? 'text-[var(--warning-accent)]'
        : cloudStatus.live
          ? 'text-[var(--status-success)]'
          : 'text-[var(--text-tertiary)]';
      stateLabel = cloudStatus.label;
    } else if (isRevoked) {
      stateDotColor = 'var(--error-fg)';
      stateTextClass = 'text-[var(--error-fg)]';
      StateIcon = Ban;
      stateLabel = t('remoteDevice.statusModal.card.revoked');
    } else if (node?.attention === 'identity-untrusted') {
      stateDotColor = 'var(--error-fg)';
      stateTextClass = 'text-[var(--error-fg)]';
      StateIcon = ShieldAlert;
      stateLabel = t('settings.remoteControl.v2.attention.identityUntrusted');
    } else if (node?.attention === 'unresponsive') {
      stateDotColor = 'var(--error-fg)';
      stateTextClass = 'text-[var(--error-fg)]';
      StateIcon = WifiOff;
      stateLabel = t('settings.remoteControl.v2.attention.unresponsive');
    } else if (isExecuting) {
      stateDotColor = 'var(--status-bar-accent)';
      stateTextClass = 'text-[var(--warning-accent)]';
      StateIcon = Activity;
      stateLabel = d.busy
        ? t('settings.devices.status.busy')
        : t('remoteDevice.statusModal.card.executingThisMac');
    } else if (!isMobile && !d.remoteControlEnabled) {
      stateDotColor = 'var(--warning-accent)';
      stateTextClass = 'text-[var(--text-tertiary)]';
      StateIcon = MonitorOff;
      stateLabel = t('remoteDevice.statusModal.card.remoteControlOff');
    } else if (d.busy) {
      stateDotColor = 'var(--status-bar-accent)';
      stateTextClass = 'text-[var(--warning-accent)]';
      StateIcon = Activity;
      stateLabel = runningTasks > 0
        ? t('settings.devices.control.runningTasksShort', { count: runningTasks })
        : t('settings.devices.status.busy');
    } else if (isViewing) {
      stateDotColor = 'var(--status-bar-accent)';
      stateTextClass = 'text-[var(--warning-accent)]';
      StateIcon = Eye;
      stateLabel = t('remoteDevice.statusModal.card.viewingThisMac');
    } else if (isLocalViewerOpen) {
      stateDotColor = 'var(--status-bar-accent)';
      stateTextClass = 'text-[var(--text-primary)]';
      StateIcon = Monitor;
      stateLabel = t('settings.devices.control.localConnectedShort');
    } else if (activeSessionCount > 0) {
      stateDotColor = 'var(--status-bar-accent)';
      stateTextClass = 'text-[var(--warning-accent)]';
      StateIcon = Monitor;
      stateLabel = t('settings.devices.control.beingControlledShort');
    } else if (runningTasks > 0) {
      stateDotColor = 'var(--status-bar-accent)';
      stateTextClass = 'text-[var(--warning-accent)]';
      StateIcon = Activity;
      stateLabel = t('settings.devices.control.runningTasksShort', { count: runningTasks });
    }

    const cardStyle: CSSProperties | undefined = borderColor ? { borderColor } : undefined;

    return (
      <div
        key={d.deviceId}
        ref={bindCard(d.deviceId)}
        data-device-id={d.deviceId}
        role="button"
        tabIndex={0}
        aria-pressed={presentation === 'modal' ? isSelected : undefined}
        aria-haspopup={presentation === 'settings' ? 'dialog' : undefined}
        onClick={() => {
          if (isEditing) return;
          activateCard(d.deviceId);
        }}
        onKeyDown={(e) => {
          if (isEditing || e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            activateCard(d.deviceId);
          }
        }}
        onContextMenu={(e) => {
          if (isEditing) return;
          e.preventDefault();
          setMenuFor(`card:${d.deviceId}`);
        }}
        style={cardStyle}
        className={cn(
          'group flex min-w-0 cursor-pointer flex-col gap-2.5 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3.5 py-3 text-left transition-colors duration-[var(--motion-fast,150ms)]',
          'hover:bg-[var(--surface-hover-soft)]',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          !isOnlineGroup && 'opacity-75 hover:opacity-100',
        )}
      >
        <div className="flex min-h-[18px] items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 text-11 font-medium text-[var(--text-secondary)]">
            {isOnlineGroup ? (
              isEncrypted && path === 'direct' ? (
                <span className="inline-flex min-w-0 items-center gap-1 text-[var(--status-success)]">
                  <ShieldCheck size={12} className="shrink-0" aria-hidden />
                  <Zap size={11} className="shrink-0" aria-hidden />
                  <span className="truncate">{t('settings.remoteControl.v2.path.direct')}</span>
                </span>
              ) : isEncrypted && path === 'relay' ? (
                <span className="inline-flex min-w-0 items-center gap-1 text-[var(--text-secondary)]">
                  <ShieldCheck size={12} className="shrink-0 text-[var(--remote-agent-net-accent)]" aria-hidden />
                  <Cloud size={11} className="shrink-0" aria-hidden />
                  <span className="truncate">{t('settings.remoteControl.v2.popover.routeRelay')}</span>
                </span>
              ) : (
                <span className="inline-flex min-w-0 items-center gap-1 text-[var(--text-secondary)]">
                  <Link2 size={12} className="shrink-0" aria-hidden />
                  <span className="truncate">Device Link</span>
                </span>
              )
            ) : (
              <span className="inline-flex min-w-0 items-center gap-1 text-[var(--text-tertiary)]">
                {peerLinks.relayProtocol === 'agent-net' ? (
                  <>
                    <ShieldCheck size={12} className="shrink-0 text-[var(--remote-agent-net-accent)]" aria-hidden />
                    <span className="truncate">E2EE</span>
                  </>
                ) : (
                  <>
                    <Link2 size={12} className="shrink-0" aria-hidden />
                    <span className="truncate">Device Link</span>
                  </>
                )}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {updateAvailable ? (
              <Tip text={t('settings.devices.actions.update')} side="top">
                <span
                  aria-label={t('settings.devices.actions.update')}
                  className="h-2 w-2 shrink-0 rounded-full bg-[var(--status-bar-accent)]"
                />
              </Tip>
            ) : null}
            {effectiveOnline && activeSessionCount > 0 ? (
              <Tip
                text={
                  isLocalViewerOpen
                    ? t('settings.devices.control.localConnectedShort')
                    : t('settings.devices.control.controlledCount', { count: activeSessionCount })
                }
                side="top"
              >
                <span
                  data-testid={`device-card-controlled-badge-${d.deviceId}`}
                  className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 font-medium tabular-nums text-[var(--text-primary)]"
                >
                  <Monitor size={10} className="shrink-0" aria-hidden />
                  <span>{activeSessionCount}</span>
                </span>
              </Tip>
            ) : null}
            {isNew ? (
              <span
                className="rounded-full px-1.5 py-0.5 text-10 font-medium text-[var(--status-success)]"
                style={{ backgroundColor: 'color-mix(in srgb, var(--status-success) 14%, transparent)' }}
              >
                {t('remoteDevice.statusModal.card.newBadge')}
              </span>
            ) : effectiveOnline && isExecuting && d.busy ? (
              <span className="rounded-full bg-[var(--warning-bg-soft)] px-1.5 py-0.5 text-10 font-medium text-[var(--warning-accent)]">
                {t('remoteDevice.statusModal.card.executingBadge')}
              </span>
            ) : effectiveOnline && isViewing && d.busy ? (
              <span className="rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 font-medium text-[var(--text-secondary)]">
                {t('remoteDevice.statusModal.card.viewingBadge')}
              </span>
            ) : null}

            {!isEditing && (
              <DeviceActionsMenu
                label={t('settings.devices.actions.menuAria', { name: actionName })}
                open={menuFor === `card:${d.deviceId}`}
                onOpenChange={(next) => setMenuFor(next ? `card:${d.deviceId}` : null)}
              >
                {(handOffFocus) => renderDeviceMenuItems(d, actionName, 'card', handOffFocus)}
              </DeviceActionsMenu>
            )}
          </div>
        </div>

        <div className="flex min-h-[24px] min-w-0 items-center gap-2">
          <span className="flex h-[17px] w-[17px] shrink-0 items-center justify-center text-[var(--text-primary)]">
            <DeviceIcon
              deviceId={d.deviceId}
              platform={d.platform}
              isMobile={isMobile}
              isCloudHost={isManagedCloud}
              modelLabel={d.deviceInfo?.modelLabel}
              osVersion={d.deviceInfo?.osVersion}
              name={title}
              app={d.app}
              size={17}
            />
          </span>
          {isEditing ? (
            <div
              className="flex min-w-0 flex-1 items-center gap-1"
              onClick={(e) => e.stopPropagation()}
            >
              <input
                data-setting-id={remoteControlSettings.devices.id}
                value={editingName}
                autoFocus
                maxLength={64}
                onChange={(e) => setEditingName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) void handleRename(d.deviceId);
                  if (e.key === 'Escape') setEditingId(null);
                }}
                className="min-w-0 flex-1 rounded-full border border-[var(--focus-ring)] bg-[var(--surface)] px-1.5 py-0.5 text-13 font-medium text-[var(--settings-input-text)] focus-visible:outline-none"
              />
              <button
                type="button"
                aria-label={t('settings.devices.renameConfirm')}
                onClick={() => void handleRename(d.deviceId)}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <Check size={13} />
              </button>
              <button
                type="button"
                aria-label={t('settings.devices.renameCancel')}
                onClick={() => setEditingId(null)}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <X size={13} />
              </button>
            </div>
          ) : (
            <DeviceInstanceLabel
              name={title}
              suffix={suffix}
              development={development}
              className="flex-1 text-14 font-medium leading-[1.35] text-[var(--text-primary)]"
            />
          )}
        </div>

        <div className="flex items-center justify-between gap-2 text-11 tabular-nums">
          {isOnlineGroup ? (
            <>
              <span className={cn('inline-flex min-w-0 items-center gap-1.5', stateTextClass)}>
                {cloudStatus?.pending || cloudStatus?.progress ? (
                  <Spinner size={10} className="shrink-0" />
                ) : (
                  <span
                    className={cn('h-1.5 w-1.5 shrink-0 rounded-full', isExecuting && 'session-status-breathing')}
                    style={{ backgroundColor: stateDotColor }}
                    aria-hidden
                  />
                )}
                {!cloudStatus && <StateIcon size={11} className="shrink-0" aria-hidden />}
                <span className="truncate">{stateLabel}</span>
              </span>
              {d.online ? (
                <span className="inline-flex shrink-0 items-center gap-1.5 text-[var(--text-secondary)]">
                  <SignalMeter rttMs={node?.rttMs ?? null} online />
                  {node?.rttMs != null ? <span>{formatRtt(node.rttMs, t)}</span> : null}
                </span>
              ) : d.appVersion?.trim() ? (
                <span className="shrink-0 text-11 tabular-nums text-[var(--text-tertiary)]">
                  {d.appVersion.trim().startsWith('v') ? d.appVersion.trim() : `v${d.appVersion.trim()}`}
                </span>
              ) : null}
            </>
          ) : (
            <>
              <span className="inline-flex min-w-0 items-center gap-1.5 text-[var(--text-tertiary)]">
                <WifiOff size={11} className="shrink-0" aria-hidden />
                <span className="truncate">
                  {cloudStatus?.label ?? relativeTime(d.lastSeenAt, t)}
                </span>
              </span>
              {showOfflineWakeAction ? (
                <button
                  type="button"
                  data-testid={`device-card-wol-wake-${d.deviceId}`}
                  disabled={wakePhase !== 'idle'}
                  aria-label={t('settings.devices.wol.wakeAria', { name: actionName })}
                  onClick={(e) => {
                    e.stopPropagation();
                    void wol.wake(d.deviceId, actionName);
                  }}
                  className={cn(
                    'inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-[var(--border-default)] bg-[var(--surface-chip)] px-2 text-11 font-medium text-[var(--text-primary)] transition-colors',
                    'hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                    'disabled:cursor-default disabled:opacity-75',
                  )}
                >
                  {wakePhase === 'idle' ? (
                    <Power size={11} className="shrink-0" aria-hidden />
                  ) : (
                    <Spinner size={10} className="shrink-0" />
                  )}
                  <span>
                    {wakePhase === 'waking'
                      ? t('settings.devices.wol.waking')
                      : wakePhase === 'waiting'
                        ? t('settings.devices.wol.waitingOnline')
                        : t('settings.devices.wol.wakeButton')}
                  </span>
                </button>
              ) : d.appVersion?.trim() ? (
                <span className="shrink-0 text-11 tabular-nums text-[var(--text-tertiary)]">
                  {d.appVersion.trim().startsWith('v') ? d.appVersion.trim() : `v${d.appVersion.trim()}`}
                </span>
              ) : null}
            </>
          )}
        </div>
      </div>
    );
  };

  const renderStandaloneCard = (card: MyDevicesStandaloneCloudCard, isOnlineGroup: boolean) => {
    const isSelected = selectedId === card.deviceId;
    const borderColor = isSelected
      ? 'var(--focus-ring)'
      : card.progress
        ? 'color-mix(in srgb, var(--warning-accent) 34%, var(--border-default))'
        : isOnlineGroup
          ? 'color-mix(in srgb, var(--status-success) 32%, var(--border-default))'
          : undefined;
    const dotColor = card.progress
      ? 'var(--remote-status-progress)'
      : card.live
        ? 'var(--remote-status-ready)'
        : 'var(--remote-status-disconnected)';
    const menuRows = card.menuItems?.('card') || null;

    return (
      <div
        key={card.deviceId}
        ref={bindCard(card.deviceId)}
        data-device-id={card.deviceId}
        role="button"
        tabIndex={0}
        aria-pressed={presentation === 'modal' ? isSelected : undefined}
        aria-haspopup={presentation === 'settings' ? 'dialog' : undefined}
        onClick={() => activateCard(card.deviceId)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            activateCard(card.deviceId);
          }
        }}
        onContextMenu={(e) => {
          if (!menuRows) return;
          e.preventDefault();
          setMenuFor(`card:${card.deviceId}`);
        }}
        style={borderColor ? { borderColor } : undefined}
        className={cn(
          'group flex min-w-0 cursor-pointer flex-col gap-2.5 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3.5 py-3 text-left transition-colors duration-[var(--motion-fast,150ms)]',
          'hover:bg-[var(--surface-hover-soft)]',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          !isOnlineGroup && 'opacity-75 hover:opacity-100',
        )}
      >
        <div className="flex min-h-[18px] items-center justify-between gap-2">
          <span className="inline-flex min-w-0 items-center gap-1 text-11 font-medium text-[var(--text-tertiary)]">
            <Cloud size={12} className="shrink-0" aria-hidden />
            <span className="truncate">{t('cloudComputer.badge')}</span>
          </span>
          {menuRows ? (
            <DeviceActionsMenu
              label={t('settings.devices.actions.menuAria', { name: card.name })}
              open={menuFor === `card:${card.deviceId}`}
              onOpenChange={(next) => setMenuFor(next ? `card:${card.deviceId}` : null)}
            >
              {() => menuRows}
            </DeviceActionsMenu>
          ) : null}
        </div>

        <div className="flex min-h-[24px] min-w-0 items-center gap-2">
          <span className="flex h-[17px] w-[17px] shrink-0 items-center justify-center text-[var(--text-primary)]">
            <DeviceIcon deviceId={card.deviceId} isCloudHost size={17} />
          </span>
          <span
            className="min-w-0 flex-1 truncate text-14 font-medium leading-[1.35] text-[var(--text-primary)]"
            title={card.name}
          >
            {card.name}
          </span>
        </div>

        <div className="flex items-center justify-between gap-2 text-11 tabular-nums">
          <span
            className={cn(
              'inline-flex min-w-0 items-center gap-1.5',
              card.progress
                ? 'text-[var(--warning-accent)]'
                : card.live
                  ? 'text-[var(--status-success)]'
                  : 'text-[var(--text-tertiary)]',
            )}
          >
            {card.progress ? (
              <Spinner size={10} className="shrink-0" />
            ) : (
              <span
                className="h-1.5 w-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: dotColor }}
                aria-hidden
              />
            )}
            <span className="truncate">{card.statusLabel}</span>
          </span>
          {card.specsMeta ? (
            <span className="truncate text-[var(--text-tertiary)]">{card.specsMeta}</span>
          ) : null}
        </div>
      </div>
    );
  };

  const renderDetailPanel = (d: DeviceLinkDeviceView) => {
    const node = nodeById.get(d.deviceId);
    const { title, suffix, development, actionName } = instanceOf(d);
    const isMobile = isMobilePlatform(d.platform);
    const peerRevoked = revokedByPeer.has(d.deviceId);
    const control = controlToggleState(d);
    const inbound = inboundToggleState(s.enabled, revokedControllers.has(d.deviceId));
    const controlActivity = controlActivityById.get(d.deviceId);
    const isExecuting = controlActivity === 'executing';
    const isViewing = controlActivity === 'viewing';
    const cloudStatus = cloud?.status(d.deviceId) ?? null;
    const sshView = sshHosts?.hosts.get(d.deviceId) ?? null;
    const controlReason =
      control.reason === 'peer-off' ? t('settings.remoteControl.myDevices.peerControlOff') : null;

    const isManagedCloud = Boolean(cloud?.isManaged(d.deviceId));
    const cloudSpecsMeta = cloud?.subtitleMeta?.(d.deviceId) ?? null;
    const cloudBadge = cloud?.titleBadge?.(d.deviceId) ?? null;
    const systemValue = [
      platformLabel(d.platform),
      d.appVersion?.trim() ? `${appLabel(d.app, t)} ${d.appVersion.trim()}` : null,
    ]
      .filter(Boolean)
      .join(' · ');
    const specsValue =
      cloudSpecsMeta ||
      [hardwareLabel(d.deviceInfo), memoryLabel(d.deviceInfo?.memoryGb)].filter(Boolean).join(' · ') ||
      null;
    const headerSub = d.appVersion?.trim()
      ? `${appLabel(d.app, t)} ${d.appVersion.trim()}`
      : platformLabel(d.platform);

    const protocolText = node ? protocolLabel(node, t) : null;
    const selfLeg = linkTransportLabel(peerLinks.relayTransport, t);
    const peerLeg = node ? peerTransportLabel(node, t) : null;
    const transportDetail =
      node?.path === 'relay' && node.encrypted === true && node.transport !== 'webrtc'
        ? [
            selfLeg ? t('settings.remoteControl.v2.popover.relayLegSelf', { transport: selfLeg }) : null,
            peerLeg ? t('settings.remoteControl.v2.popover.relayLegPeer', { transport: peerLeg }) : null,
          ]
            .filter(Boolean)
            .join(' · ')
        : peerLeg;
    const connectionValue = !d.online
      ? t('settings.remoteControl.v2.path.offline')
      : [
          protocolText ?? t('settings.remoteControl.v2.protocol.deviceLink'),
          node?.path === 'direct'
            ? t('settings.remoteControl.v2.path.direct')
            : node?.path === 'relay'
              ? t('settings.remoteControl.v2.path.relay', { name: relayName })
              : null,
          transportDetail,
        ]
          .filter(Boolean)
          .join(' · ');

    const statusValue = !d.online
      ? t('settings.devices.lastSeen', { time: relativeTime(d.lastSeenAt, t) })
      : cloudStatus?.label ??
        (revokedControllers.has(d.deviceId)
          ? t('remoteDevice.statusModal.card.revoked')
          : node?.attention === 'identity-untrusted'
            ? t('settings.remoteControl.v2.attention.identityUntrusted')
            : isExecuting
              ? t('remoteDevice.statusModal.drawer.executingThisMac')
              : isViewing
                ? t('remoteDevice.statusModal.drawer.viewingThisMac')
                : d.busy
                  ? t('settings.devices.status.busy')
                  : !isMobile && !d.remoteControlEnabled
                    ? t('settings.remoteControl.myDevices.peerControlOff')
                    : t('settings.devices.status.online'));

    const { canRemoteDesktop, canTerminal, showUniversalActions, remoteActionsReady, remoteActionDisabledReason } =
      deviceActionState(d);
    const updateEntry = peerUpdateSnapshot.entries.get(d.deviceId);
    const updateAvailable = updateEntry?.kind === 'available';
    const drawerWolTarget = !d.online && !isMobile && !isManagedCloud ? wol.offlineTargetOf(d.deviceId) : null;
    const drawerWakePhase = wol.wakePhaseById[d.deviceId] ?? 'idle';
    const canDrawerWake = Boolean(drawerWolTarget?.canWake) || drawerWakePhase !== 'idle';
    const drawerPowerActions =
      d.online && showUniversalActions && remoteActionsReady && !isManagedCloud
        ? wol.remotePowerActionsOf(d.deviceId)
        : [];
    const drawerPowerUnavailableReason =
      d.online && showUniversalActions && remoteActionsReady && !isManagedCloud && drawerPowerActions.length === 0
        ? wol.remotePowerUnavailableReasonOf(d.deviceId)
        : null;
    const powerBusy = wol.powerBusyById[d.deviceId] === true;
    const isDrawerLocalViewerOpen = d.online && remoteControl.activeLocalViewerIds.has(d.deviceId);
    const drawerRemoteActivity = d.online ? remoteControl.activityById[d.deviceId] : undefined;
    const drawerActiveSessions = drawerRemoteActivity?.sessions ?? [];
    const drawerRunningTasks = drawerRemoteActivity?.runningTasks ?? 0;
    const controlBusy = remoteControl.actionBusyById[d.deviceId] === true;
    const isDrawerLockUnsupported = drawerRemoteActivity?.controlUnsupported === true;
    const canDrawerRemoteLock =
      d.online && showUniversalActions && remoteActionsReady && canRemoteDesktop && !isManagedCloud;
    const showDrawerControlBanner =
      d.online && (isDrawerLocalViewerOpen || drawerActiveSessions.length > 0 || drawerRunningTasks > 0);
    const resolvePeerLabel = (peerId: string) =>
      peerId === selfDeviceId
        ? t('settings.devices.thisDevice')
        : (deviceNameById.get(peerId) ?? peerId.slice(0, 8));
    const drawerControlSummary =
      isDrawerLocalViewerOpen
      && (drawerActiveSessions.length === 0
        || (drawerActiveSessions.length === 1 && drawerActiveSessions[0]!.peerDeviceId === selfDeviceId))
        ? t('settings.devices.control.controlledByThisDevice')
        : drawerActiveSessions.length === 1
          ? t(
              drawerActiveSessions[0]!.controlling
                ? 'settings.devices.control.controlledByPeer'
                : 'settings.devices.control.viewedByPeer',
              { name: resolvePeerLabel(drawerActiveSessions[0]!.peerDeviceId) },
            )
          : t('settings.devices.control.controlledByMultiple', {
              count: Math.max(drawerActiveSessions.length, isDrawerLocalViewerOpen ? 1 : 0),
            });

    const showRouteChoice =
      Boolean(node) &&
      d.online &&
      node?.encrypted === true &&
      (node.directRttMs !== undefined || node.relayRttMs !== undefined || node.pathPreference !== undefined);
    const hasDrawerPowerMenu = canDrawerRemoteLock || drawerPowerActions.length > 0;
    const drawerPowerMenuDisabled = powerBusy || controlBusy;
    const drawerPowerMenuSpinning = powerBusy || controlBusy;
    const drawerPadX = presentation === 'modal' ? 'px-4' : 'px-5';
    const hasDrawerFooter = canRemoteDesktop || canTerminal || (!d.online && canDrawerWake);

    return (
      <aside
        aria-label={t('remoteDevice.statusModal.drawer.ariaLabel', { name: actionName })}
        className={cn(
          'flex flex-col overflow-hidden bg-[var(--surface-elevated)]',
          presentation === 'modal'
            ? 'w-[316px] shrink-0 border-l border-[var(--border-default)]'
            : 'min-h-0 flex-1',
        )}
      >
        <div
          className={cn(
            'flex shrink-0 items-start justify-between gap-2 pb-2.5',
            presentation === 'modal' ? 'px-4 pt-3.5' : 'px-5 pt-4',
          )}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <Tip text={t('remoteDevice.iconEditor.edit')} side="bottom">
              <button
                type="button"
                data-testid="device-icon-edit-button"
                aria-label={t('remoteDevice.iconEditor.edit')}
                onClick={() =>
                  setIconEditorTarget({
                    deviceId: d.deviceId,
                    name: title,
                    platform: d.platform,
                    isMobile,
                    isCloudHost: isManagedCloud,
                    modelLabel: d.deviceInfo?.modelLabel,
                    osVersion: d.deviceInfo?.osVersion,
                    app: d.app,
                  })
                }
                className="group/icon relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-chip)] text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <DeviceIcon
                  deviceId={d.deviceId}
                  platform={d.platform}
                  isMobile={isMobile}
                  isCloudHost={isManagedCloud}
                  modelLabel={d.deviceInfo?.modelLabel}
                  osVersion={d.deviceInfo?.osVersion}
                  name={title}
                  app={d.app}
                  size={18}
                />
                <span
                  aria-hidden
                  className="absolute -bottom-1 -right-1 flex h-4 w-4 items-center justify-center rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--text-secondary)] transition-colors group-hover/icon:border-[var(--text-tertiary)] group-hover/icon:text-[var(--text-primary)]"
                >
                  <Pencil size={9} />
                </span>
              </button>
            </Tip>
            <div className="min-w-0">
              <div className="flex min-w-0 items-center gap-1.5">
                <DeviceInstanceLabel
                  name={title}
                  suffix={suffix}
                  development={development}
                  className="text-14 font-medium text-[var(--text-primary)]"
                />
                {cloudBadge}
              </div>
              {headerSub ? (
                <div className="mt-0.5 truncate text-11 text-[var(--text-tertiary)]">
                  {headerSub}
                </div>
              ) : null}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {cloud?.menuItems?.(d, 'details') ? null : cloud?.headerActions?.(d)}
            <DeviceActionsMenu
              size="header"
              label={t('settings.devices.actions.menuAria', { name: actionName })}
              open={menuFor === `drawer:${d.deviceId}`}
              onOpenChange={(next) => setMenuFor(next ? `drawer:${d.deviceId}` : null)}
            >
              {(handOffFocus) => renderDeviceMenuItems(d, actionName, 'details', handOffFocus)}
            </DeviceActionsMenu>
            <button
              type="button"
              aria-label={t('remoteDevice.statusModal.drawer.close')}
              onClick={() => setSelectedId(null)}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            >
              <X size={15} aria-hidden />
            </button>
          </div>
        </div>

        <div
          className={cn(
            'flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain pb-3',
            drawerPadX,
          )}
        >
          {showDrawerControlBanner && (
            <div
              data-testid={`device-drawer-control-banner-${d.deviceId}`}
              className="flex flex-col divide-y divide-[var(--border-default)] rounded-lg border border-[var(--border-default)] bg-[var(--surface)]"
            >
              {(isDrawerLocalViewerOpen || drawerActiveSessions.length > 0) && (
                <div className="flex flex-col gap-2 px-3 py-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <Monitor
                        size={14}
                        className="shrink-0 text-[var(--warning-accent)]"
                        aria-hidden
                      />
                      <div className="min-w-0 break-words text-12 font-medium leading-[1.4] text-[var(--text-primary)]">
                        {drawerControlSummary}
                      </div>
                    </div>
                    {drawerActiveSessions.length > 0 && (
                      <Button
                        data-testid={`device-drawer-force-disconnect-${d.deviceId}`}
                        variant="secondary"
                        tone="danger"
                        size="xs"
                        compact
                        type="button"
                        disabled={controlBusy}
                        className="shrink-0 px-2 text-12 font-medium"
                        onClick={() =>
                          setDisconnectConfirmTarget({
                            deviceId: d.deviceId,
                            name: actionName,
                            canLock: !isManagedCloud,
                          })
                        }
                      >
                        {controlBusy ? <Spinner size={11} className="shrink-0" /> : null}
                        {drawerActiveSessions.length > 1
                          ? t('settings.devices.control.disconnectAllShort')
                          : t('settings.devices.control.disconnectOne')}
                      </Button>
                    )}
                  </div>
                  {drawerActiveSessions.length > 1 && (
                    <div className="flex flex-col gap-1 border-t border-[var(--border-default)] pt-2">
                      {drawerActiveSessions.map((session) => {
                        const peerLabel = resolvePeerLabel(session.peerDeviceId);
                        return (
                          <div
                            key={`${session.peerDeviceId}:${session.kind}`}
                            className="flex items-center justify-between gap-2 text-11"
                          >
                            <div className="min-w-0 truncate text-[var(--text-primary)]">
                              <span className="font-medium">{peerLabel}</span>
                              <span className="ml-1.5 text-[var(--text-tertiary)]">
                                {session.controlling
                                  ? t('remoteDesktop.controlling')
                                  : t('remoteDesktop.viewOnly')}
                              </span>
                            </div>
                            <Button
                              variant="secondary"
                              tone="danger"
                              size="xxs"
                              compact
                              type="button"
                              disabled={controlBusy}
                              className="shrink-0 px-1.5 text-11"
                              onClick={() =>
                                setDisconnectConfirmTarget({
                                  deviceId: d.deviceId,
                                  name: actionName,
                                  peerDeviceId: session.peerDeviceId,
                                  peerName: peerLabel,
                                  canLock: !isManagedCloud,
                                })
                              }
                            >
                              {t('settings.devices.control.disconnectOne')}
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
              {drawerRunningTasks > 0 && (
                <div
                  data-testid={`device-drawer-running-tasks-${d.deviceId}`}
                  className="flex items-center gap-2 px-3 py-2 text-12 text-[var(--text-secondary)]"
                >
                  <Activity size={13} className="shrink-0 text-[var(--warning-accent)]" aria-hidden />
                  <span className="tabular-nums">
                    {t('settings.devices.control.runningTasksBanner', { count: drawerRunningTasks })}
                  </span>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-col gap-1.5 border-y border-[var(--border-default)] py-2.5">
            <DetailRow label={t('remoteDevice.statusModal.drawer.status')} value={statusValue} />
            <DetailRow label={t('settings.remoteControl.v2.popover.protocol')} value={connectionValue} />
            <DetailRow
              label={t('settings.remoteControl.v2.popover.latency')}
              value={d.online && node?.rttMs != null ? formatRtt(node.rttMs, t) : '—'}
            />
            {systemValue ? (
              <DetailRow label={t('cloudComputer.details.systemLabel')} value={systemValue} />
            ) : null}
            {specsValue ? (
              <DetailRow label={t('cloudComputer.details.specsLabel')} value={specsValue} />
            ) : null}
          </div>

          {node?.attention === 'identity-untrusted' ? (
            <p className="rounded-lg border border-[color-mix(in_srgb,var(--error-fg)_28%,var(--border-default))] bg-[var(--surface-chip)] px-3 py-2 text-12 leading-[1.5] text-[var(--error-fg)]">
              {t('settings.remoteControl.myDevices.identityUntrustedHint')}
            </p>
          ) : null}

          {cloud?.extras(d) ?? null}

          {showUniversalActions && (
            <div className={cn('grid gap-1.5', hasDrawerPowerMenu ? 'grid-cols-3' : 'grid-cols-2')}>
              <Tip
                text={
                  remoteActionDisabledReason
                    ? `${t('settings.devices.actions.settings')} · ${remoteActionDisabledReason}`
                    : t('settings.devices.actions.settings')
                }
              >
                <button
                  data-settings-search-action="Open remote settings for this device"
                  type="button"
                  disabled={!remoteActionsReady}
                  aria-label={t('settings.devices.actions.settingsAria', { name: actionName })}
                  onClick={() => openDeviceSettings(d.deviceId)}
                  className={DRAWER_ACTION_TILE_CLASS}
                >
                  <Settings size={13} className="shrink-0 text-[var(--text-secondary)]" aria-hidden />
                  <span className="truncate">{t('settings.devices.actions.settingsShort')}</span>
                </button>
              </Tip>
              <Tip
                text={
                  remoteActionDisabledReason
                    ? `${t('settings.devices.actions.update')} · ${remoteActionDisabledReason}`
                    : t('settings.devices.actions.update')
                }
              >
                <button
                  data-settings-search-action="Check and manage updates for this device"
                  type="button"
                  disabled={!remoteActionsReady}
                  aria-label={t('settings.devices.actions.updateAria', { name: actionName })}
                  onClick={() =>
                    setUpdateDialogTarget({
                      deviceId: d.deviceId,
                      deviceName: actionName,
                      appVersion: d.appVersion,
                      platform: d.platform,
                      cloudComputerId: cloud?.hostUpdateComputerId?.(d.deviceId) ?? null,
                    })
                  }
                  className={DRAWER_ACTION_TILE_CLASS}
                >
                  <span className="relative inline-flex shrink-0 text-[var(--text-secondary)]">
                    <ArrowUpCircle size={13} aria-hidden />
                    {updateAvailable && (
                      <span
                        aria-hidden
                        className="absolute -right-[2px] -top-[2px] size-1.5 rounded-full bg-[var(--status-bar-accent)]"
                      />
                    )}
                  </span>
                  <span className="truncate">{t('settings.devices.actions.update')}</span>
                </button>
              </Tip>
              {hasDrawerPowerMenu && (
                <DrawerPowerMenu
                  key={d.deviceId}
                  deviceId={d.deviceId}
                  label={t('settings.devices.actions.power')}
                  ariaLabel={t('settings.devices.actions.powerAria', { name: actionName })}
                  busy={drawerPowerMenuSpinning}
                  disabled={drawerPowerMenuDisabled}
                  onOpen={() => {
                    if (d.online && drawerPowerActions.length === 0) wol.refreshIfStale();
                  }}
                >
                  {(handOffFocus) => (
                    <>
                      {canDrawerRemoteLock && (
                        <DropdownMenuItem
                          data-testid={`device-drawer-remote-lock-${d.deviceId}`}
                          disabled={controlBusy || isDrawerLockUnsupported}
                          onSelect={() => void remoteControl.remoteLockScreen(d.deviceId, actionName)}
                        >
                          <Lock size={14} className="mr-2.5 shrink-0" aria-hidden />
                          {isDrawerLockUnsupported ? (
                            <span className="flex min-w-0 flex-col">
                              {t('settings.devices.control.lockButton')}
                              <span className="text-11 leading-[1.4] text-[var(--text-tertiary)]">
                                {t('settings.devices.wol.powerUpdateMenuHint')}
                              </span>
                            </span>
                          ) : (
                            t('settings.devices.control.lockButton')
                          )}
                        </DropdownMenuItem>
                      )}
                      {canDrawerRemoteLock && (drawerPowerActions.length > 0 || Boolean(drawerPowerUnavailableReason)) && (
                        <DropdownMenuSeparator />
                      )}
                      {drawerPowerActions.includes('sleep') && (
                        <DropdownMenuItem
                          data-testid={`device-drawer-wol-sleep-${d.deviceId}`}
                          disabled={powerBusy}
                          onSelect={() => {
                            handOffFocus();
                            setPowerConfirmTarget({
                              deviceId: d.deviceId,
                              name: actionName,
                              action: 'sleep',
                            });
                          }}
                        >
                          <Moon size={14} className="mr-2.5 shrink-0" aria-hidden />
                          {t('settings.devices.wol.sleepButton')}
                        </DropdownMenuItem>
                      )}
                      {drawerPowerActions.includes('restart') && (
                        <DropdownMenuItem
                          data-testid={`device-drawer-wol-restart-${d.deviceId}`}
                          disabled={powerBusy}
                          onSelect={() => {
                            handOffFocus();
                            setPowerConfirmTarget({
                              deviceId: d.deviceId,
                              name: actionName,
                              action: 'restart',
                            });
                          }}
                        >
                          <RotateCw size={14} className="mr-2.5 shrink-0" aria-hidden />
                          {t('settings.devices.wol.restartButton')}
                        </DropdownMenuItem>
                      )}
                      {drawerPowerActions.includes('shutdown') && (
                        <DropdownMenuItem
                          variant="danger"
                          data-testid={`device-drawer-wol-shutdown-${d.deviceId}`}
                          disabled={powerBusy}
                          onSelect={() => {
                            handOffFocus();
                            setPowerConfirmTarget({
                              deviceId: d.deviceId,
                              name: actionName,
                              action: 'shutdown',
                            });
                          }}
                        >
                          <PowerOff size={14} className="mr-2.5 shrink-0" aria-hidden />
                          {t('settings.devices.wol.shutdownButton')}
                        </DropdownMenuItem>
                      )}
                      {drawerPowerUnavailableReason && (
                        <div
                          data-testid={`device-drawer-power-hint-${d.deviceId}`}
                          className="max-w-[216px] select-none px-2.5 py-1.5"
                        >
                          <div className="text-11 font-medium leading-[1.4] text-[var(--text-secondary)]">
                            {t(
                              drawerPowerUnavailableReason === 'update-required'
                                ? 'settings.devices.wol.powerUpdateMenuTitle'
                                : 'settings.devices.wol.powerOffMenuTitle',
                            )}
                          </div>
                          <div className="mt-0.5 text-11 leading-[1.4] text-[var(--text-tertiary)]">
                            {t(
                              drawerPowerUnavailableReason === 'update-required'
                                ? 'settings.devices.wol.powerUpdateMenuHint'
                                : 'settings.devices.wol.powerOffMenuHint',
                            )}
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </DrawerPowerMenu>
              )}
            </div>
          )}
          {!canDrawerWake && drawerWolTarget?.proxyUpdateRequired && (
            <p className="text-11 leading-[1.45] text-[var(--text-tertiary)]">
              {t('settings.devices.wol.proxyUpdateRequired')}
            </p>
          )}

          <div className="flex flex-col gap-2">
            <div className="text-12 font-medium text-[var(--text-secondary)]">
              {t('remoteDevice.statusModal.drawer.permissions')}
            </div>
            <div className="grid grid-cols-[max-content_minmax(0,1fr)] items-start gap-x-4 gap-y-2">
              {canBeControlledPlatform(d.platform, d.app) && !peerRevoked && (
                <AccessRow label={t('settings.remoteControl.myDevices.iCan')} reason={controlReason}>
                  <AccessPill
                    label={t('settings.remoteControl.myDevices.controlIt')}
                    ariaLabel={t('settings.remoteControl.deviceControlToggleAria', { name: actionName })}
                    pressed={control.checked}
                    onToggle={(v) => void s.setDeviceControlEnabled(d.deviceId, v)}
                  />
                </AccessRow>
              )}
              <AccessRow
                label={t('settings.remoteControl.myDevices.itCan')}
                reason={inbound.disabled ? t('settings.remoteControl.myDevices.masterOffHint') : null}
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <AccessPill
                    label={t('settings.remoteControl.myDevices.controlThisDevice')}
                    ariaLabel={t('settings.remoteControl.myDevices.allowInboundAria', { name: actionName })}
                    pressed={inbound.checked}
                    disabled={inbound.disabled}
                    onToggle={(v) => void onInboundChange(d.deviceId, v)}
                  />
                  {!isMobile && !isManagedCloud && (
                    <AccessPill
                      label={t('settings.devices.wol.trustedProxy')}
                      ariaLabel={t('settings.devices.wol.trustedProxyAria', { name: actionName })}
                      pressed={wol.trustedProxyIds.has(d.deviceId)}
                      disabled={inbound.disabled || !inbound.checked}
                      onToggle={(v) => void wol.setTrustedProxy(d.deviceId, v)}
                    />
                  )}
                </div>
              </AccessRow>
              {sshView && sshHosts && (
                <AccessRow label={t('settings.remoteControl.sshAccess.device.rowName')}>
                  <SshDeviceHostRow view={sshView} name={actionName} onRestore={sshHosts.restore} />
                </AccessRow>
              )}
            </div>
          </div>

          {showRouteChoice && node ? (
            <RouteChoicePanel
              activePath={node.path}
              directRttMs={node.directRttMs ?? null}
              relayRttMs={node.relayRttMs ?? null}
              relayName={relayName}
              value={node.pathPreference ?? 'auto'}
              onValueChange={(next) => void handlePathPreference(d.deviceId, next)}
            />
          ) : null}

          {cloud?.footer?.(d) ?? null}
        </div>

        {hasDrawerFooter && (
          <div
            className={cn(
              'flex shrink-0 items-center gap-2 border-t border-[var(--border-default)] bg-[var(--surface-elevated)] py-3',
              drawerPadX,
            )}
          >
            {canRemoteDesktop && (
              <Button
                data-testid={
                  isDrawerLocalViewerOpen
                    ? `device-drawer-show-remote-desktop-${d.deviceId}`
                    : `device-drawer-open-remote-desktop-${d.deviceId}`
                }
                variant="primary"
                size="md"
                compact
                type="button"
                className="flex-1"
                onClick={() => openRemoteDesktop(d.deviceId, actionName)}
              >
                <Monitor size={14} aria-hidden />
                {isDrawerLocalViewerOpen
                  ? t('settings.devices.control.showRemoteWindow')
                  : t('remoteDesktop.title')}
              </Button>
            )}
            {!d.online && canDrawerWake && (
              <Button
                data-testid={`device-drawer-wol-wake-${d.deviceId}`}
                variant="primary"
                size="md"
                compact
                type="button"
                className="flex-1"
                disabled={drawerWakePhase !== 'idle'}
                aria-label={t('settings.devices.wol.wakeAria', { name: actionName })}
                onClick={() => void wol.wake(d.deviceId, actionName)}
              >
                {drawerWakePhase === 'idle' ? (
                  <Power size={14} aria-hidden />
                ) : (
                  <Spinner size={12} className="shrink-0" />
                )}
                {drawerWakePhase === 'waking'
                  ? t('settings.devices.wol.waking')
                  : drawerWakePhase === 'waiting'
                    ? t('settings.devices.wol.waitingOnline')
                    : t('settings.devices.wol.wakeButton')}
              </Button>
            )}
            {canTerminal && (
              <Button
                variant={canRemoteDesktop ? 'secondary' : 'primary'}
                size="md"
                compact
                type="button"
                className={canRemoteDesktop ? 'shrink-0' : 'flex-1'}
                onClick={() => openDeviceTerminal(d.deviceId, actionName)}
              >
                <SquareTerminal size={14} aria-hidden />
                {t('deviceTerminal.title')}
              </Button>
            )}
          </div>
        )}
      </aside>
    );
  };

  const renderStandaloneDetailPanel = (card: MyDevicesStandaloneCloudCard) => (
    <aside
      aria-label={t('remoteDevice.statusModal.drawer.ariaLabel', { name: card.name })}
      className={cn(
        'flex flex-col overflow-hidden bg-[var(--surface-elevated)]',
        presentation === 'modal'
          ? 'w-[316px] shrink-0 border-l border-[var(--border-default)]'
          : 'min-h-0 flex-1',
      )}
    >
      <div
        className={cn(
          'flex shrink-0 items-start justify-between gap-2 pb-3',
          presentation === 'modal' ? 'px-4 pt-4' : 'px-5 pt-5',
        )}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <Tip text={t('remoteDevice.iconEditor.edit')} side="bottom">
            <button
              type="button"
              data-testid="device-icon-edit-button"
              aria-label={t('remoteDevice.iconEditor.edit')}
              onClick={() =>
                setIconEditorTarget({
                  deviceId: card.deviceId,
                  name: card.name,
                  platform: 'linux',
                  isMobile: false,
                  isCloudHost: true,
                })
              }
              className="group/icon relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-chip)] text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            >
              <DeviceIcon deviceId={card.deviceId} isCloudHost size={18} />
              <span
                aria-hidden
                className="absolute -bottom-1 -right-1 flex h-4 w-4 items-center justify-center rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--text-secondary)] transition-colors group-hover/icon:border-[var(--text-tertiary)] group-hover/icon:text-[var(--text-primary)]"
              >
                <Pencil size={9} />
              </span>
            </button>
          </Tip>
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-14 font-medium text-[var(--text-primary)]" title={card.name}>
                {card.name}
              </span>
              {card.badge}
            </div>
            {card.systemLabel ? (
              <div className="mt-0.5 truncate text-11 text-[var(--text-tertiary)]">
                {card.systemLabel}
              </div>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {card.menuItems ? (
            <DeviceActionsMenu
              size="header"
              label={t('settings.devices.actions.menuAria', { name: card.name })}
              open={menuFor === `drawer:${card.deviceId}`}
              onOpenChange={(next) => setMenuFor(next ? `drawer:${card.deviceId}` : null)}
            >
              {() => card.menuItems?.('details')}
            </DeviceActionsMenu>
          ) : (
            card.headerActions
          )}
          <button
            type="button"
            aria-label={t('remoteDevice.statusModal.drawer.close')}
            onClick={() => setSelectedId(null)}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          >
            <X size={15} aria-hidden />
          </button>
        </div>
      </div>

      <div
        className={cn(
          'flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto overscroll-contain pb-4',
          presentation === 'modal' ? 'px-4' : 'px-5',
        )}
      >
        <div className="flex flex-col gap-2 border-y border-[var(--border-default)] py-3">
          <DetailRow label={t('remoteDevice.statusModal.drawer.status')} value={card.statusLabel} />
          {card.systemLabel ? (
            <DetailRow label={t('cloudComputer.details.systemLabel')} value={card.systemLabel} />
          ) : null}
          {card.specsMeta ? (
            <DetailRow label={t('cloudComputer.details.specsLabel')} value={card.specsMeta} />
          ) : null}
        </div>

        {card.extras}
        {card.footer}
      </div>
    </aside>
  );

  const gridClass = cn(
    'grid gap-2.5',
    presentation === 'modal'
      ? drawerOpen
        ? 'grid-cols-1 sm:grid-cols-2'
        : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3'
      : 'grid-cols-1 sm:grid-cols-2',
  );

  const refreshButton = (
    <Button
      data-setting-id={remoteControlSettings.devices.id}
      variant="secondary"
      size="sm"
      tone="quiet"
      compact
      loading={s.refreshing}
      disabled={s.refreshing}
      type="button"
      aria-label={t('settings.devices.refresh')}
      onClick={() => {
        void s.refresh(true);
        cloud?.refresh?.();
      }}
    >
      <RefreshCw size={12} aria-hidden />
      {t('settings.devices.refresh')}
    </Button>
  );

  const renderGridItem = (item: GridItem, isOnlineGroup: boolean) =>
    item.kind === 'device'
      ? renderCard(item.device, isOnlineGroup)
      : renderStandaloneCard(item.card, isOnlineGroup);

  const hasAnyItems = onlineItems.length > 0 || offlineItems.length > 0;

  const listBody = (
    <div className="flex min-w-0 flex-1 flex-col gap-5">
      {cloud?.notice ? (
        <p className="px-1 text-12 text-[var(--text-tertiary)]" role="alert">
          {cloud.notice}
        </p>
      ) : null}
      {cloud?.listError ? (
        <div className="rounded-xl border border-[var(--border-default)] px-4 py-3 text-center text-12 text-[var(--text-tertiary)]" role="alert">
          {cloud.listError}
        </div>
      ) : null}
      {s.listError ? (
        <div className="rounded-xl border border-[var(--border-default)] px-4 py-6 text-center text-12 text-[var(--text-tertiary)]" role="alert">
          {s.listError}
        </div>
      ) : s.devices === null ? (
        hasAnyItems ? (
          <div className="flex items-center justify-center gap-2 py-4 text-12 text-[var(--text-tertiary)]">
            <Spinner size={14} />
            <span>{t('ccAgent.common.loading')}</span>
          </div>
        ) : (
          <section
            aria-busy="true"
            aria-label={t('ccAgent.common.loading')}
            data-testid="device-cards-skeleton"
            className="flex flex-col gap-2.5"
          >
            <span className="sr-only">{t('ccAgent.common.loading')}</span>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--surface-chip)]" aria-hidden />
                <span className="h-3.5 w-12 rounded-full bg-[var(--surface-chip)] motion-safe:animate-pulse" aria-hidden />
              </div>
            </div>
            <div className={gridClass}>
              {Array.from({ length: 6 }, (_, index) => (
                <div
                  key={index}
                  className="flex min-w-0 flex-col gap-2.5 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3.5 py-3"
                  aria-hidden
                >
                  <div className="flex min-h-[18px] items-center justify-between gap-2">
                    <span className="h-3 w-16 rounded-full bg-[var(--surface-chip)] motion-safe:animate-pulse" />
                    <span className="h-3.5 w-3.5 rounded-full bg-[var(--surface-chip)] motion-safe:animate-pulse" />
                  </div>
                  <div className="flex min-h-[24px] items-center gap-2">
                    <span className="h-[17px] w-[17px] shrink-0 rounded bg-[var(--surface-chip)] motion-safe:animate-pulse" />
                    <span className="h-4 w-28 rounded-full bg-[var(--surface-chip)] motion-safe:animate-pulse" />
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="h-3 w-14 rounded-full bg-[var(--surface-chip)] motion-safe:animate-pulse" />
                    <span className="h-3 w-10 rounded-full bg-[var(--surface-chip)] motion-safe:animate-pulse" />
                  </div>
                </div>
              ))}
            </div>
          </section>
        )
      ) : null}
      {!hasAnyItems && !s.listError && s.devices !== null ? (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-[var(--border-default)] px-5 py-8 text-center">
          <p className="text-12 text-[var(--text-tertiary)]">{t('settings.devices.empty')}</p>
          {onOpenPair && (
            <Button variant="secondary" size="sm" compact type="button" onClick={onOpenPair}>
              {t('remoteDevice.statusModal.connectNewDevice')}
            </Button>
          )}
        </div>
      ) : null}
      {hasAnyItems ? (
        <>
          <section className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-12 font-medium text-[var(--text-secondary)]">
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: 'var(--remote-status-ready)' }}
                  aria-hidden
                />
                <span>{t('settings.devices.status.online')}</span>
                <span className="inline-flex min-w-[20px] items-center justify-center rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-11 tabular-nums text-[var(--text-secondary)]">
                  {onlineItems.length}
                </span>
              </div>
              {refreshButton}
            </div>
            {onlineItems.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-default)] px-4 py-4 text-12 text-[var(--text-tertiary)]">
                {t('remoteDevice.statusModal.noOnlinePeers')}
              </div>
            ) : (
              <div className={gridClass}>{onlineItems.map((item) => renderGridItem(item, true))}</div>
            )}
          </section>

          {offlineItems.length > 0 && (
            <section className="flex flex-col gap-2.5">
              <div className="flex items-center gap-2 text-12 font-medium text-[var(--text-secondary)]">
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: 'var(--remote-status-disconnected)' }}
                  aria-hidden
                />
                <span>{t('remoteDevice.statusModal.offlineGroup')}</span>
                <span className="inline-flex min-w-[20px] items-center justify-center rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-11 tabular-nums text-[var(--text-secondary)]">
                  {offlineItems.length}
                </span>
              </div>
              <div className={gridClass}>{visibleOffline.map((item) => renderGridItem(item, false))}</div>
              {offlineItems.length > OFFLINE_INITIAL_LIMIT && (
                <div>
                  <Button
                    variant="secondary"
                    size="sm"
                    tone="quiet"
                    compact
                    type="button"
                    onClick={() => setShowAllOffline((v) => !v)}
                  >
                    {showAllOffline
                      ? t('remoteDevice.statusModal.collapseOffline')
                      : t('remoteDevice.statusModal.expandOffline', {
                          count: offlineItems.length - OFFLINE_INITIAL_LIMIT,
                        })}
                  </Button>
                </div>
              )}
            </section>
          )}
        </>
      ) : null}
    </div>
  );

  const detailDrawer = selectedDevice
    ? renderDetailPanel(selectedDevice)
    : selectedStandalone
      ? renderStandaloneDetailPanel(selectedStandalone)
      : null;

  const updateDialog = (
    <DeviceUpdateDialog
      open={Boolean(updateDialogTarget)}
      target={updateDialogTarget}
      onOpenChange={(open) => {
        if (!open) setUpdateDialogTarget(null);
      }}
      onOpenRemoteSettings={(deviceId) => openDeviceSettings(deviceId, 'about')}
    />
  );

  const iconEditorDialog = iconEditorTarget ? (
    <DeviceIconEditorDialog
      target={iconEditorTarget}
      onClose={() => setIconEditorTarget(null)}
    />
  ) : null;

  const lastPowerConfirmTargetRef = useRef<{
    deviceId: string;
    name: string;
    action: DeviceLinkWolPowerAction;
  } | null>(null);
  if (powerConfirmTarget) {
    lastPowerConfirmTargetRef.current = powerConfirmTarget;
  }
  const activePowerConfirm = powerConfirmTarget ?? lastPowerConfirmTargetRef.current;
  const powerConfirmAction = activePowerConfirm?.action ?? 'sleep';
  const powerConfirmDialog = (
    <ConfirmDialog
      open={Boolean(powerConfirmTarget)}
      onOpenChange={(open) => {
        if (!open) setPowerConfirmTarget(null);
      }}
      title={t(
        powerConfirmAction === 'sleep'
          ? 'settings.devices.wol.sleepConfirmTitle'
          : powerConfirmAction === 'restart'
            ? 'settings.devices.wol.restartConfirmTitle'
            : 'settings.devices.wol.shutdownConfirmTitle',
        { name: activePowerConfirm?.name ?? '' },
      )}
      description={t(
        powerConfirmAction === 'sleep'
          ? 'settings.devices.wol.sleepConfirmDescription'
          : powerConfirmAction === 'restart'
            ? 'settings.devices.wol.restartConfirmDescription'
            : 'settings.devices.wol.shutdownConfirmDescription',
        { name: activePowerConfirm?.name ?? '' },
      )}
      confirmText={t(
        powerConfirmAction === 'sleep'
          ? 'settings.devices.wol.sleepConfirmAction'
          : powerConfirmAction === 'restart'
            ? 'settings.devices.wol.restartConfirmAction'
            : 'settings.devices.wol.shutdownConfirmAction',
      )}
      confirmVariant="destructive"
      onConfirm={() => {
        if (!powerConfirmTarget) return;
        const target = powerConfirmTarget;
        setPowerConfirmTarget(null);
        void wol.remotePower(target.deviceId, target.name, target.action);
      }}
    />
  );

  const canLockAfterDisconnect = disconnectConfirmTarget?.canLock !== false;
  const disconnectConfirmDialog = (
    <ConfirmDialog
      open={Boolean(disconnectConfirmTarget)}
      onOpenChange={(open) => {
        if (!open) setDisconnectConfirmTarget(null);
      }}
      title={t(
        disconnectConfirmTarget?.peerDeviceId
          ? 'settings.devices.control.disconnectPeerConfirmTitle'
          : 'settings.devices.control.disconnectAllConfirmTitle',
        {
          name: disconnectConfirmTarget?.name ?? '',
          peer: disconnectConfirmTarget?.peerName ?? '',
        },
      )}
      description={t('settings.devices.control.disconnectAllConfirmDescription', {
        name: disconnectConfirmTarget?.name ?? '',
        peer: disconnectConfirmTarget?.peerName ?? '',
      })}
      confirmText={t('settings.devices.control.disconnectAllConfirmAction')}
      confirmVariant="destructive"
      checkboxes={
        canLockAfterDisconnect
          ? [
              {
                id: 'lockScreen',
                label: t('settings.devices.control.lockAfterDisconnectOption'),
                defaultChecked: Boolean(disconnectConfirmTarget?.lockScreen),
              },
            ]
          : undefined
      }
      resolveCheckedOverrides={
        canLockAfterDisconnect
          ? (checked) =>
              checked.has('lockScreen')
                ? {
                    description: t('settings.devices.control.disconnectAndLockConfirmDescription', {
                      name: disconnectConfirmTarget?.name ?? '',
                      peer: disconnectConfirmTarget?.peerName ?? '',
                    }),
                    confirmText: t('settings.devices.control.disconnectAndLockConfirmAction'),
                    confirmVariant: 'destructive',
                  }
                : undefined
          : undefined
      }
      onConfirm={(opts) => {
        if (!disconnectConfirmTarget) return;
        const target = disconnectConfirmTarget;
        const lockScreen = canLockAfterDisconnect
          ? Boolean(opts?.checkedIds?.includes('lockScreen'))
          : Boolean(target.lockScreen);
        setDisconnectConfirmTarget(null);
        void remoteControl.forceDisconnect(target.deviceId, target.name, {
          peerDeviceId: target.peerDeviceId,
          lockScreen,
        });
      }}
    />
  );

  if (presentation === 'modal') {
    return (
      <>
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="flex min-w-0 flex-1 flex-col overflow-y-auto px-5 py-4">{listBody}</div>
          {detailDrawer}
        </div>
        {dialog}
        {updateDialog}
        {iconEditorDialog}
        {powerConfirmDialog}
        {disconnectConfirmDialog}
      </>
    );
  }

  const detailTitle = selectedDevice
    ? instanceOf(selectedDevice).actionName
    : (selectedStandalone?.name ?? '');
  return (
    <div className="flex flex-col">
      {listBody}
      <Dialog.Root
        open={detailDrawer !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedId(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" style={WINDOW_DRAG_STYLE}>
            <Dialog.Content
              aria-describedby={undefined}
              className="modal-panel fixed inset-0 z-modal m-auto flex h-fit max-h-[85vh] w-[min(400px,calc(100vw-32px))] flex-col overflow-hidden text-[var(--text-primary)]"
              style={WINDOW_NO_DRAG_STYLE}
              onPointerDownOutside={(event) => event.preventDefault()}
              onInteractOutside={(event) => event.preventDefault()}
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                (event.currentTarget as HTMLElement | null)?.focus();
              }}
              onCloseAutoFocus={(event) => {
                if (keepFocusOnDialogClose.current) event.preventDefault();
                keepFocusOnDialogClose.current = false;
              }}
            >
              <Dialog.Title className="sr-only">{detailTitle}</Dialog.Title>
              {detailDrawer}
            </Dialog.Content>
          </Dialog.Overlay>
        </Dialog.Portal>
      </Dialog.Root>
      {dialog}
      {updateDialog}
      {iconEditorDialog}
      {powerConfirmDialog}
      {disconnectConfirmDialog}
    </div>
  );
}
