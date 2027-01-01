import { ChevronLeft } from 'lucide-react';
import { useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { resolveActiveConnectionIssue } from '@/components/settings/myDevicesModel';
import { selfDeviceName } from '@/components/settings/deviceLabels';
import { useRemoteDesktopPermissions } from '@/components/settings/useRemoteDesktopPermissions';
import { useRemoteDesktopSetting } from '@/components/settings/useRemoteDesktopSetting';
import { Button } from '@/components/ui/button';
import { lastInputWasPointer } from '@/components/ui/tooltip';
import { deviceInstanceSuffixes, isDevelopmentDevice } from '@/features/device-link/deviceInstanceIdentity';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { useAppNotRunningDevices } from '@/features/device-link/appNotRunningDevicesStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { untrustedTransportDevicesStore } from '@/features/device-link/untrustedTransportDevicesStore';
import { useUpdateAll } from '@/features/remote-connection-v2/updateAll/useUpdateAll';
import { startVisibleInterval } from '@/hooks/useWindowVisible';
import { selectDeviceStatusPage, settleDeviceStatusDefault } from '../deviceStatusModalStore';
import { useDeviceWol } from '../useDeviceWol';
import { useRemoteDeviceControlState } from '../useRemoteDeviceControlState';
import { buildStatusDevices, statusVisitors, updatePlanDevices } from './buildStatusDevices';
import type { CloudSlotStore } from './cloudSlot';
import { DeviceDetail } from './DeviceDetail';
import { DeviceList } from './DeviceList';
import { NetworkDetail } from './NetworkDetail';
import { SelfDetail } from './SelfDetail';
import { StatusProvider, type StatusPage, type StatusSelf, type StatusShell, type StatusView } from './statusContext';
import {
  groupEntries,
  resolveListState,
  resolveSelfIssue,
  toEntry,
  updateMark,
  type StatusEntry,
  type StatusListState,
} from './statusModel';
import { UpdateDetail } from './UpdateDetail';
import { useStatusActions } from './useStatusActions';
import { useUpdateNow } from './useUpdateNow';
import './statusDevices.css';

const SELF_PAGE_POLL_MS = 2_000;
const SELF_PERMISSION_POLL_MS = 1_500;
const BACKGROUND_POLL_MS = 20_000;
const ACTIVITY_POLL_MS = 30_000;

export interface StatusScreenProps extends Omit<StatusShell, 'cloud'> {
  title: ReactNode;
  cloudSlots: CloudSlotStore;
  openPair(): void;
  openReleaseNotes(version: string): void;
}

const useIdStore = (store: Pick<typeof revokedDevicesStore, 'subscribe' | 'getSnapshot'>) =>
  useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

function useDefaultPage(page: StatusPage, list: StatusListState, entries: readonly StatusEntry[]): void {
  const unsettled = page.tab === 'devices' && page.deviceId === null && list !== 'loading';
  useEffect(() => {
    if (unsettled) settleDeviceStatusDefault(groupEntries(entries).attention[0]?.device.id ?? null);
  }, [entries, unsettled]);
}

function useLeaveMissingDevice(page: StatusPage, list: StatusListState, entryById: ReadonlyMap<string, StatusEntry>): void {
  const shownId = useRef<string | null>(null);
  const { deviceId } = page;
  const found = deviceId !== null && entryById.has(deviceId);
  useEffect(() => {
    if (found) shownId.current = deviceId;
    else if (deviceId !== null && shownId.current === deviceId && list === 'ready') selectDeviceStatusPage('this-device');
  }, [deviceId, found, list]);
}

const isShown = (element: HTMLElement | null): element is HTMLElement =>
  element !== null && element.getClientRects().length > 0;

const currentRow = (root: HTMLElement) => root.querySelector<HTMLElement>('[data-status-row][aria-current]');
const backButton = (root: HTMLElement) => root.querySelector<HTMLElement>('[data-status-back]');

const WITHOUT_RING: FocusOptions & { focusVisible: boolean } = { focusVisible: false };

export function focusStatusScreen(root: HTMLElement): void {
  const target = [currentRow(root), backButton(root)].find(isShown) ?? root;
  target.focus(lastInputWasPointer() ? WITHOUT_RING : undefined);
}

function hasFocusLeftBehind(root: HTMLElement): boolean {
  const focused = document.activeElement;
  return focused === null || focused.contains(root) || focused.matches('[data-status-row]:not([aria-current])');
}

function useFocusWithPage(ref: RefObject<HTMLElement | null>, { tab, deviceId, pane }: StatusPage): void {
  const shownPane = useRef(pane);
  const shownPage = useRef({ tab, deviceId });
  useEffect(() => {
    const paneChanged = shownPane.current !== pane;
    const pageChanged = shownPage.current.tab !== tab || shownPage.current.deviceId !== deviceId;
    shownPane.current = pane;
    shownPage.current = { tab, deviceId };
    const root = ref.current;
    if (!root) return;
    const paneTarget = pane === 'detail' ? backButton(root) : currentRow(root);
    if (paneChanged && isShown(paneTarget)) paneTarget.focus();
    else if (pageChanged && hasFocusLeftBehind(root)) focusStatusScreen(root);
  }, [deviceId, pane, ref, tab]);
}

function Detail({ page, entryById }: Pick<StatusView, 'page' | 'entryById'>) {
  const entry = page.deviceId ? entryById.get(page.deviceId) : undefined;
  if (page.tab === 'devices' && entry) return <DeviceDetail entry={entry} />;
  if (page.tab === 'network') return <NetworkDetail />;
  return page.tab === 'updates' ? <UpdateDetail /> : <SelfDetail />;
}

export function StatusScreen({ title, cloudSlots, openPair, openReleaseNotes, ...shell }: StatusScreenProps) {
  const { t } = useTranslation();
  const { signedIn, s, peerLinks, identityConflict, sshHosts, freshIds, v2 } = shell;
  const cloud = useSyncExternalStore(cloudSlots.subscribe, cloudSlots.read, cloudSlots.read);
  const devices = signedIn ? s.devices : null;
  const selectedId = shell.page.deviceId;
  const wol = useDeviceWol(devices, selectedId);
  const control = useRemoteDeviceControlState(devices, selectedId);
  const revokedByPeer = useIdStore(revokedDevicesStore);
  const unresponsive = useIdStore(unresponsiveDevicesStore);
  const untrusted = useIdStore(untrustedTransportDevicesStore);
  const appNotRunning = useAppNotRunningDevices();

  const { offlineTargetOf, wakePhaseById, wakeFailedIds } = wol;
  const base = useMemo(
    () => buildStatusDevices(
      {
        devices: devices ?? [],
        links: peerLinks.links,
        routes: peerLinks.agentNetRoutes ?? [],
        controlledBy: s.controlledBy,
        unresponsive,
        appNotRunning,
        untrusted,
        revokedByPeer,
        newIds: freshIds,
        cloud,
        sshHosts: sshHosts.hosts,
        wol: { offlineTargetOf, wakePhaseById, wakeFailedIds },
        activityById: control.activityById,
        viewerIds: control.activeLocalViewerIds,
      },
      t,
    ),
    [
      appNotRunning,
      cloud,
      control.activeLocalViewerIds,
      control.activityById,
      devices,
      freshIds,
      offlineTargetOf,
      peerLinks,
      revokedByPeer,
      s.controlledBy,
      sshHosts.hosts,
      t,
      unresponsive,
      untrusted,
      wakeFailedIds,
      wakePhaseById,
    ],
  );

  const selfView = devices?.find((device) => device.isSelf) ?? null;
  const selfName = selfView ? selfDeviceName(selfView) : t('settings.devices.thisDevice');
  const version = window.electronAPI.appVersion || selfView?.appVersion?.trim() || null;
  const plannedDevices = useMemo(() => updatePlanDevices(base, cloud), [base, cloud]);
  const update = useUpdateAll({
    active: true,
    watched: shell.page.tab === 'updates',
    devices: plannedDevices,
    selfVersion: version,
    selfName,
  });
  const updateNow = useUpdateNow(update);

  const entries = useMemo(
    () => base.map((device) => toEntry({ ...device, update: updateMark(update.plan, device.id) }, t)),
    [base, t, update.plan],
  );
  const entryById = useMemo(() => new Map(entries.map((entry) => [entry.device.id, entry])), [entries]);
  const visitors = signedIn ? statusVisitors(s.controlledBy, (id) => entryById.get(id)?.device.actionName) : [];

  const connectionIssue = resolveActiveConnectionIssue(s.linkStatus, s.connectionIssue);
  const knownIssue = s.stateKnown
    ? resolveSelfIssue({
      linkStatus: s.linkStatus,
      issue: connectionIssue,
      twin: identityConflict !== null,
      standby: s.standby,
      untrustedEnrollment: v2.enabled && v2.identityRefusedReason === 'enrollment-untrusted',
    })
    : 'connecting';
  const issue = signedIn ? knownIssue : null;
  const list = resolveListState({
    signedIn,
    stateKnown: s.stateKnown,
    hasDevices: devices !== null,
    failed: s.listError !== null || s.listDenied,
    linkStatus: s.linkStatus,
    issue,
  });

  const onDevicePage = shell.page.tab === 'devices' && selectedId !== null && entryById.has(selectedId);
  const page: StatusPage = shell.page.tab !== 'devices' || onDevicePage
    ? shell.page
    : { ...shell.page, tab: 'this-device', deviceId: null };
  const onSelfPage = page.tab === 'this-device';
  const allowed = signedIn && s.enabled;
  const desktop = useRemoteDesktopSetting({
    active: signedIn,
    intervalMs: onSelfPage ? SELF_PAGE_POLL_MS : BACKGROUND_POLL_MS,
  });
  const permissions = useRemoteDesktopPermissions({
    active: allowed && desktop.enabled && !desktop.isWindows && !desktop.windowsSupport,
    intervalMs: onSelfPage ? SELF_PERMISSION_POLL_MS : BACKGROUND_POLL_MS,
  });
  const self: StatusSelf = {
    device: selfView,
    name: selfName,
    suffix: selfView ? deviceInstanceSuffixes(devices ?? []).get(selfView.deviceId) : undefined,
    development: selfView !== null && isDevelopmentDevice(selfView),
    version,
    issue,
    rejoinable: connectionIssue?.kind === 'device-removed' && connectionIssue.rejoinable === true,
    allowed,
    permissionGap: allowed && desktop.enabled && permissions.missing.length > 0,
  };

  const { actions, dialogs } = useStatusActions({
    s,
    accountKey: shell.accountKey,
    cloud,
    cloudEntry: shell.cloudEntry,
    entryById,
    wol,
    control,
    update,
    updateNow,
    visitors,
    openPair,
    openReleaseNotes,
  });

  const root = useRef<HTMLDivElement>(null);
  useFocusWithPage(root, page);
  useDefaultPage(shell.page, list, entries);
  useLeaveMissingDevice(shell.page, list, entryById);

  const { refreshActive } = control;
  useEffect(() => startVisibleInterval(refreshActive, ACTIVITY_POLL_MS), [refreshActive]);

  const finishedUpdate = useRef({ done: false, dismiss: update.dismissFinished });
  useEffect(() => {
    finishedUpdate.current = { done: update.plan.phase === 'done', dismiss: update.dismissFinished };
  }, [update.dismissFinished, update.plan.phase]);
  useEffect(
    () => () => {
      if (finishedUpdate.current.done) finishedUpdate.current.dismiss();
    },
    [],
  );

  const view: StatusView = {
    ...shell,
    cloud,
    page,
    list,
    self,
    visitors,
    entries,
    entryById,
    wol,
    control,
    update,
    askingUpdateIds: updateNow.askingIds,
    desktop,
    permissions,
    actions,
  };

  return (
    <StatusProvider value={view}>
      <div ref={root} className="status-devices h-full min-h-0 w-full bg-[var(--surface)]">
        <div data-pane={page.pane} className="status-devices-panes h-full min-h-0">
          <DeviceList title={title} />
          <section
            key={`${page.tab}:${page.deviceId ?? ''}`}
            data-testid={`device-status-page-${page.tab}`}
            className="status-devices-detail min-h-0 min-w-0 overflow-y-auto [scrollbar-gutter:stable]"
          >
            <div className="status-devices-body">
              <div className="status-devices-back z-raised">
                <Button
                  variant="secondary"
                  tone="quiet"
                  compact
                  data-status-back=""
                  className="-ml-2.5 pl-1.5"
                  onClick={actions.back}
                >
                  <ChevronLeft size={16} aria-hidden />
                  {t('statusDevices.list.back')}
                </Button>
              </div>
              <Detail page={page} entryById={entryById} />
            </div>
          </section>
        </div>
      </div>
      {dialogs}
    </StatusProvider>
  );
}
