import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Ban, Check, ChevronDown, Loader2, Monitor, MonitorCog } from 'lucide-react';
import { useMatch, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { useActiveMainView } from '@/hooks/useActiveMainView';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import {
  deviceInstanceSuffixes,
  formatDeviceInstanceName,
  isDevelopmentDevice,
} from '@/features/device-link/deviceInstanceIdentity';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import {
  isMachineSelected,
  MACHINE_ALL,
  MACHINE_LOCAL,
} from '@/features/device-link/selectedMachineStore';
import {
  useMachineSwitcher,
  useRemoteSessionBootstrapLoading,
} from '@/features/device-link/useMachineSwitcher';
import { DeviceIcon } from '@/features/remote-device/DeviceIcon';
import { DeviceInstanceLabel } from '@/features/remote-device/DeviceInstanceLabel';
import { recordKnownCloudDeviceIds } from '@/features/remote-device/deviceIconStore';
import { openDeviceStatusModal } from '@/features/remote-device/deviceStatusModalStore';
import { MENU_ITEM_CLASS } from './menuStyles';

const SCOPE_TITLE_CLASS =
  'text-sm leading-5 font-medium text-[var(--sidebar-list-muted)] transition-colors hover:text-[var(--sidebar-nav-text)]';

const warmedCloudListOwners = new Set<string>();

function fallbackLocalPlatform(): string | null {
  if (typeof navigator === 'undefined') return null;
  const ua = navigator.userAgent;
  if (/Mac/i.test(ua)) return 'darwin';
  if (/Win/i.test(ua)) return 'win32';
  if (/Linux/i.test(ua)) return 'linux';
  return null;
}

function useMachineIdentities() {
  const deviceDirectory = useDeviceLinkDeviceList() ?? [];
  const selfDevice = deviceDirectory.find((device) => device.isSelf);
  const deviceDirectoryById = new Map(
    deviceDirectory.map((device) => [device.deviceId, device] as const),
  );
  const instanceSuffixes = deviceInstanceSuffixes(deviceDirectory);
  const identityOf = (deviceId: string, fallbackName: string) => {
    const directoryDevice = deviceDirectoryById.get(deviceId);
    const suffix = instanceSuffixes.get(deviceId);
    return {
      name: suffix ? directoryDevice?.name.trim() || fallbackName : fallbackName,
      suffix,
      development: isDevelopmentDevice(directoryDevice ?? { deviceId, name: fallbackName }),
    };
  };
  const localIdentity = selfDevice ? identityOf(selfDevice.deviceId, '') : undefined;
  return { selfDevice, deviceDirectoryById, identityOf, localIdentity };
}

export function useMachineScopeTitle() {
  const { t } = useTranslation();
  const { devices, selectedDeviceId } = useMachineSwitcher();
  const { identityOf, localIdentity } = useMachineIdentities();
  const remoteSessionBootstrapLoading = useRemoteSessionBootstrapLoading(selectedDeviceId);
  const triggerLabel = t('ccAgent.sidebar.machineSwitcher.menuTrigger');
  let triggerText = t('ccAgent.sidebar.allSessions');
  let triggerIdentity: ReturnType<typeof identityOf> | undefined;
  if (devices.length > 0 && selectedDeviceId !== MACHINE_ALL) {
    if (selectedDeviceId.length === 1) {
      const only = selectedDeviceId[0];
      if (only === MACHINE_LOCAL) {
        triggerText = t('ccAgent.sidebar.scopeLocalSessions');
        triggerIdentity = localIdentity;
      } else {
        triggerIdentity = identityOf(only, devices.find((device) => device.deviceId === only)?.name ?? triggerLabel);
        triggerText = triggerIdentity.name;
      }
    } else {
      triggerText = t('ccAgent.sidebar.machineSwitcher.selectedCount', {
        count: selectedDeviceId.length,
      });
    }
  }
  const ariaLabel = `${triggerLabel}: ${[triggerText, triggerIdentity?.suffix, triggerIdentity?.development ? 'DEV' : undefined].filter(Boolean).join(' · ')}`;
  return { triggerText, triggerIdentity, ariaLabel, remoteSessionBootstrapLoading };
}

export function MachineMenuItems({ onClose }: { onClose: () => void }): ReactNode {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { devices, selectedDeviceId, select, toggle } = useMachineSwitcher();
  const { selfDevice, deviceDirectoryById, identityOf, localIdentity } = useMachineIdentities();
  const showDeviceList = devices.length > 0;
  useEffect(() => {
    if (!showDeviceList) return;
    const read = window.electronAPI?.deviceLink?.cloudComputerList;
    if (typeof read !== 'function') return;
    const owner = getDataOwnerGeneration();
    const ownerKey = `${owner.dataOwnerId ?? 'local'}:${owner.generation}`;
    if (warmedCloudListOwners.has(ownerKey)) return;
    warmedCloudListOwners.add(ownerKey);
    void read()
      .then((result) => {
        if (!result?.supported) return;
        const current = getDataOwnerGeneration();
        if (`${current.dataOwnerId ?? 'local'}:${current.generation}` !== ownerKey) return;
        recordKnownCloudDeviceIds(
          result.machines.map((m) => m.deviceId).filter((id): id is string => Boolean(id)),
        );
      })
      .catch(() => {
        warmedCloudListOwners.delete(ownerKey);
      });
  }, [showDeviceList]);
  const { navigateToView } = useActiveMainView();
  const docBrowseMatch = useMatch('/cc-agent/files/:sessionId');
  const ensureConversationListVisible = () => {
    const docSessionId = docBrowseMatch?.params.sessionId;
    if (docSessionId) {
      navigate(`/cc-agent/${docSessionId}`);
      return;
    }
    navigateToView('cc-agent');
  };
  const applySelect = (next: Parameters<typeof select>[0]) => {
    select(next);
    ensureConversationListVisible();
  };
  const applyToggle = (id: string) => {
    toggle(id);
    ensureConversationListVisible();
  };

  const openRemoteDesktopForDevice = (deviceId: string, name: string) => {
    onClose();
    void window.electronAPI
      .openRemoteDesktop({ deviceId, name })
      .catch(() => toast.error(t('remoteDesktop.connectionError')));
  };
  const settingsItems = (
    <DropdownMenuItem
      className={MENU_ITEM_CLASS}
      onSelect={() => openDeviceStatusModal({ tab: 'devices' })}
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center">
        <MonitorCog size={14} strokeWidth={2} className="shrink-0 opacity-70" />
      </span>
      <span className="truncate">{t('ccAgent.sidebar.machineSwitcher.manageDevices')}</span>
    </DropdownMenuItem>
  );

  return (
    <>
      {showDeviceList ? (
        <>
          <MachineMenuItem
            label={t('ccAgent.sidebar.machineSwitcher.allMachines')}
            selected={selectedDeviceId === MACHINE_ALL}
            onSelect={() => applySelect(MACHINE_ALL)}
          />
          <MachineMenuItem
            icon={
              <DeviceIcon
                deviceId={selfDevice?.deviceId}
                platform={selfDevice?.platform ?? fallbackLocalPlatform()}
                isMobile={false}
                modelLabel={selfDevice?.deviceInfo?.modelLabel}
                osVersion={selfDevice?.deviceInfo?.osVersion}
                name={selfDevice?.selfName || selfDevice?.name}
                app={selfDevice?.app}
                size={14}
              />
            }
            label={t('ccAgent.sidebar.machineSwitcher.localMachine')}
            suffix={localIdentity?.suffix}
            development={localIdentity?.development}
            selected={isMachineSelected(selectedDeviceId, MACHINE_LOCAL)}
            onSelect={() => applySelect([MACHINE_LOCAL])}
            onToggle={() => applyToggle(MACHINE_LOCAL)}
          />
          {devices.map((device) => {
            const rejected = device.status === 'rejected';
            const connecting = device.status === 'connecting';
            const directoryDevice = deviceDirectoryById.get(device.deviceId);
            const identity = identityOf(device.deviceId, device.name);
            const isMobile = isMobilePlatform(directoryDevice?.platform ?? null);
            const canOpenRemoteDesktop =
              !rejected &&
              Boolean(directoryDevice) &&
              !directoryDevice!.isSelf &&
              !isMobile &&
              directoryDevice!.online &&
              directoryDevice!.remoteControlEnabled &&
              directoryDevice!.controlEnabled &&
              directoryDevice!.remoteDesktopEnabled !== false;
            return (
              <MachineMenuItem
                key={device.deviceId}
                icon={
                  <DeviceIcon
                    deviceId={device.deviceId}
                    platform={directoryDevice?.platform ?? null}
                    isMobile={isMobile}
                    modelLabel={directoryDevice?.deviceInfo?.modelLabel}
                    osVersion={directoryDevice?.deviceInfo?.osVersion}
                    name={device.name}
                    app={directoryDevice?.app}
                    size={14}
                  />
                }
                label={identity.name}
                suffix={identity.suffix}
                development={identity.development}
                selected={isMachineSelected(selectedDeviceId, device.deviceId)}
                shimmer={connecting}
                rejected={rejected}
                onSelect={
                  rejected
                    ? () => toast.warning(t('settings.remoteControl.accessRevokedByPeer'))
                    : () => applySelect([device.deviceId])
                }
                onToggle={rejected ? undefined : () => applyToggle(device.deviceId)}
                onOpenRemoteDesktop={
                  canOpenRemoteDesktop
                    ? () => openRemoteDesktopForDevice(
                        device.deviceId,
                        formatDeviceInstanceName(identity.name, identity.suffix, identity.development),
                      )
                    : undefined
                }
              />
            );
          })}
          <DropdownMenuSeparator />
        </>
      ) : null}
      {settingsItems}
    </>
  );
}

export function MachineSwitcherMenu(): ReactNode {
  const [menuOpen, setMenuOpen] = useState(false);
  const { triggerText, triggerIdentity, ariaLabel, remoteSessionBootstrapLoading } =
    useMachineScopeTitle();
  return (
    <DropdownMenu modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={ariaLabel}
          aria-busy={remoteSessionBootstrapLoading}
          data-task-scope-trigger
          className={cn(
            'flex min-w-0 items-center gap-1 rounded-sm focus:outline-none',
            'focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            SCOPE_TITLE_CLASS,
            'data-[state=open]:text-[var(--sidebar-nav-text)]',
          )}
        >
          <DeviceInstanceLabel name={triggerText} suffix={triggerIdentity?.suffix} development={triggerIdentity?.development} />
          <ChevronDown size={13} strokeWidth={2} className="shrink-0" />
          {remoteSessionBootstrapLoading && (
            <span
              aria-hidden="true"
              className="inline-flex shrink-0 animate-spinner motion-reduce:animate-none"
            >
              <Loader2 size={12} strokeWidth={1.8} />
            </span>
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="bottom"
        align="start"
        sideOffset={4}
        className="min-w-48 max-w-[340px]"
      >
        <MachineMenuItems onClose={() => setMenuOpen(false)} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function MachineMenuItem({
  icon,
  label,
  suffix,
  development,
  selected,
  onSelect,
  onToggle,
  onOpenRemoteDesktop,
  shimmer = false,
  rejected = false,
}: {
  icon?: ReactNode;
  label: string;
  suffix?: string;
  development?: boolean;
  selected: boolean;
  onSelect: () => void;
  onToggle?: () => void;
  onOpenRemoteDesktop?: () => void;
  shimmer?: boolean;
  rejected?: boolean;
}): ReactNode {
  const { t } = useTranslation();
  const modifierHeldRef = useRef(false);
  const togglePointerDownRef = useRef(false);
  const remoteDesktopPointerDownRef = useRef(false);
  const remoteDesktopPointerHandledRef = useRef(false);
  const remoteDesktopButtonRef = useRef<HTMLButtonElement>(null);
  const machineRowRef = useRef<HTMLDivElement>(null);
  return (
    <DropdownMenuCheckboxItem
      ref={machineRowRef}
      indicator="none"
      checked={selected}
      aria-keyshortcuts={onOpenRemoteDesktop ? 'ArrowRight' : undefined}
      className={cn(
        MENU_ITEM_CLASS,
        'group/machine-item cursor-pointer',
        rejected && 'text-[var(--text-tertiary)]',
      )}
      onClick={(event) => {
        if (event.isTrusted) modifierHeldRef.current = event.metaKey || event.ctrlKey;
      }}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'ArrowRight' && remoteDesktopButtonRef.current) {
          event.preventDefault();
          remoteDesktopButtonRef.current.focus();
          return;
        }
        if (event.key === 'Enter' || event.key === ' ') {
          modifierHeldRef.current = event.metaKey || event.ctrlKey;
        }
      }}
      onSelect={(event) => {
        const withModifier = modifierHeldRef.current;
        modifierHeldRef.current = false;
        if (rejected) {
          event.preventDefault();
          onSelect();
          return;
        }
        if (withModifier && onToggle) {
          event.preventDefault();
          onToggle();
          return;
        }
        onSelect();
      }}
    >
      <span
        data-machine-check-slot="true"
        className="flex h-4 w-4 shrink-0 items-center justify-center"
      >
        {selected && !onToggle && (
          <Check size={14} strokeWidth={2.5} className="shrink-0 text-foreground" />
        )}
        {onToggle && selected && (
          <span
            aria-hidden="true"
            title={t('ccAgent.sidebar.machineSwitcher.deselect')}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.preventDefault();
              event.stopPropagation();
              togglePointerDownRef.current = true;
            }}
            onPointerUp={(event) => {
              if (event.button !== 0 || !togglePointerDownRef.current) return;
              togglePointerDownRef.current = false;
              event.preventDefault();
              event.stopPropagation();
              onToggle();
            }}
            onPointerCancel={() => {
              togglePointerDownRef.current = false;
            }}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            className={cn(
              'flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-[4px] border border-transparent text-foreground',
              'hover:border-[var(--text-secondary)]',
            )}
          >
            <Check size={14} strokeWidth={2.5} className="shrink-0" />
          </span>
        )}
        {onToggle && !selected && (
          <span
            aria-hidden="true"
            title={t('ccAgent.sidebar.machineSwitcher.multiSelect')}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.preventDefault();
              event.stopPropagation();
              togglePointerDownRef.current = true;
            }}
            onPointerUp={(event) => {
              if (event.button !== 0 || !togglePointerDownRef.current) return;
              togglePointerDownRef.current = false;
              event.preventDefault();
              event.stopPropagation();
              onToggle();
            }}
            onPointerCancel={() => {
              togglePointerDownRef.current = false;
            }}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            className={cn(
              'invisible flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-[4px] border',
              'group-data-[highlighted]/machine-item:visible',
              'border-[var(--text-tertiary)] text-transparent hover:border-[var(--text-secondary)] hover:text-[var(--text-tertiary)]',
            )}
          >
            <Check size={11} strokeWidth={2.5} />
          </span>
        )}
      </span>
      {icon && (
        <span
          data-machine-device-icon="true"
          className="relative flex h-4 w-4 shrink-0 items-center justify-center text-[var(--text-secondary)]"
        >
          <span
            className={cn(
              'inline-flex items-center justify-center',
              shimmer && 'animate-pulse',
              rejected && 'opacity-50',
            )}
          >
            {icon}
          </span>
          {rejected && <Ban size={13} strokeWidth={2} className="absolute inset-0 m-auto" />}
        </span>
      )}
      <DeviceInstanceLabel name={label} suffix={suffix} development={development} className="flex-1" />
      {onOpenRemoteDesktop && (
        <Tip text={t('remoteDesktop.shortcut.open')} shortcut="→">
          <button
            ref={remoteDesktopButtonRef}
            type="button"
            tabIndex={-1}
            data-machine-remote-desktop="true"
            aria-label={`${t('remoteDesktop.shortcut.open')}: ${formatDeviceInstanceName(label, suffix, development)}`}
            onKeyDown={(event) => {
              if (event.key === 'ArrowLeft') {
                event.preventDefault();
                machineRowRef.current?.focus();
              }
              if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
            }}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.preventDefault();
              event.stopPropagation();
              remoteDesktopPointerDownRef.current = true;
            }}
            onPointerUp={(event) => {
              if (event.button !== 0 || !remoteDesktopPointerDownRef.current) return;
              remoteDesktopPointerDownRef.current = false;
              event.preventDefault();
              event.stopPropagation();
              remoteDesktopPointerHandledRef.current = true;
              onOpenRemoteDesktop();
            }}
            onPointerCancel={() => {
              remoteDesktopPointerDownRef.current = false;
            }}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              if (remoteDesktopPointerHandledRef.current) {
                remoteDesktopPointerHandledRef.current = false;
                return;
              }
              onOpenRemoteDesktop();
            }}
            className={cn(
              'invisible ml-1 inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-full pl-1.5 pr-2',
              'bg-[var(--surface-chip)] text-12 text-[var(--text-secondary)]',
              'hover:text-[var(--text-primary)]',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              'group-hover/machine-item:visible group-data-[highlighted]/machine-item:visible focus:visible',
            )}
          >
            <Monitor size={13} strokeWidth={1.8} aria-hidden className="shrink-0" />
            <span>{t('remoteDesktop.shortcut.label')}</span>
          </button>
        </Tip>
      )}
    </DropdownMenuCheckboxItem>
  );
}
