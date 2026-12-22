import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import {
  ArrowUpCircle,
  Clock3,
  ExternalLink,
  Moon,
  Settings,
  SlidersHorizontal,
  Sun,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import type { MyDevicesCloudSlot } from '@/components/settings/MyDevicesPanel';
import { SETTINGS_HINT, SETTINGS_ROW_LABEL_CLASS } from '@/components/ui/settings-rows';
import type { CloudInstanceView, CloudMaintenanceView } from '../../../shared/cloudInstanceControl';
import type { CloudInstanceFeed } from './CloudInstanceSection';
import { CloudMaintenanceDialog } from './CloudMaintenanceDialog';
import { remoteControlReturnPath } from './cloudInstancesLink';
import {
  canChangeInstancePower,
  instanceStatus,
  instanceUpgrading,
  upgradeOutcome,
} from './instanceState';
import { byShownName, cloudBaseName, cloudDisplayName } from './instanceName';
import { InlineRetry, useBlockRetry } from './blockRetry';
import {
  useCloudInstances,
  type CloudInstancesApi,
  type PowerNote,
  type PowerPending,
} from './useCloudInstances';
import { isCloudDeviceId } from '@cindy/device-link';
import { cloudInstancesApi } from './cloudBridge';
import type { CloudSettingsRendererApi } from '../../../shared/cloudSettingsClient';
import { RemotePiKernelCard } from './RemotePiKernelCard';


type Translate = (key: string, values?: Record<string, string | number>) => string;

const muted = 'text-11 leading-[1.5] text-[var(--text-tertiary)]';
const row = 'flex items-center justify-between gap-3 py-4';

function RowText({ label, hint }: { label: string; hint: string }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className={SETTINGS_ROW_LABEL_CLASS}>{label}</span>
      {hint && <span className={SETTINGS_HINT}>{hint}</span>}
    </span>
  );
}

const requestedState = (view: CloudInstanceView, pending: PowerPending | undefined) =>
  pending?.deviceId === view.deviceId &&
  view.desiredState !== (pending.action === 'wake' ? 'running' : 'stopped')
    ? pending.action === 'wake'
      ? 'starting'
      : 'stopping'
    : undefined;

const upgradeQueued = (view: CloudInstanceView, linkOffline: boolean) =>
  upgradeOutcome(view, linkOffline)?.kind === 'queued';
const lifecycleStatus = (view: CloudInstanceView) =>
  instanceStatus({ ...view, upgradeOperation: null, upgradeState: 'idle' });

const cardStatus = (view: CloudInstanceView, linkOffline: boolean, pending?: PowerPending) =>
  requestedState(view, pending) ??
  (upgradeQueued(view, linkOffline)
    ? lifecycleStatus(view)
    : instanceUpgrading(view, linkOffline)
      ? 'upgrading'
      : instanceStatus(view));

const instanceStatusText = (
  view: CloudInstanceView,
  linkOffline: boolean,
  t: Translate,
  pending?: PowerPending,
) => {
  const requested = requestedState(view, pending);
  if (requested) return t(`cloudSettings.instance.state.${requested}`);
  if (view.loginRequired)
    return t(
      `cloudSettings.onboarding.${view.desiredState === 'stopped' ? 'asleepNeedsLogin' : 'needsLogin'}`,
    );
  const state = cardStatus(view, linkOffline);
  if (state === 'upgrading') return t('cloudSettings.instance.cardUpdating');
  return t(`cloudSettings.instance.state.${state}`);
};
const cardDot = (view: CloudInstanceView, linkOffline: boolean, pending?: PowerPending) => {
  const state = cardStatus(view, linkOffline, pending);
  return {
    live: state === 'running' && !view.loginRequired,
    progress: state === 'upgrading',
  };
};

