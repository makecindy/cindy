import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Info,
  Link2,
  MoreHorizontal,
  Play,
  Power,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Trash2,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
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
import { toast } from '@/lib/toast';
import type {
  DeviceMenuPlace,
  MyDevicesCloudSlot,
  MyDevicesStandaloneCloudCard,
} from '@/components/settings/MyDevicesPanel';
import {
  openCloudComputerPage,
  type CloudComputerEntry,
} from '@/features/device-link/cloudComputerEntry';
import type { SshDeviceHostView } from '../../../shared/sshAccess';
import {
  hasActiveReconnectWindow,
  isCloudComputerTransitioning,
  isLikelyLostAuth,
  type CloudComputerMachine,
  type CloudComputerPowerAction,
} from '../../../shared/cloudComputer';
import { cloudMachineKind, hasFailedPower, type CloudMachineView } from './cloudMachineView';
import { CloudComputerReconnectDialog } from './CloudComputerReconnectDialog';
import { useCloudComputers } from './useCloudComputers';

type ConfirmState =
  | { kind: 'power'; machine: CloudComputerMachine; action: 'stop' | 'reboot'; displayName: string }
  | { kind: 'reinstall'; machine: CloudComputerMachine; displayName: string };

function locationLabel(machine: CloudComputerMachine, language: string): string {
  const isZh = language.toLowerCase().startsWith('zh');
  if (machine.location) {
    const primary = isZh
      ? machine.location.nameZh || machine.location.name
      : machine.location.name || machine.location.nameZh;
    if (primary) return primary;
  }
  return machine.region;
}

function specsShortLabel(
  machine: CloudComputerMachine,
  language: string,
  t: (k: string, o?: Record<string, unknown>) => string,
): string | null {
  const parts: string[] = [];
  if (machine.specs) {
    parts.push(
      t('cloudComputer.specs.compact', {
        cpu: machine.specs.cpu,
        ram: machine.specs.ramGb,
      }),
    );
  }
  const place = locationLabel(machine, language);
  if (place) parts.push(place);
  return parts.length > 0 ? parts.join(' · ') : null;
}

function specsDetailParts(
  machine: CloudComputerMachine,
  t: (k: string, o?: Record<string, unknown>) => string,
): string[] {
  if (!machine.specs) return [];
  const parts = [
    t('cloudComputer.specs.cpu', { count: machine.specs.cpu }),
    t('cloudComputer.specs.ram', { gb: machine.specs.ramGb }),
    t('cloudComputer.specs.disk', { gb: machine.specs.diskGb }),
  ];
  if (machine.specs.bandwidthMbps) {
    parts.push(t('cloudComputer.specs.bandwidth', { mbps: machine.specs.bandwidthMbps }));
  } else if (machine.specs.transferGb > 0) {
    parts.push(t('cloudComputer.specs.transfer', { gb: machine.specs.transferGb }));
  }
  return parts;
}

function systemParts(
  machine: CloudComputerMachine,
  language: string,
  t: (k: string, o?: Record<string, unknown>) => string,
): string[] {
  return [
    machine.runtime === 'host'
      ? t('cloudComputer.details.runtimeHost')
      : t('cloudComputer.details.runtimeDesktop'),
    locationLabel(machine, language),
  ].filter(Boolean);
}

function renewalLabel(
  machine: CloudComputerMachine,
  language: string,
  t: (k: string, o?: Record<string, unknown>) => string,
): string {
  const billing = machine.billing;
  if (billing?.lastCompanyPaid || machine.power?.companyFunded) return t('cloudComputer.billing.companyFunded');
  if (!billing) return t('cloudComputer.billing.monthly');
  const date = billing.termEnd ? new Date(billing.termEnd).toLocaleDateString(language) : null;
  if (billing.autoRenew) {
    return date
      ? t('cloudComputer.billing.autoRenewWithDate', { date })
      : t('cloudComputer.billing.autoRenewOn');
  }
  return date
    ? t('cloudComputer.billing.manualRenewWithDate', { date })
    : t('cloudComputer.billing.autoRenewOff');
}

function formatMonthlyPrice(
  machine: CloudComputerMachine,
  language: string,
  t: (k: string, o?: Record<string, unknown>) => string,
): string {
  const amount = new Intl.NumberFormat(language, {
    maximumFractionDigits: machine.monthlyPrice % 1 === 0 ? 0 : 2,
  }).format(machine.monthlyPrice);
  const symbol = machine.priceCurrency === 'CNY' ? '¥' : '$';
  return t('cloudComputer.billing.pricePerMonth', { price: `${symbol}${amount}` });
}

