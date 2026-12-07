/**
 * DeviceManagementCards —— 统一的同账号设备卡片网格与详情抽屉（双壳复用主体）。
 * ---------------------------------------------------------------------------
 * 同时服务：
 *   1. 主界面「状态与设备管理」居中弹窗（presentation="modal"）：3 列卡片网格，点卡片右侧滑入
 *      in-flow 详情抽屉，网格平滑收敛为 2 列不遮挡；
 *   2. 设置 → 远程控制 → 我的设备（presentation="settings"）：与弹窗完全同一套卡片，点卡片弹出
 *      只含这台设备详情的居中弹窗（与右侧抽屉同一份内容），不再接在整个列表下方。
 * 每张卡片右上角的「⋯」、右键卡片与详情标题栏打开同一份操作菜单（DeviceActionsMenu）。
 */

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
  Cloud,
  Copy,
  Eye,
  Link2,
  Monitor,
  MonitorOff,
  Moon,
  Pencil,
  Power,
  RefreshCw,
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
import { DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { useDeviceWol } from './useDeviceWol';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { deviceDisplayName } from '@/lib/deviceName';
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
import type { DeviceLinkPeerPathPreference } from '../../../shared/deviceLinkIpc';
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

/** 4 格信号强度指示条，颜色仅使用已登记的语义色 token。 */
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

/** 统一授权胶囊（与 DESIGN.md §4「Device access pills」严格一致）。 */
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

export interface DeviceManagementCardsProps {
  s: DeviceLinkSettings;
  peerLinks: PeerLinksState;
  relayName: string;
  presentation: 'modal' | 'settings';
  /** 云主机 / 云实例运维槽位（与 MyDevicesPanel 同源）。 */
  cloud?: MyDevicesCloudSlot;
  /** 本机维护的其它设备 SSH 入口（设置页透传）。 */
  sshHosts?: {
    hosts: ReadonlyMap<string, SshDeviceHostView>;
    restore: (deviceId: string) => Promise<void>;
  };
  /** 仅展示非云托管设备（设置页把云主机/云实例置顶在折叠区外时传 true）。 */
  excludeManagedCloud?: boolean;
  /** 「我的设备」折叠态，供设置页进入远程设备设置后返回保留展开态。 */
  devicesOpen?: boolean;
  /** 跳转到远程设备设置页前的回调（例如弹窗先收起再跳转）。 */
  onBeforeNavigate?: () => void;
  /** 深链或新设备提醒聚焦目标。 */
  focusDeviceId?: string | null;
  focusRequestKey?: string | null;
  /** 本轮刚到达的新设备 ID 集合（展示温和的「新设备」标签）。 */
  newlyArrivedIds?: ReadonlySet<string>;
  /** 弹窗内顶部「连接新设备」引导回调（空状态时用）。 */
  onOpenPair?: () => void;
  /** 成功移除设备后的回调（例如清理 seenDeviceIds 基线）。 */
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
  const [sleepConfirmTarget, setSleepConfirmTarget] = useState<{ deviceId: string; name: string } | null>(null);
  const wol = useDeviceWol(s.devices, selectedId);
  /** 当前打开的「⋯」菜单：`card:<id>` 为卡片（含右键），`drawer:<id>` 为详情标题栏。 */
  const [menuFor, setMenuFor] = useState<string | null>(null);
  /** 设置页详情弹窗因「重命名」关闭时，不把焦点还给卡片（卡片里的输入框要拿着焦点）。 */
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

  // 所有设备（含官方云主机、自建服务器、用户电脑、手机及未入网的云主机）统一进入同一套
  // 「在线」与「离线」等尺寸卡片网格；云主机仅以 Cindy AI 模型图标作为轻彩蛋区分。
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

  // 深链或「新设备查看」聚焦目标设备：若在折叠离线里则先展开、自动选中展开详情，并滚入视野。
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

  // 选中设备若已被移除则自动收起抽屉
  useEffect(() => {
    if (
      selectedId &&
      !allOthers.some((d) => d.deviceId === selectedId) &&
      !standaloneById.has(selectedId)
    ) {
      setSelectedId(null);
    }
  }, [selectedId, allOthers, standaloneById]);

  const titleOf = useCallback(
    (d: DeviceLinkDeviceView) =>
      cloud?.displayName?.(d) ??
      deviceLabel(
        { ...d, name: deviceDisplayName(d.deviceId, d.name, s.devices ?? []) },
        t,
      ),
    [cloud, s.devices, t],
  );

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

  // 设置页点卡片弹出这台设备的详情弹窗；「状态与设备管理」弹窗里点卡片开合右侧详情。
  const activateCard = (deviceId: string) => {
    if (presentation === 'settings') {
      setSelectedId(deviceId);
      return;
    }
    setSelectedId((prev) => (prev === deviceId ? null : deviceId));
  };

  const startRename = (d: DeviceLinkDeviceView) => {
    // 名字在卡片上就地改：设置页的详情弹窗先收起，露出卡片里的输入框。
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

  /** 新开一扇终端窗口，用本机的 ssh 连上这台设备（别名由 main 按设备查）。 */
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

  /** 菜单与详情抽屉共用的可用性判断，两处口径一致。 */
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
      /** 详情里 SSH 一行可用（同一个别名）且设备在线：「终端」直接替用户跑这条命令。 */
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

  /**
   * 设备「⋯」菜单的内容，按设备状态只列用得上的项：在线可控时的远程操作 → 云主机自己的操作 →
   * 重命名 / 复制 SSH 命令 → 删除。权限开关、线路选择和状态信息留在详情里，不进菜单。
   */
  const renderDeviceMenuItems = (
    d: DeviceLinkDeviceView,
    title: string,
    place: DeviceMenuPlace,
    handOffFocus: () => void,
  ) => {
    const a = deviceActionState(d);
    const groups: ReactNode[] = [];
    if (d.online && a.controllable) {
      const desktopReason = a.canRemoteDesktop
        ? null
        : a.remoteActionDisabledReason ?? t('settings.devices.actions.notReadyReason');
      const updateAvailable = peerUpdateSnapshot.entries.get(d.deviceId)?.kind === 'available';
      groups.push(
        <>
          <DeviceMenuRow
            icon={Monitor}
            label={t('remoteDesktop.title')}
            disabled={!a.canRemoteDesktop}
            reason={desktopReason}
            onSelect={() => openRemoteDesktop(d.deviceId, title)}
          />
          {a.canTerminal && (
            <DeviceMenuRow
              icon={SquareTerminal}
              label={t('deviceTerminal.title')}
              onSelect={() => openDeviceTerminal(d.deviceId, title)}
            />
          )}
          {a.showUniversalActions && (
            <>
              <DeviceMenuRow
                icon={Settings}
                label={t('settings.devices.actions.settings')}
                disabled={!a.remoteActionsReady}
                // 与上一行同一原因时只说一次。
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
                    deviceName: title,
                    appVersion: d.appVersion,
                    platform: d.platform,
                  });
                }}
              />
            </>
          )}
        </>,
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
    // 云主机的目录档案不在这里直接删除：走它自己菜单里的「删除云主机」。服务端也不接受删除在线设备。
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
              { deviceId: d.deviceId, name: title },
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
    const title = titleOf(d);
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

    // 顶部协议 / 路由标识
    const isEncrypted = node?.encrypted === true;
    const path = node?.path ?? null;

    // 卡片描边色：仅用语义色 token 做克制微边（color-mix 跨深浅主题自适应）
    let borderColor: string | undefined;
    if (isSelected) {
      borderColor = 'var(--focus-ring)';
    } else if (isNew) {
      borderColor = 'color-mix(in srgb, var(--status-success) 48%, var(--border-default))';
    } else if (effectiveOnline) {
      if (isRevoked || node?.attention === 'identity-untrusted' || node?.attention === 'unresponsive') {
        borderColor = 'color-mix(in srgb, var(--error-fg) 38%, var(--border-default))';
      } else if (isExecuting || isViewing || d.busy || cloudStatus?.progress || (!isMobile && !d.remoteControlEnabled)) {
        borderColor = 'color-mix(in srgb, var(--warning-accent) 34%, var(--border-default))';
      } else {
        borderColor = 'color-mix(in srgb, var(--status-success) 32%, var(--border-default))';
      }
    }

    // 底部实时状态词与颜色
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
      stateLabel = t('settings.devices.status.busy');
    } else if (isViewing) {
      stateDotColor = 'var(--status-bar-accent)';
      stateTextClass = 'text-[var(--warning-accent)]';
      StateIcon = Eye;
      stateLabel = t('remoteDevice.statusModal.card.viewingThisMac');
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
        {/* 顶行：全设备统一协议/路径 + 更新圆点/新设备标签 + 内联重命名 */}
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
                label={t('settings.devices.actions.menuAria', { name: title })}
                open={menuFor === `card:${d.deviceId}`}
                onOpenChange={(next) => setMenuFor(next ? `card:${d.deviceId}` : null)}
              >
                {(handOffFocus) => renderDeviceMenuItems(d, title, 'card', handOffFocus)}
              </DeviceActionsMenu>
            )}
          </div>
        </div>

        {/* 中行：自定义图标优先；默认官方云主机用 Cindy 图标，其余设备用 OS 平台矢量标 */}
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
            <span
              className="min-w-0 flex-1 truncate text-14 font-medium leading-[1.35] text-[var(--text-primary)]"
              title={title}
            >
              {title}
            </span>
          )}
        </div>

        {/* 底行：在线态显示状态+信号格+延迟；离线态显示状态/最后在线+版本号 */}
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
                  aria-label={t('settings.devices.wol.wakeAria', { name: title })}
                  onClick={(e) => {
                    e.stopPropagation();
                    void wol.wake(d.deviceId, title);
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

  /** 尚未进入 Device Link 目录的云主机（开通中/已关机/待注册）：与普通设备卡尺寸和结构完全一致。 */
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
    // A cloud computer in transition (e.g. starting) can have nothing to offer on its card: no 「⋯」 then.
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
    const title = titleOf(d);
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
    const canDrawerRemoteSleep =
      d.online
      && showUniversalActions
      && remoteActionsReady
      && wol.remotePowerEnabledIds.has(d.deviceId);
    const powerBusy = wol.powerBusyById[d.deviceId] === true;

    const showRouteChoice =
      Boolean(node) &&
      d.online &&
      node?.encrypted === true &&
      (node.directRttMs !== undefined || node.relayRttMs !== undefined || node.pathPreference !== undefined);

    return (
      <aside
        aria-label={t('remoteDevice.statusModal.drawer.ariaLabel', { name: title })}
        className={cn(
          'flex flex-col gap-4 bg-[var(--surface-elevated)]',
          presentation === 'modal'
            ? 'w-[316px] shrink-0 overflow-y-auto border-l border-[var(--border-default)] p-4'
            : 'min-h-0 flex-1 overflow-y-auto overscroll-contain p-5',
        )}
      >
        <div className="flex items-start justify-between gap-2">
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
                <span className="truncate text-14 font-medium text-[var(--text-primary)]" title={title}>
                  {title}
                </span>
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
            {/* 云电脑的操作已并入下面的「⋯」；只提供独立按钮的云实例（CIS）仍保留它自己的入口。 */}
            {cloud?.menuItems?.(d, 'details') ? null : cloud?.headerActions?.(d)}
            <DeviceActionsMenu
              size="header"
              label={t('settings.devices.actions.menuAria', { name: title })}
              open={menuFor === `drawer:${d.deviceId}`}
              onOpenChange={(next) => setMenuFor(next ? `drawer:${d.deviceId}` : null)}
            >
              {(handOffFocus) => renderDeviceMenuItems(d, title, 'details', handOffFocus)}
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

        <div className="flex flex-col gap-2 border-y border-[var(--border-default)] py-3">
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
          <div className="flex flex-wrap items-center gap-2">
            <Tip
              text={
                remoteActionDisabledReason
                  ? `${t('settings.devices.actions.settings')} · ${remoteActionDisabledReason}`
                  : t('settings.devices.actions.settings')
              }
            >
              <Button
                data-settings-search-action="Open remote settings for this device"
                variant="secondary"
                size="sm"
                compact
                type="button"
                disabled={!remoteActionsReady}
                aria-label={t('settings.devices.actions.settingsAria', { name: title })}
                onClick={() => openDeviceSettings(d.deviceId)}
              >
                <Settings size={13} aria-hidden />
                {t('settings.devices.actions.settings')}
              </Button>
            </Tip>
            <Tip
              text={
                remoteActionDisabledReason
                  ? `${t('settings.devices.actions.update')} · ${remoteActionDisabledReason}`
                  : t('settings.devices.actions.update')
              }
            >
              <Button
                data-settings-search-action="Check and manage updates for this device"
                variant="secondary"
                size="sm"
                compact
                type="button"
                disabled={!remoteActionsReady}
                aria-label={t('settings.devices.actions.updateAria', { name: title })}
                onClick={() =>
                  setUpdateDialogTarget({
                    deviceId: d.deviceId,
                    deviceName: title,
                    appVersion: d.appVersion,
                    platform: d.platform,
                  })
                }
              >
                <span className="relative inline-flex">
                  <ArrowUpCircle size={13} aria-hidden />
                  {updateAvailable && (
                    <span
                      aria-hidden
                      className="absolute -right-[2px] -top-[2px] size-1.5 rounded-full bg-[var(--status-bar-accent)]"
                    />
                  )}
                </span>
                {t('settings.devices.actions.update')}
              </Button>
            </Tip>
            {canDrawerWake && (
              <Button
                data-testid={`device-drawer-wol-wake-${d.deviceId}`}
                variant="secondary"
                size="sm"
                compact
                type="button"
                disabled={drawerWakePhase !== 'idle'}
                aria-label={t('settings.devices.wol.wakeAria', { name: title })}
                onClick={() => void wol.wake(d.deviceId, title)}
              >
                {drawerWakePhase === 'idle' ? (
                  <Power size={13} aria-hidden />
                ) : (
                  <Spinner size={11} className="shrink-0" />
                )}
                {drawerWakePhase === 'waking'
                  ? t('settings.devices.wol.waking')
                  : drawerWakePhase === 'waiting'
                    ? t('settings.devices.wol.waitingOnline')
                    : t('settings.devices.wol.wakeButton')}
              </Button>
            )}
            {canDrawerRemoteSleep && (
              <Button
                data-testid={`device-drawer-wol-sleep-${d.deviceId}`}
                variant="secondary"
                size="sm"
                compact
                type="button"
                disabled={powerBusy}
                aria-label={t('settings.devices.wol.sleepAria', { name: title })}
                onClick={() => setSleepConfirmTarget({ deviceId: d.deviceId, name: title })}
              >
                {powerBusy ? <Spinner size={11} className="shrink-0" /> : <Moon size={13} aria-hidden />}
                {t('settings.devices.wol.sleepButton')}
              </Button>
            )}
          </div>
        )}
        {!canDrawerWake && drawerWolTarget?.proxyUpdateRequired && (
          <p className="text-11 leading-[1.45] text-[var(--text-tertiary)]">
            {t('settings.devices.wol.proxyUpdateRequired')}
          </p>
        )}

        <div className="flex flex-col gap-2.5">
          <div className="text-12 font-medium text-[var(--text-secondary)]">
            {t('remoteDevice.statusModal.drawer.permissions')}
          </div>
          <div className="grid grid-cols-[max-content_minmax(0,1fr)] items-start gap-x-4 gap-y-2.5">
            {canBeControlledPlatform(d.platform, d.app) && !peerRevoked && (
              <AccessRow label={t('settings.remoteControl.myDevices.iCan')} reason={controlReason}>
                <AccessPill
                  label={t('settings.remoteControl.myDevices.controlIt')}
                  ariaLabel={t('settings.remoteControl.deviceControlToggleAria', { name: title })}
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
                  ariaLabel={t('settings.remoteControl.myDevices.allowInboundAria', { name: title })}
                  pressed={inbound.checked}
                  disabled={inbound.disabled}
                  onToggle={(v) => void onInboundChange(d.deviceId, v)}
                />
                {!isMobile && !isManagedCloud && (
                  <AccessPill
                    label={t('settings.devices.wol.trustedProxy')}
                    ariaLabel={t('settings.devices.wol.trustedProxyAria', { name: title })}
                    pressed={wol.trustedProxyIds.has(d.deviceId)}
                    disabled={inbound.disabled || !inbound.checked}
                    onToggle={(v) => void wol.setTrustedProxy(d.deviceId, v)}
                  />
                )}
              </div>
            </AccessRow>
            {sshView && sshHosts && (
              <AccessRow label={t('settings.remoteControl.sshAccess.device.rowName')}>
                <SshDeviceHostRow view={sshView} name={title} onRestore={sshHosts.restore} />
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

        {/* 重命名、删除等收在标题栏的「⋯」里；底部只留最常用的远程桌面与终端。 */}
        {(canRemoteDesktop || canTerminal) && (
          <div className="mt-auto flex flex-wrap items-center gap-2 border-t border-[var(--border-default)] pt-3">
            {canRemoteDesktop && (
              <Button
                variant="primary"
                size="sm"
                compact
                type="button"
                onClick={() => openRemoteDesktop(d.deviceId, title)}
              >
                <Monitor size={13} aria-hidden />
                {t('remoteDesktop.title')}
              </Button>
            )}
            {canTerminal && (
              <Button
                variant={canRemoteDesktop ? 'secondary' : 'primary'}
                size="sm"
                compact
                type="button"
                onClick={() => openDeviceTerminal(d.deviceId, title)}
              >
                <SquareTerminal size={13} aria-hidden />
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
        'flex flex-col gap-4 bg-[var(--surface-elevated)]',
        presentation === 'modal'
          ? 'w-[316px] shrink-0 overflow-y-auto border-l border-[var(--border-default)] p-4'
          : 'min-h-0 flex-1 overflow-y-auto overscroll-contain p-5',
      )}
    >
      <div className="flex items-start justify-between gap-2">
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
          {/* 在线设备分组（含在线云主机，统一等宽卡片网格） */}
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

          {/* 离线设备分组（含已关机云主机，统一等宽卡片网格） */}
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

  const sleepConfirmDialog = (
    <ConfirmDialog
      open={Boolean(sleepConfirmTarget)}
      onOpenChange={(open) => {
        if (!open) setSleepConfirmTarget(null);
      }}
      title={t('settings.devices.wol.sleepConfirmTitle', { name: sleepConfirmTarget?.name ?? '' })}
      description={t('settings.devices.wol.sleepConfirmDescription', { name: sleepConfirmTarget?.name ?? '' })}
      confirmText={t('settings.devices.wol.sleepConfirmAction')}
      confirmVariant="destructive"
      onConfirm={() => {
        if (!sleepConfirmTarget) return;
        const target = sleepConfirmTarget;
        setSleepConfirmTarget(null);
        void wol.remoteSleep(target.deviceId, target.name);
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
        {sleepConfirmDialog}
      </>
    );
  }

  // 设置页不在列表下方展开详情：选中的设备（点卡片或深链定位）在居中弹窗里展示同一份详情。
  const detailTitle = selectedDevice
    ? titleOf(selectedDevice)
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
              // 打开时聚焦弹窗本身：默认会落到标题栏的「⋯」上，一打开就弹出它的悬停提示。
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
      {sleepConfirmDialog}
    </div>
  );
}