export function AdmittedCloudDeviceDirectory({
  directory,
  names,
  offline,
  devicesOpen,
  children,
}: {
  directory: readonly string[] | null;
  names?: ReadonlyMap<string, string>;
  offline: readonly string[];
  devicesOpen: boolean;
  children(cloud: MyDevicesCloudSlot): ReactNode;
}) {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const api = useMemo<CloudInstancesApi & Pick<CloudSettingsRendererApi, 'instanceRead'>>(
    cloudInstancesApi,
    [],
  );
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const openSettings = useCallback(
    (deviceId: string) =>
      navigate(`/cloud-settings?${new URLSearchParams({ deviceId })}`, {
        state: { returnTo: remoteControlReturnPath(devicesOpen) },
      }),
    [devicesOpen, navigate],
  );
  const cloud = useCloudInstances(api, openSettings);
  const listRetry = useBlockRetry({
    failed: cloud.error === 'readFailed',
    failures: cloud.failures,
    retry: () => void cloud.load(),
  });
  const statusUnreadable = cloud.error === 'readFailed' && listRetry.exhausted;
  const [listReading, setListReading] = useState(false);
  const [powerRetrying, setPowerRetrying] = useState<string | null>(null);
  const rereadList = () => {
    if (listReading) return;
    setListReading(true);
    void cloud.load().finally(() => {
      if (mounted.current) setListReading(false);
    });
  };
  const statusRetry = (
    <InlineRetry onRetry={rereadList} disabled={cloud.busy} loading={listReading} />
  );
  const unreadableFor = (view: CloudInstanceView) =>
    statusUnreadable || cloud.powerNote(view.deviceId)?.kind === 'unreadable';
  const [maintenanceFor, setMaintenanceFor] = useState<string | null>(null);
  const maintenanceOpener = useRef<HTMLElement | null>(null);
  const openMaintenance = useCallback((deviceId: string, opener: HTMLElement | null) => {
    maintenanceOpener.current = opener;
    setMaintenanceFor(deviceId);
  }, []);
  const [policies, setPolicies] = useState<ReadonlyMap<string, CloudMaintenanceView | null>>(
    new Map(),
  );
  const storePolicy = useCallback((deviceId: string, policy: CloudMaintenanceView | null) => {
    if (mounted.current) setPolicies((before) => new Map(before).set(deviceId, policy));
  }, []);
  const readPolicy = useCallback(
    async (deviceId: string) => {
      storePolicy(deviceId, (await api.instanceRead({ deviceId })).maintenance);
    },
    [api, storePolicy],
  );
  const live = useMemo(
    () =>
      (cloud.instances ?? [])
        .filter((view) => view.desiredState !== 'deleted')
        .map((view) => ({ ...view, maintenance: policies.get(view.deviceId) ?? null })),
    [cloud.instances, policies],
  );
  const byDevice = new Map(live.map((view) => [view.deviceId, view]));
  const baseName = (view: CloudInstanceView, listedName?: string) =>
    cloudBaseName(t, view.deviceId, names?.get(view.deviceId) ?? listedName, view);
  const nameSources = [
    ...[...(names ?? new Map<string, string>())].map(([deviceId, listed]) => {
      const view = byDevice.get(deviceId);
      return { deviceId, name: view ? baseName(view, listed) : listed };
    }),
    ...live
      .filter((view) => !names?.has(view.deviceId))
      .map((view) => ({ deviceId: view.deviceId, name: baseName(view) })),
  ];
  const name = (view: CloudInstanceView, listedName?: string) =>
    cloudDisplayName(view.deviceId, baseName(view, listedName), nameSources);
  const shownPlace = new Map(
    [...live]
      .sort((a, b) => byShownName(name(a), name(b)))
      .map((view, index) => [view.deviceId, index] as const),
  );
  const linkOffline = (deviceId: string) =>
    offline.includes(deviceId) || (directory !== null && !directory.includes(deviceId));
  const shownPending = (deviceId: string) =>
    cloud.powerNote(deviceId)?.kind === 'unreadable' ? undefined : cloud.powerPending(deviceId);
  const underWay = useRef(new Set<string>());
  const announceEnded = (view: CloudInstanceView, ended: string | undefined) => {
    const shown = name(view);
    if (ended === 'done')
      toast.success(
        t('cloudSettings.instance.toastUpgraded', {
          name: shown,
          version: view.version ?? view.latestVersion ?? '',
        }),
        { duration: 5000 },
      );
    else if (ended === 'failed')
      toast.error(t('cloudSettings.instance.toastUpgradeFailed', { name: shown }), {
        action: {
          label: t('cloudSettings.instance.viewUpdate'),
          onClick: () => setMaintenanceFor(view.deviceId),
        },
      });
  };
  const openDialog = useRef(maintenanceFor);
  openDialog.current = maintenanceFor;
  useEffect(() => {
    for (const view of live) {
      const outcome = upgradeOutcome(view, linkOffline(view.deviceId));
      if (outcome?.kind === 'queued' || outcome?.kind === 'updating') {
        underWay.current.add(view.deviceId);
        continue;
      }
      if (!underWay.current.delete(view.deviceId) || openDialog.current === view.deviceId) continue;
      announceEnded(view, outcome?.kind);
    }
  }, [live, offline, directory]);
  const actionsOf = (view: CloudInstanceView, displayName: string): InstanceActionHandlers => ({
    model: instanceActions(view, linkOffline(view.deviceId), {
      busy: cloud.busy,
      listError: !!cloud.error,
      pending: cloud.powerPending(view.deviceId),
      note: cloud.powerNote(view.deviceId),
    }),
    onOpenSettings: () => openSettings(view.deviceId),
    onOpenMaintenance: (opener) => openMaintenance(view.deviceId, opener),
    onPower: () => void cloud.power(view, displayName),
    onReloadPower: () => void cloud.reloadPower(view.deviceId),
    retryingPower: powerRetrying === view.deviceId,
    onRetryPower: () => {
      if (powerRetrying) return;
      setPowerRetrying(view.deviceId);
      void cloud.power(view, displayName, { confirmed: true }).finally(() => {
        if (mounted.current) setPowerRetrying(null);
      });
    },
  });
  const headerActions = (view: CloudInstanceView, displayName: string) => (
    <CloudHeaderActions deviceId={view.deviceId} {...actionsOf(view, displayName)} />
  );
  const openerOf = (deviceId: string): RefObject<HTMLElement | null> => ({
    get current() {
      const opener = maintenanceOpener.current;
      return opener?.isConnected
        ? opener
        : document.querySelector<HTMLElement>(`[data-cloud-updates-opener="${deviceId}"]`);
    },
  });
  const controls = (view: CloudInstanceView, displayName: string) => (
    <>
      <CloudInstanceControls
        key={view.instanceId}
        view={view}
        name={displayName}
        {...actionsOf(view, displayName)}
        reload={async () => {
          await Promise.all([readPolicy(view.deviceId), cloud.load()]);
        }}
        onPolicySaved={(policy) => storePolicy(view.deviceId, policy)}
        onHurry={() => cloud.hurry()}
        busy={cloud.busy}
        listError={!!cloud.error}
        waiting={cloud.waiting === view.deviceId}
        onLogin={() => void cloud.act(view.deviceId)}
        maintenanceOpen={maintenanceFor === view.deviceId}
        onMaintenanceOpenChange={(open) => setMaintenanceFor(open ? view.deviceId : null)}
        opener={openerOf(view.deviceId)}
      />
      {!linkOffline(view.deviceId) && cardDot(view, false, shownPending(view.deviceId)).live && (
        <RemotePiKernelCard key={`pi-kernel:${view.instanceId}`} deviceId={view.deviceId} />
      )}
    </>
  );
  const unlisted = directory === null ? [] : live.filter((view) => !directory.includes(view.deviceId));
  return (
    <>
      {children({
        isManaged: (deviceId) =>
          isCloudDeviceId(deviceId) && (cloud.instances === null || byDevice.has(deviceId)),
        hideUniversalActions: (deviceId) =>
          isCloudDeviceId(deviceId) && (cloud.instances === null || byDevice.has(deviceId)),
        titleBadge: (deviceId) =>
          isCloudDeviceId(deviceId) && (cloud.instances === null || byDevice.has(deviceId)) ? (
            <Badge size="xs" tone="neutral">
              {t('cloudSettings.instance.retiredBadge')}
            </Badge>
          ) : null,
        remoteDesktopReady: (deviceId) => {
          const view = byDevice.get(deviceId);
          return (
            !view ||
            (cardStatus(view, linkOffline(deviceId), shownPending(deviceId)) === 'running' &&
              !view.loginRequired)
          );
        },
        status: (deviceId) => {
          if (cloud.instances === null && isCloudDeviceId(deviceId))
            return statusUnreadable
              ? { label: t('cloudSettings.instance.statusUnreadable'), live: false, action: statusRetry }
              : { label: t('cloudSettings.instance.statusLoading'), live: false, pending: true };
          const view = byDevice.get(deviceId);
          if (!view) return null;
          if (unreadableFor(view))
            return { label: t('cloudSettings.instance.statusUnreadable'), live: false, action: statusRetry };
          if (
            linkOffline(deviceId) &&
            !view.loginRequired &&
            cardStatus(view, true, shownPending(deviceId)) === 'running'
          )
            return null;
          return {
            label: instanceStatusText(view, linkOffline(deviceId), t, shownPending(deviceId)),
            ...cardDot(view, linkOffline(deviceId), shownPending(deviceId)),
          };
        },
        displayName: (device) => {
          const view = byDevice.get(device.deviceId);
          return view ? name(view, device.name) : null;
        },
        baseName: (device) => {
          const view = byDevice.get(device.deviceId);
          return view ? baseName(view, device.name) : null;
        },
        order: (deviceId) => shownPlace.get(deviceId) ?? Number.MAX_SAFE_INTEGER,
        extras: (device) => {
          const view = byDevice.get(device.deviceId);
          return view ? controls(view, name(view, device.name)) : null;
        },
        headerActions: (device: { deviceId: string; name: string }) => {
          const view = byDevice.get(device.deviceId);
          return view ? headerActions(view, name(view, device.name)) : null;
        },
        extraRows: [
          ...unlisted.map((view) => ({
              deviceId: view.deviceId,
              node: (
                <>
                  <div className="flex items-center gap-3">
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        !unreadableFor(view) && cardDot(view, true, shownPending(view.deviceId)).live
                          ? 'bg-[var(--remote-status-ready)]'
                          : 'bg-[var(--remote-status-disconnected)]'
                      }`}
                      aria-hidden
                    />
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-13 font-medium text-[var(--text-primary)]">
                          {name(view)}
                        </span>
                        <Badge size="xs" tone="neutral">
                          {t('cloudSettings.instance.retiredBadge')}
                        </Badge>
                      </div>
                      <span className="flex flex-wrap items-center gap-x-1">
                        <span className="break-words text-11 text-[var(--text-tertiary)]">
                          {[
                            view.version && `Linux · Cindy ${view.version}`,
                            unreadableFor(view)
                              ? t('cloudSettings.instance.statusUnreadable')
                              : instanceStatusText(view, true, t, shownPending(view.deviceId)),
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                        {unreadableFor(view) && statusRetry}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {headerActions(view, name(view))}
                    </div>
                  </div>
                  {controls(view, name(view))}
                </>
              ),
            })),
        ],
        standaloneCards: unlisted.map((view) => {
          const displayName = name(view);
          const unreadable = unreadableFor(view);
          const status = cardDot(view, true, shownPending(view.deviceId));
          return {
            deviceId: view.deviceId,
            name: displayName,
            live: !unreadable && status.live,
            progress: !unreadable && status.progress,
            statusLabel: unreadable
              ? t('cloudSettings.instance.statusUnreadable')
              : instanceStatusText(view, true, t, shownPending(view.deviceId)),
            systemLabel: view.version ? 'Linux · Cindy ' + view.version : null,
            badge: <Badge size="xs" tone="neutral">{t('cloudSettings.instance.retiredBadge')}</Badge>,
            headerActions: headerActions(view, displayName),
            extras: <>{unreadable && statusRetry}{controls(view, displayName)}</>,
          };
        }),
        notice:
          cloud.error && cloud.error !== 'readFailed'
            ? t(cloud.error.startsWith('cloudSettings.') ? cloud.error : `cloudSettings.onboarding.${cloud.error}`)
            : null,
        listError:
          statusUnreadable && !live.length ? (
            <span className="inline-flex flex-wrap items-center justify-center gap-2">
              {t('cloudSettings.onboarding.readFailed')}
              <Button
                variant="secondary"
                size="sm"
                compact
                disabled={cloud.busy}
                loading={listReading}
                onClick={rereadList}
              >
                {t('commonUi.retry')}
              </Button>
            </span>
          ) : null,
        refresh: rereadList,
      })}
    </>
  );
}

function instanceActions(
  view: CloudInstanceView,
  linkOffline: boolean,
  list: {
    busy: boolean;
    listError: boolean;
    pending?: PowerPending;
    note?: PowerNote;
  },
) {
  const upgrading = instanceUpgrading(view, linkOffline);
  const outcome = upgradeOutcome(view, linkOffline);
  const queued = outcome?.kind === 'queued';
  const state = queued ? lifecycleStatus(view) : upgrading ? 'upgrading' : instanceStatus(view);
  const running = state === 'running';
  const asleep = view.desiredState === 'stopped';
  const loginWake = !!(view.loginRequired && asleep && view.loginWakeSupported);
  return {
    upgrading: state === 'upgrading',
    queued,
    running,
    asleep,
    loginWake,
    powerRequested: !!list.pending && list.note?.kind !== 'unreadable',
    recoveryHint: state === 'error' && !view.loginRequired,
    changing:
      (!!list.pending && list.note?.kind !== 'unreadable') ||
      (!view.loginRequired && ['starting', 'stopping', 'upgrading'].includes(state)),
    updateAvailable: view.updateAvailable && !view.upgradeOperation?.active,
    updateMark: queued
      ? 'badgeScheduled'
      : upgrading
      ? 'badgeUpdating'
      : outcome?.kind === 'failed'
        ? 'upgradeFailed'
        : view.updateAvailable && !view.upgradeOperation?.active
          ? 'updateBadge'
          : null,
    linkOffline,
    showInstance: !view.loginRequired,
    showPower: !loginWake,
    powerReasonKey:
      queued || upgrading ? (asleep ? 'wakeAfterUpdate' : 'sleepAfterUpdate') : null,
    settingsReasonKey:
      view.loginRequired || running
        ? null
        : state === 'upgrading'
          ? 'settingsUpgrading'
          : state === 'asleep'
            ? 'settingsWakeFirst'
            : 'settingsNotRunning',
    powerDisabled:
      list.busy ||
      list.listError ||
      upgrading ||
      !canChangeInstancePower(view),
    note: list.note,
  };
}
type InstanceActions = ReturnType<typeof instanceActions>;
type InstanceActionHandlers = {
  model: InstanceActions;
  onOpenSettings(): void;
  onOpenMaintenance(opener: HTMLElement | null): void;
  onPower(): void;
  onReloadPower(): void;
  onRetryPower(): void;
  retryingPower: boolean;
};

const headerIcon =
  'relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--text-primary)] hover:bg-[var(--surface-chip)] aria-disabled:cursor-default aria-disabled:opacity-40 aria-disabled:hover:bg-transparent';
const menuEntry =
  'relative inline-flex h-11 w-[26px] shrink-0 items-center justify-center text-[var(--text-primary)] before:pointer-events-none before:absolute before:left-1/2 before:top-1/2 before:h-[26px] before:w-[26px] before:-translate-x-1/2 before:-translate-y-1/2 before:rounded-full before:content-[""] hover:before:bg-[var(--surface-chip)] aria-expanded:before:bg-[var(--surface-chip)]';
const glyph = (icon: ReactNode, marked = false) => (
  <span className="relative inline-flex">
    {icon}
    {marked && (
      <span
        aria-hidden
        className="absolute -right-[3px] -top-[3px] size-1.5 rounded-full bg-[var(--status-bar-accent)]"
      />
    )}
  </span>
);

const HeaderIcon = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & { label: string; reason?: string | null; inactive?: boolean }
>(function HeaderIcon({ label, reason, inactive, onClick, children, ...rest }, ref) {
  const reasonId = useId();
  return (
    <Tip text={reason ? `${label} · ${reason}` : label}>
      <button
        ref={ref}
        type="button"
        aria-label={label}
        aria-disabled={inactive || undefined}
        aria-describedby={reason ? reasonId : undefined}
        className={headerIcon}
        onClick={(event) => {
          if (!inactive) onClick?.(event);
        }}
        {...rest}
      >
        {children}
        {reason && (
          <span id={reasonId} className="sr-only">
            {reason}
          </span>
        )}
      </button>
    </Tip>
  );
});

function CloudHeaderActions({
  deviceId,
  model,
  onOpenSettings,
  onOpenMaintenance,
  onPower,
}: InstanceActionHandlers & { deviceId: string }) {
  const { t } = useTranslation();
  const trInstance = (key: string) => t(`cloudSettings.instance.${key}`);
  const settingsReason = model.settingsReasonKey && trInstance(model.settingsReasonKey);
  const powerReason = model.powerReasonKey && trInstance(model.powerReasonKey);
  const powerLabel = trInstance(model.asleep ? 'wake' : 'sleep');
  const PowerIcon = model.asleep ? Sun : Moon;
  const menuButton = useRef<HTMLButtonElement>(null);
  const dialogOpening = useRef(false);
  const powerChanging = model.powerRequested;
  const manage = trInstance('manage');
  return (
    <span data-cloud-header-actions="menu" className="inline-flex shrink-0 items-center">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <HeaderIcon
            ref={menuButton}
            className={menuEntry}
            data-cloud-updates-opener={deviceId}
            label={manage}
          >
            {glyph(<SlidersHorizontal size={16} className="relative" />, model.updateAvailable)}
          </HeaderIcon>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          onCloseAutoFocus={(event) => {
            if (dialogOpening.current) event.preventDefault();
            dialogOpening.current = false;
          }}
        >
          {model.showInstance && (
            <>
              <DropdownMenuItem disabled={!model.running} onSelect={onOpenSettings}>
                <Settings size={14} className="mr-2.5 shrink-0" aria-hidden />
                <span className="flex min-w-0 flex-col">
                  {t('cloudSettings.onboarding.openSettings')}
                  {settingsReason && <span className={muted}>{settingsReason}</span>}
                </span>
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => {
                  dialogOpening.current = true;
                  onOpenMaintenance(menuButton.current);
                }}
              >
                {model.upgrading ? (
                  <Spinner size={14} className="mr-2.5 shrink-0" />
                ) : model.queued ? (
                  <Clock3 size={14} className="mr-2.5 shrink-0" aria-hidden />
                ) : (
                  <ArrowUpCircle size={14} className="mr-2.5 shrink-0" aria-hidden />
                )}
                {trInstance('updates')}
                {model.updateMark && (
                  <span className="ml-auto pl-3 text-12 text-[var(--text-secondary)]">
                    {trInstance(model.updateMark)}
                  </span>
                )}
              </DropdownMenuItem>
            </>
          )}
          {model.showPower && (
            <DropdownMenuItem disabled={model.powerDisabled || model.changing} onSelect={onPower}>
              {powerChanging ? (
                <Spinner size={14} className="mr-2.5 shrink-0" />
              ) : (
                <PowerIcon size={14} className="mr-2.5 shrink-0" aria-hidden />
              )}
              <span className="flex min-w-0 flex-col">
                {powerLabel}
                {powerReason && <span className={muted}>{powerReason}</span>}
              </span>
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}

function CloudInstanceControls({
  view,
  name,
  model,
  reload,
  onPolicySaved,
  onHurry,
  busy,
  listError,
  waiting,
  onLogin,
  onRetryPower,
  retryingPower,
  maintenanceOpen,
  onMaintenanceOpenChange,
  opener,
}: InstanceActionHandlers & {
  view: CloudInstanceView;
  name: string;
  reload(): Promise<void>;
  onPolicySaved(policy: CloudMaintenanceView): void;
  onHurry(): void;
  busy: boolean;
  listError: boolean;
  waiting: boolean;
  onLogin(): void;
  maintenanceOpen: boolean;
  onMaintenanceOpenChange(open: boolean): void;
  opener: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const tr = (key: string, values?: Record<string, string | number>) =>
    t(`cloudSettings.onboarding.${key}`, values);
  const trInstance = (key: string) => t(`cloudSettings.instance.${key}`);
  const feed: CloudInstanceFeed = {
    view,
    reload,
    onPolicySaved,
    linkOffline: model.linkOffline,
    hurry: onHurry,
  };
  const dialog = (
    <CloudMaintenanceDialog
      open={maintenanceOpen}
      onOpenChange={onMaintenanceOpenChange}
      deviceId={view.deviceId}
      name={name}
      feed={feed}
      opener={opener}
    />
  );
  if (
    !view.loginRequired &&
    model.note?.kind !== 'notTaken' &&
    model.note?.kind !== 'refused' &&
    !model.recoveryHint
  )
    return dialog;
  return (
    <div
      className="mt-3 flex flex-col gap-2 border-t border-[var(--border-default)] pt-3"
      data-cloud-instance={view.deviceId}
    >
      {view.loginRequired && (
        <div className={cn(row, 'flex-wrap pt-0')}>
          <span className="flex min-w-0 flex-1 basis-48">
            <RowText
              label={tr('identity')}
              hint={tr(
                waiting
                  ? 'waitingLogin'
                  : view.loginWakeSupported
                    ? 'recoveryDescription'
                    : 'loginDescription',
                { name },
              )}
            />
          </span>
          <Button
            size="sm"
            disabled={
              busy ||
              listError ||
              model.powerRequested ||
              !!view.upgradeOperation?.active ||
              !!view.resourceChanging ||
              view.upgradeState === 'verifying'
            }
            onClick={onLogin}
          >
            <ExternalLink size={14} />
            {tr(model.loginWake ? 'wakeAndLogin' : waiting ? 'reopenLogin' : 'initialize')}
          </Button>
        </div>
      )}
      {model.recoveryHint && <p className={muted}>{trInstance('errorRecovery')}</p>}
      {model.note?.kind === 'notTaken' && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className="text-11 leading-[1.5] text-[var(--error-fg)]">
            {trInstance(`${model.note.action}NotTaken`)}
          </p>
          <Button
            variant="secondary"
            size="sm"
            compact
            loading={retryingPower}
            disabled={busy || model.powerDisabled}
            onClick={onRetryPower}
          >
            {t('commonUi.retry')}
          </Button>
        </div>
      )}
      {model.note?.kind === 'refused' && model.note.refusal && (
        <p role="alert" className="text-11 leading-[1.5] text-[var(--error-fg)]">
          {t(model.note.refusal)}
        </p>
      )}
      {dialog}
    </div>
  );
}