function effectivePowerState(
  machine: CloudComputerMachine,
  pendingAction: CloudComputerPowerAction | undefined,
): string | null {
  if (pendingAction === 'start') return 'starting';
  if (pendingAction === 'stop') return 'stopping';
  if (pendingAction === 'reboot') return 'rebooting';
  return machine.power?.state ?? null;
}

function machineStatusView(
  machine: CloudComputerMachine,
  pendingAction: CloudComputerPowerAction | undefined,
  deviceOnline: boolean,
  t: (k: string, o?: Record<string, unknown>) => string,
): { label: string; live: boolean; progress?: boolean } {
  const powerState = effectivePowerState(machine, pendingAction);
  if (machine.status === 'deleting') {
    return { label: t('cloudComputer.status.deleting'), live: false, progress: true };
  }
  if (machine.status === 'reinstalling') {
    return { label: t('cloudComputer.status.reinstalling'), live: false, progress: true };
  }
  if (
    machine.status === 'awaiting_delivery'
    || machine.status === 'queued'
    || machine.status === 'creating'
    || machine.status === 'awaiting_device'
  ) {
    return { label: t('cloudComputer.status.preparing'), live: false, progress: true };
  }
  if (machine.status === 'blocked') {
    return { label: t('cloudComputer.status.blocked'), live: false };
  }
  if (powerState === 'starting') {
    return { label: t('cloudComputer.status.starting'), live: false, progress: true };
  }
  if (powerState === 'stopping') {
    return { label: t('cloudComputer.status.stopping'), live: false, progress: true };
  }
  if (powerState === 'rebooting') {
    return { label: t('cloudComputer.status.rebooting'), live: false, progress: true };
  }
  if (powerState === 'stopped') {
    return { label: t('cloudComputer.status.stopped'), live: false };
  }
  if (hasActiveReconnectWindow(machine) && !deviceOnline) {
    return { label: t('cloudComputer.status.reconnecting'), live: false, progress: true };
  }
  if (isLikelyLostAuth(machine, deviceOnline)) {
    return { label: t('cloudComputer.status.offline'), live: false };
  }
  if (powerState === 'running' && deviceOnline) {
    return { label: t('cloudComputer.status.running'), live: true };
  }
  if (powerState === 'running') {
    return { label: t('cloudComputer.status.offline'), live: false };
  }
  return { label: t('cloudComputer.status.unknown'), live: false };
}

function machineKey(machine: CloudComputerMachine): string {
  return machine.deviceId ?? `cloud-computer:${machine.computerId ?? machine.id}`;
}

export function mergeCloudSlots(
  primary: MyDevicesCloudSlot | undefined,
  secondary: MyDevicesCloudSlot | undefined,
): MyDevicesCloudSlot | undefined {
  if (!primary) return secondary;
  if (!secondary) return primary;
  const pick = (deviceId: string): MyDevicesCloudSlot | undefined =>
    primary.isManaged(deviceId) ? primary : secondary.isManaged(deviceId) ? secondary : undefined;
  return {
    isManaged: (deviceId) => primary.isManaged(deviceId) || secondary.isManaged(deviceId),
    remoteDesktopReady: (deviceId) => pick(deviceId)?.remoteDesktopReady(deviceId) ?? true,
    remoteActionsReady: (deviceId) => pick(deviceId)?.remoteActionsReady?.(deviceId) ?? true,
    hideUniversalActions: (deviceId) => pick(deviceId)?.hideUniversalActions?.(deviceId) ?? false,
    hostUpdateComputerId: (deviceId) => pick(deviceId)?.hostUpdateComputerId?.(deviceId) ?? null,
    status: (deviceId) => primary.status(deviceId) ?? secondary.status(deviceId),
    titleBadge: (deviceId) => primary.titleBadge?.(deviceId) ?? secondary.titleBadge?.(deviceId) ?? null,
    subtitleMeta: (deviceId) => primary.subtitleMeta?.(deviceId) ?? secondary.subtitleMeta?.(deviceId) ?? null,
    displayName: (device) => primary.displayName?.(device) ?? secondary.displayName?.(device) ?? null,
    baseName: (device) => primary.baseName?.(device) ?? secondary.baseName?.(device) ?? null,
    order: (deviceId) => {
      if (primary.isManaged(deviceId) || primary.extraRows.some((r) => r.deviceId === deviceId)) {
        return primary.order?.(deviceId) ?? 0;
      }
      return 1_000_000 + (secondary.order?.(deviceId) ?? 0);
    },
    extras: (device) => primary.extras(device) ?? secondary.extras(device),
    headerActions: (device) => primary.headerActions?.(device) ?? secondary.headerActions?.(device) ?? null,
    menuItems: (device, place) =>
      primary.menuItems?.(device, place) ?? secondary.menuItems?.(device, place) ?? null,
    footer: (device) => primary.footer?.(device) ?? secondary.footer?.(device) ?? null,
    machine: (device) => primary.machine?.(device) ?? secondary.machine?.(device) ?? null,
    extraRows: [...primary.extraRows, ...secondary.extraRows],
    ...(primary.standaloneCards || secondary.standaloneCards
      ? {
          standaloneCards: [
            ...(primary.standaloneCards ?? []),
            ...(secondary.standaloneCards ?? []),
          ],
        }
      : {}),
    notice: primary.notice ?? secondary.notice,
    listError: primary.listError && secondary.listError
      ? <div className="flex flex-col gap-2">{primary.listError}{secondary.listError}</div>
      : primary.listError ?? secondary.listError,
    refresh: () => {
      primary.refresh?.();
      secondary.refresh?.();
    },
  };
}

export interface CloudComputerSlotProviderProps {
  enabled: boolean;
  entry: CloudComputerEntry | null;
  directory: readonly string[] | null;
  onlineDeviceIds: ReadonlySet<string>;
  sshHosts?: ReadonlyMap<string, SshDeviceHostView>;
  children: (result: {
    slot: MyDevicesCloudSlot | undefined;
    machinesCount: number;
  }) => ReactNode;
}

export function CloudComputerSlotProvider({
  enabled,
  entry,
  directory,
  onlineDeviceIds,
  sshHosts,
  children,
}: CloudComputerSlotProviderProps) {
  const { t, i18n } = useTranslation();
  const language = i18n?.language || 'en';
  const cloud = useCloudComputers({ enabled, onlineDeviceIds });
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [confirmLoading, setConfirmLoading] = useState(false);
  const [reconnectTargetId, setReconnectTargetId] = useState<string | null>(null);

  const toggleDetails = useCallback((key: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const openConsole = useCallback(() => {
    if (!entry) return;
    void openCloudComputerPage(entry, entry.action).catch(() => {
      toast.error(t('settings.remoteControl.cloudComputer.openFailed'));
    });
  }, [entry, t]);

  const executePower = useCallback(
    async (machine: CloudComputerMachine, action: CloudComputerPowerAction) => {
      const result = await cloud.runPower(machine, action);
      if (result.ok) {
        toast.success(t(`cloudComputer.power.requested.${action}`));
      } else if (result.code === 'STATE_CHANGED') {
        toast.error(t('cloudComputer.power.stateChanged'));
      } else if (result.code === 'RESULT_UNKNOWN') {
        toast.error(t('cloudComputer.operationResultUnknown'));
      } else if (result.code === 'PERMISSION_DENIED') {
        toast.error(t('cloudComputer.power.permissionDenied'));
      } else if (result.code === 'ACCOUNT_REAUTH_REQUIRED') {
        toast.error(t('logic.confirm.sessionExpiredDescription'));
      } else if (result.code === 'PRECONDITION_FAILED') {
        toast.error(t('ipcError.PRECONDITION_FAILED'));
      } else {
        toast.error(t('cloudComputer.power.failed'));
      }
      return result.ok;
    },
    [cloud, t],
  );

  const handleConfirmSubmit = useCallback(async () => {
    if (!confirmState || confirmLoading) return;
    if (confirmState.kind === 'reinstall') {
      setConfirmState(null);
      openConsole();
      return;
    }
    setConfirmLoading(true);
    try {
      await executePower(confirmState.machine, confirmState.action);
      setConfirmState(null);
    } finally {
      setConfirmLoading(false);
    }
  }, [confirmLoading, confirmState, executePower, openConsole]);

  const byDeviceId = useMemo(() => {
    const map = new Map<string, CloudComputerMachine>();
    for (const machine of cloud.machines) {
      if (machine.deviceId) map.set(machine.deviceId, machine);
    }
    return map;
  }, [cloud.machines]);

  const orderMap = useMemo(
    () => new Map(cloud.machines.map((machine, idx) => [machineKey(machine), idx] as const)),
    [cloud.machines],
  );

  const displayNameFor = useCallback(
    (machine: CloudComputerMachine, listedName?: string) => {
      const cleanListed = listedName?.trim();
      if (cleanListed) return cleanListed;
      const cleanName = machine.name?.trim();
      if (cleanName) return cleanName;
      const place = locationLabel(machine, language);
      return place ? t('cloudComputer.defaultNameWithPlace', { place }) : t('cloudComputer.badge');
    },
    [language, t],
  );

  const renderMenuItems = useCallback(
    (machine: CloudComputerMachine, displayName: string, place: DeviceMenuPlace = 'details') => {
      const key = machineKey(machine);
      const pending = cloud.pendingPower[machine.computerId ?? machine.id];
      const powerState = effectivePowerState(machine, pending);
      const isTransitioning = isCloudComputerTransitioning(machine) || Boolean(pending);
      const canControlPower = Boolean(machine.computerId && machine.power) && !isTransitioning && !cloud.powerSubmittingId;
      const isStopped = powerState === 'stopped';
      const isRunning = powerState === 'running';
      const canReconnectMachine = Boolean(machine.computerId && machine.reconnect) && isRunning;
      const expanded = expandedIds.has(key);
      const showDetailsToggle = place === 'details';
      const hasLeadingRows = isStopped || isRunning || canReconnectMachine || showDetailsToggle;
      if (!hasLeadingRows && !entry) return null;

      return (
        <>
          {isStopped && (
            <DropdownMenuItem
              disabled={!canControlPower}
              onSelect={() => void executePower(machine, 'start')}
            >
              <Play size={14} className="mr-2.5 shrink-0" aria-hidden />
              {t('cloudComputer.menu.start')}
            </DropdownMenuItem>
          )}
          {isRunning && (
            <>
              <DropdownMenuItem
                disabled={!canControlPower}
                onSelect={() => setConfirmState({ kind: 'power', machine, action: 'stop', displayName })}
              >
                <Power size={14} className="mr-2.5 shrink-0" aria-hidden />
                {t('cloudComputer.menu.stop')}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!canControlPower}
                onSelect={() => setConfirmState({ kind: 'power', machine, action: 'reboot', displayName })}
              >
                <RotateCw size={14} className="mr-2.5 shrink-0" aria-hidden />
                {t('cloudComputer.menu.reboot')}
              </DropdownMenuItem>
            </>
          )}
          {canReconnectMachine && (
            <DropdownMenuItem onSelect={() => setReconnectTargetId(machine.computerId ?? machine.id)}>
              <Link2 size={14} className="mr-2.5 shrink-0" aria-hidden />
              {t('cloudComputer.menu.reconnect')}
            </DropdownMenuItem>
          )}
          {showDetailsToggle && (
            <DropdownMenuItem onSelect={() => toggleDetails(key)}>
              <Info size={14} className="mr-2.5 shrink-0" aria-hidden />
              {expanded ? t('cloudComputer.details.collapse') : t('cloudComputer.details.expand')}
            </DropdownMenuItem>
          )}
          {entry && (
            <>
              {hasLeadingRows && <DropdownMenuSeparator />}
              <DropdownMenuItem onSelect={openConsole}>
                <ExternalLink size={14} className="mr-2.5 shrink-0" aria-hidden />
                {t('cloudComputer.menu.billing')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={openConsole}>
                <ExternalLink size={14} className="mr-2.5 shrink-0" aria-hidden />
                {t('cloudComputer.menu.resize')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => setConfirmState({ kind: 'reinstall', machine, displayName })}
              >
                <RotateCcw size={14} className="mr-2.5 shrink-0" aria-hidden />
                {t('cloudComputer.menu.reinstall')}
              </DropdownMenuItem>
              <DropdownMenuItem variant="danger" onSelect={openConsole}>
                <Trash2 size={14} className="mr-2.5 shrink-0" aria-hidden />
                {t('cloudComputer.menu.delete')}
              </DropdownMenuItem>
            </>
          )}
        </>
      );
    },
    [cloud.pendingPower, cloud.powerSubmittingId, entry, executePower, expandedIds, openConsole, t, toggleDetails],
  );

  const renderMenu = useCallback(
    (machine: CloudComputerMachine, displayName: string) => (
      <DropdownMenu>
        <Tip text={t('cloudComputer.menu.aria')}>
          <DropdownMenuTrigger asChild>
            <button
              data-settings-search-action="Open Cloud Computer management menu"
              type="button"
              aria-label={t('cloudComputer.menu.aria')}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-chip)]"
            >
              <MoreHorizontal size={16} aria-hidden />
            </button>
          </DropdownMenuTrigger>
        </Tip>
        <DropdownMenuContent align="end">{renderMenuItems(machine, displayName)}</DropdownMenuContent>
      </DropdownMenu>
    ),
    [renderMenuItems, t],
  );

  const renderInlineBanner = useCallback(
    (machine: CloudComputerMachine, deviceOnline: boolean): ReactNode => {
      const pending = cloud.pendingPower[machine.computerId ?? machine.id];
      const powerState = effectivePowerState(machine, pending);
      const isTransitioning = isCloudComputerTransitioning(machine) || Boolean(pending);
      const activeReconnect = hasActiveReconnectWindow(machine) && !deviceOnline;
      const likelyLostAuth = !activeReconnect && isLikelyLostAuth(machine, deviceOnline);
      const isStopped = powerState === 'stopped' && !isTransitioning;
      const powerFailed = machine.power?.failed === true && !isTransitioning;

      if (!isTransitioning && !activeReconnect && !likelyLostAuth && !isStopped && !powerFailed) {
        return null;
      }

      return (
        <div className="mt-3 flex flex-col gap-2 border-t border-[var(--border-default)] pt-3">
          {isTransitioning && (
            <div className="flex items-center gap-2 text-12 text-[var(--text-secondary)]">
              <Spinner size={13} />
              <span>{machineStatusView(machine, pending, deviceOnline, t).label}</span>
            </div>
          )}

          {isStopped && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface)] px-3 py-2">
              <span className="text-12 text-[var(--text-secondary)]">
                {t('cloudComputer.banner.stopped')}
              </span>
              {machine.computerId && machine.power && (
                <Button
                  data-settings-search-action="Start this Cloud Computer"
                  variant="primary"
                  size="sm"
                  compact
                  loading={cloud.powerSubmittingId === machine.computerId}
                  disabled={Boolean(cloud.powerSubmittingId)}
                  onClick={() => void executePower(machine, 'start')}
                >
                  <Play size={12} aria-hidden />
                  {t('cloudComputer.menu.start')}
                </Button>
              )}
            </div>
          )}

          {activeReconnect && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface)] px-3 py-2">
              <span className="flex items-center gap-2 text-12 text-[var(--text-secondary)]">
                <Spinner size={13} />
                <span>{t('cloudComputer.banner.reconnecting')}</span>
              </span>
              <Button
                data-settings-search-action="View Cloud Computer reconnect progress"
                variant="secondary"
                size="sm"
                compact
                onClick={() => setReconnectTargetId(machine.computerId ?? machine.id)}
              >
                {t('cloudComputer.banner.viewProgress')}
              </Button>
            </div>
          )}

          {likelyLostAuth && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface)] px-3 py-2">
              <span className="flex min-w-0 flex-1 items-start gap-2 text-12 text-[var(--text-secondary)]">
                <AlertTriangle size={14} className="mt-0.5 shrink-0 text-[var(--warning-accent)]" aria-hidden />
                <span>{t('cloudComputer.banner.likelyLostAuth')}</span>
              </span>
              <Button
                data-settings-search-action="Reconnect this Cloud Computer"
                variant="primary"
                size="sm"
                compact
                onClick={() => setReconnectTargetId(machine.computerId ?? machine.id)}
              >
                <Link2 size={12} aria-hidden />
                {t('cloudComputer.menu.reconnect')}
              </Button>
            </div>
          )}

          {powerFailed && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--error-border)] bg-[var(--surface)] px-3 py-2">
              <span className="text-12 text-[var(--error-fg)]">
                {t('cloudComputer.banner.powerFailed')}
              </span>
              <Button
                data-settings-search-action="Refresh Cloud Computer status"
                variant="secondary"
                size="sm"
                compact
                onClick={() => void cloud.refresh()}
              >
                <RefreshCw size={12} aria-hidden />
                {t('settings.devices.refresh')}
              </Button>
            </div>
          )}
        </div>
      );
    },
    [cloud, executePower, t],
  );

  const renderFooter = useCallback(
    (machine: CloudComputerMachine): ReactNode => {
      const key = machineKey(machine);
      const expanded = expandedIds.has(key);
      const sshView = machine.deviceId ? sshHosts?.get(machine.deviceId) : undefined;
      const renewalSummary = renewalLabel(machine, language, t);
      const systemText = systemParts(machine, language, t).join(' · ');

      const sshText = sshView
        ? sshView.state === 'ready'
          ? sshView.alias
            ? `ssh ${sshView.alias}`
            : t('cloudComputer.details.sshReady')
          : sshView.state === 'pending'
            ? t('cloudComputer.details.sshPending')
            : t('cloudComputer.details.sshUnavailable')
        : t('cloudComputer.details.sshNotConfigured');

      return (
        <div className="mt-3 border-t border-[var(--border-default)] pt-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-11 text-[var(--text-tertiary)]">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="font-medium text-[var(--text-secondary)]">
                {formatMonthlyPrice(machine, language, t)}
              </span>
              <span>·</span>
              <span>{renewalSummary}</span>
            </span>
            <span className="flex shrink-0 items-center gap-1">
              {entry && (
                <Button
                  data-settings-search-action="Open Cloud Computer billing page"
                  variant="secondary"
                  tone="quiet"
                  size="sm"
                  compact
                  onClick={openConsole}
                >
                  <span>{t('cloudComputer.menu.billing')}</span>
                  <ExternalLink size={11} aria-hidden />
                </Button>
              )}
              <Button
                data-settings-search-action="Toggle Cloud Computer details"
                variant="secondary"
                tone="quiet"
                size="sm"
                compact
                aria-expanded={expanded}
                onClick={() => toggleDetails(key)}
              >
                <span>{expanded ? t('cloudComputer.details.collapse') : t('cloudComputer.details.expand')}</span>
                {expanded ? <ChevronUp size={12} aria-hidden /> : <ChevronDown size={12} aria-hidden />}
              </Button>
            </span>
          </div>

          <Collapse open={expanded}>
            <dl className="mt-2.5 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--surface)] px-3 py-2.5 text-12">
              <dt className="text-[var(--text-tertiary)]">{t('cloudComputer.details.systemLabel')}</dt>
              <dd className="min-w-0 break-words text-[var(--text-primary)]">{systemText}</dd>
              <dt className="text-[var(--text-tertiary)]">{t('cloudComputer.details.specsLabel')}</dt>
              <dd className="min-w-0 break-words text-[var(--text-primary)]">{specsDetailParts(machine, t).join(' · ') || '—'}</dd>
              <dt className="text-[var(--text-tertiary)]">{t('cloudComputer.details.sshLabel')}</dt>
              <dd className="min-w-0 break-words text-[var(--text-primary)]">{sshText}</dd>
            </dl>
          </Collapse>
        </div>
      );
    },
    [entry, expandedIds, language, openConsole, sshHosts, t, toggleDetails],
  );

  const machineView = useCallback(
    (machine: CloudComputerMachine, displayName: string, online: boolean): CloudMachineView => {
      const pending = cloud.pendingPower[machine.computerId ?? machine.id];
      const power = effectivePowerState(machine, pending);
      const settled = !pending && !isCloudComputerTransitioning(machine);
      const controllable = Boolean(machine.computerId && machine.power) && settled;
      const running = controllable && power === 'running';
      const confirmPower = (action: 'stop' | 'reboot') => () =>
        setConfirmState({ kind: 'power', machine, action, displayName });
      return {
        kind: cloudMachineKind(machine, pending, online),
        powerFailed: hasFailedPower(machine, pending),
        submitting: Boolean(cloud.powerSubmittingId),
        price: formatMonthlyPrice(machine, language, t),
        renewal: renewalLabel(machine, language, t),
        specs: specsDetailParts(machine, t),
        system: systemParts(machine, language, t),
        ...(controllable && power === 'stopped' ? { start: () => void executePower(machine, 'start') } : {}),
        ...(running ? { stop: confirmPower('stop'), reboot: confirmPower('reboot') } : {}),
        ...(running && machine.reconnect
          ? { reconnect: () => setReconnectTargetId(machine.computerId ?? machine.id) }
          : {}),
        ...(entry
          ? { manage: openConsole, reinstall: () => setConfirmState({ kind: 'reinstall', machine, displayName }) }
          : {}),
        refresh: () => void cloud.refresh(),
      };
    },
    [cloud, entry, executePower, language, openConsole, t],
  );

  const slot = useMemo<MyDevicesCloudSlot | undefined>(() => {
    if (!enabled || (!cloud.error && cloud.machines.length === 0)) return undefined;

    const standaloneMachines = cloud.machines.filter(
      (machine) => !machine.deviceId || (directory !== null && !directory.includes(machine.deviceId)),
    );

    const standaloneCards: MyDevicesStandaloneCloudCard[] = standaloneMachines.map((machine) => {
      const key = machineKey(machine);
      const name = displayNameFor(machine);
      const pending = cloud.pendingPower[machine.computerId ?? machine.id];
      const status = machineStatusView(machine, pending, false, t);
      const meta = specsShortLabel(machine, language, t);
      const systemLabel =
        machine.runtime === 'host'
          ? t('cloudComputer.details.runtimeHost')
          : t('cloudComputer.details.runtimeDesktop');
      return {
        deviceId: key,
        name,
        live: status.live || Boolean(status.progress),
        progress: status.progress,
        statusLabel: status.label,
        specsMeta: meta,
        systemLabel,
        badge: (
          <Badge size="xs" tone="neutral">
            {t('cloudComputer.badge')}
          </Badge>
        ),
        headerActions: renderMenu(machine, name),
        menuItems: (place) => renderMenuItems(machine, name, place),
        extras: renderInlineBanner(machine, false),
        footer: renderFooter(machine),
        machine: machineView(machine, name, false),
      };
    });

    const standaloneRows = standaloneMachines.map((machine) => {
        const key = machineKey(machine);
        const name = displayNameFor(machine);
        const pending = cloud.pendingPower[machine.computerId ?? machine.id];
        const status = machineStatusView(machine, pending, false, t);
        const meta = specsShortLabel(machine, language, t);
        const subtitle = [meta, status.label].filter(Boolean).join(' · ');

        return {
          deviceId: key,
          node: (
            <>
              <div className="flex items-center gap-3">
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{
                    backgroundColor: status.progress
                      ? 'var(--remote-status-progress)'
                      : status.live
                        ? 'var(--remote-status-ready)'
                        : 'var(--remote-status-disconnected)',
                  }}
                  aria-hidden
                />
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-13 font-medium text-[var(--text-primary)]">
                      {name}
                    </span>
                    <Badge size="xs" tone="neutral">
                      {t('cloudComputer.badge')}
                    </Badge>
                  </div>
                  <span className="break-words text-11 text-[var(--text-tertiary)]">
                    {subtitle}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {renderMenu(machine, name)}
                </div>
              </div>
              {renderInlineBanner(machine, false)}
              {renderFooter(machine)}
            </>
          ),
        };
      });

    return {
      isManaged: (deviceId) => byDeviceId.has(deviceId),
      remoteDesktopReady: (deviceId) => {
        const machine = byDeviceId.get(deviceId);
        if (!machine) return true;
        if (machine.runtime === 'host') return false;
        const pending = cloud.pendingPower[machine.computerId ?? machine.id];
        return effectivePowerState(machine, pending) === 'running' && !isCloudComputerTransitioning(machine);
      },
      remoteActionsReady: (deviceId) => {
        const machine = byDeviceId.get(deviceId);
        if (!machine) return true;
        const pending = cloud.pendingPower[machine.computerId ?? machine.id];
        return effectivePowerState(machine, pending) === 'running' && !isCloudComputerTransitioning(machine);
      },
      hostUpdateComputerId: (deviceId) => {
        const machine = byDeviceId.get(deviceId);
        return machine?.runtime === 'host' ? (machine.computerId ?? machine.id) : null;
      },
      titleBadge: (deviceId) =>
        byDeviceId.has(deviceId) ? (
          <Badge size="xs" tone="neutral">
            {t('cloudComputer.badge')}
          </Badge>
        ) : null,
      subtitleMeta: (deviceId) => {
        const machine = byDeviceId.get(deviceId);
        return machine ? specsShortLabel(machine, language, t) : null;
      },
      status: (deviceId) => {
        const machine = byDeviceId.get(deviceId);
        if (!machine) return null;
        const pending = cloud.pendingPower[machine.computerId ?? machine.id];
        return machineStatusView(machine, pending, onlineDeviceIds.has(deviceId), t);
      },
      displayName: (device) => {
        const machine = byDeviceId.get(device.deviceId);
        return machine ? displayNameFor(machine, device.name) : null;
      },
      baseName: (device) => {
        const machine = byDeviceId.get(device.deviceId);
        return machine ? displayNameFor(machine, device.name) : null;
      },
      order: (deviceId) => orderMap.get(deviceId) ?? Number.MAX_SAFE_INTEGER,
      headerActions: (device) => {
        const machine = byDeviceId.get(device.deviceId);
        if (!machine) return null;
        return renderMenu(machine, displayNameFor(machine, device.name));
      },
      menuItems: (device, place) => {
        const machine = byDeviceId.get(device.deviceId);
        if (!machine) return null;
        return renderMenuItems(machine, displayNameFor(machine, device.name), place);
      },
      extras: (device) => {
        const machine = byDeviceId.get(device.deviceId);
        if (!machine) return null;
        return renderInlineBanner(machine, device.online);
      },
      footer: (device) => {
        const machine = byDeviceId.get(device.deviceId);
        if (!machine) return null;
        return renderFooter(machine);
      },
      machine: (device) => {
        const machine = byDeviceId.get(device.deviceId);
        if (!machine) return null;
        return machineView(machine, displayNameFor(machine, device.name), onlineDeviceIds.has(device.deviceId));
      },
      extraRows: standaloneRows,
      standaloneCards,
      notice: null,
      listError: cloud.error ? (
        <span className="inline-flex flex-wrap items-center justify-center gap-2">
          {t('cloudSettings.onboarding.readFailed')}
          <Button variant="secondary" size="sm" compact onClick={() => void cloud.refresh()}>
            {t('commonUi.retry')}
          </Button>
        </span>
      ) : null,
      refresh: () => void cloud.refresh(),
    };
  }, [
    byDeviceId,
    cloud,
    directory,
    displayNameFor,
    enabled,
    language,
    machineView,
    onlineDeviceIds,
    orderMap,
    renderFooter,
    renderInlineBanner,
    renderMenu,
    renderMenuItems,
    t,
  ]);

  const reconnectMachine = useMemo(
    () =>
      reconnectTargetId
        ? cloud.machines.find((m) => (m.computerId ?? m.id) === reconnectTargetId) ?? null
        : null,
    [cloud.machines, reconnectTargetId],
  );

  return (
    <>
      {children({ slot, machinesCount: cloud.machines.length })}

      <CloudComputerReconnectDialog
        open={Boolean(reconnectMachine)}
        machine={reconnectMachine}
        displayName={reconnectMachine ? displayNameFor(reconnectMachine) : ''}
        deviceOnline={Boolean(reconnectMachine?.deviceId && onlineDeviceIds.has(reconnectMachine.deviceId))}
        onOpenChange={(open) => {
          if (!open) setReconnectTargetId(null);
        }}
        onStartReconnect={cloud.requestReconnect}
      />

      <ConfirmDialog
        open={Boolean(confirmState)}
        onOpenChange={(open) => {
          if (!open && !confirmLoading) setConfirmState(null);
        }}
        title={
          confirmState?.kind === 'reinstall'
            ? t('cloudComputer.confirm.reinstallTitle', { name: confirmState.displayName })
            : confirmState?.kind === 'power' && confirmState.action === 'stop'
              ? t('cloudComputer.confirm.stopTitle', { name: confirmState.displayName })
              : confirmState?.kind === 'power'
                ? t('cloudComputer.confirm.rebootTitle', { name: confirmState.displayName })
                : ''
        }
        description={
          confirmState?.kind === 'reinstall'
            ? t('cloudComputer.confirm.reinstallDescription')
            : confirmState?.kind === 'power' && confirmState.action === 'stop'
              ? t('cloudComputer.confirm.stopDescription')
              : confirmState?.kind === 'power'
                ? t('cloudComputer.confirm.rebootDescription')
                : undefined
        }
        confirmText={
          confirmState?.kind === 'reinstall'
            ? t('cloudComputer.confirm.reinstallAction')
            : confirmState?.kind === 'power' && confirmState.action === 'stop'
              ? t('cloudComputer.menu.stop')
              : t('cloudComputer.menu.reboot')
        }
        confirmVariant={confirmState?.kind === 'reinstall' ? 'destructive' : 'default'}
        loading={confirmLoading}
        onConfirm={() => void handleConfirmSubmit()}
      />
    </>
  );
}
