import type { AutoUpdateWindow } from '@cindy/device-link';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { startVisibleInterval } from '@/hooks/useWindowVisible';
import { toast } from '@/lib/toast';
import {
  SELF_UPDATE_TARGET_ID,
  askPeerUpdateStatus,
  isNonDevAppVersion,
  peerUpdateStore,
  probePeerUpdate,
  startPeerUpdate,
  updatePeerAutoUpdatePolicy,
} from '../peerAppUpdate';
import { cloudHostUpdateStore, readCloudHostUpdate } from './cloudHostUpdates';
import { buildUpdatePlan, updateTargets, type UpdatePlan, type UpdatePlanDevice } from './updatePlan';
import {
  continueQueueWithoutLost,
  deferQueueSelf,
  dismissFinishedQueueItems,
  retryQueueItems,
  skipQueueItems,
  startQueue,
  stopQueue,
  updateQueueTargetNow,
  type UpdateQueueState,
  type UpdateQueueTarget,
} from './updateQueueState';
import { changeUpdateQueue, useUpdateQueue } from './updateQueueStore';

export const UPDATE_CHECK_INTERVAL_MS = 10 * 60_000;
export const UPDATE_CHECK_WATCHED_INTERVAL_MS = 60_000;
const CHECK_CONCURRENCY = 4;

type UpdateCheck =
  | { kind: 'app'; id: string; version: string | null }
  | { kind: 'cloud'; id: string };

export function updateChecks(devices: readonly UpdatePlanDevice[], selfVersion: string | null): UpdateCheck[] {
  return [
    ...(isNonDevAppVersion(selfVersion)
      ? [{ kind: 'app' as const, id: SELF_UPDATE_TARGET_ID, version: selfVersion }]
      : []),
    ...devices.flatMap((device): UpdateCheck[] => {
      if (device.cloudId) return [{ kind: 'cloud', id: device.cloudId }];
      const reachable = device.online && !device.block && !device.silent && isNonDevAppVersion(device.version);
      return reachable ? [{ kind: 'app', id: device.id, version: device.version }] : [];
    }),
  ];
}

export async function runUpdateChecks(
  checks: readonly UpdateCheck[],
  options: { force: true } | { maxAgeMs: number },
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const waiting = [...checks];
  const work = async () => {
    for (let check = waiting.shift(); check && isCurrent(); check = waiting.shift()) {
      if (check.kind === 'cloud') await readCloudHostUpdate(check.id, 'force' in options ? {} : options);
      else await probePeerUpdate(check.id, { ...options, observedVersion: check.version });
    }
  };
  await Promise.all(Array.from({ length: CHECK_CONCURRENCY }, work));
}

export interface AutoUpdatePatch {
  autoRelaunchOnIdle?: boolean;
  autoUpdateWindow?: AutoUpdateWindow | null;
}

export interface UpdateAll {
  plan: UpdatePlan;
  entries: ReturnType<typeof peerUpdateStore.getSnapshot>['entries'];
  cloud: ReturnType<typeof cloudHostUpdateStore.getSnapshot>;
  rechecking: boolean;
  installingSelf: boolean;
  recheck(): Promise<void>;
  startAll(): void;
  stop(): void;
  retry(ids: readonly string[]): void;
  continueWithoutLost(): void;
  skip(ids: readonly string[]): void;
  updateNow(target: UpdateQueueTarget, options?: { force?: boolean }): void;
  dismissFinished(): void;
  installSelf(): Promise<void>;
  installSelfWhenIdle(): Promise<void>;
  cancelSelfIdleInstall(): Promise<void>;
  setAutoUpdate(ids: readonly string[], patch: AutoUpdatePatch): Promise<boolean>;
}

export function updateErrorKey(code: string | undefined): string {
  switch (code) {
    case 'PEER_APP_UPDATE_VERSION_CHANGED':
      return 'settings.remoteControl.v2.peerUpdate.toast.versionChanged';
    case 'PEER_APP_UPDATE_NO_UPDATE':
      return 'settings.remoteControl.v2.peerUpdate.toast.noUpdate';
    case 'PEER_APP_UPDATE_BUSY':
      return 'settings.remoteControl.v2.peerUpdate.toast.busy';
    default:
      return 'settings.remoteControl.v2.peerUpdate.toast.failed';
  }
}

const changeExisting = (update: (state: UpdateQueueState) => UpdateQueueState | null) =>
  changeUpdateQueue((state) => (state ? update(state) : state));

export function useUpdateAll(input: {
  active: boolean;
  watched: boolean;
  devices: readonly UpdatePlanDevice[];
  selfVersion: string | null;
  selfName: string;
}): UpdateAll {
  const { t } = useTranslation();
  const { active, watched, devices, selfVersion, selfName } = input;
  const queue = useUpdateQueue();
  const { entries } = useSyncExternalStore(peerUpdateStore.subscribe, peerUpdateStore.getSnapshot);
  const cloud = useSyncExternalStore(cloudHostUpdateStore.subscribe, cloudHostUpdateStore.getSnapshot);
  const [rechecking, setRechecking] = useState(false);
  const [installingSelf, setInstallingSelf] = useState(false);

  const plan = useMemo(
    () => buildUpdatePlan({
      devices,
      selfVersion,
      selfEntry: entries.get(SELF_UPDATE_TARGET_ID),
      entries,
      cloud,
      queue,
    }),
    [cloud, devices, entries, queue, selfVersion],
  );
  const latest = useRef({ plan, devices, selfVersion, selfName });
  useEffect(() => {
    latest.current = { plan, devices, selfVersion, selfName };
  }, [devices, plan, selfName, selfVersion]);

  const checksKey = JSON.stringify(updateChecks(devices, selfVersion));
  useEffect(() => {
    if (!active) return;
    const checks = JSON.parse(checksKey) as UpdateCheck[];
    const intervalMs = watched ? UPDATE_CHECK_WATCHED_INTERVAL_MS : UPDATE_CHECK_INTERVAL_MS;
    let current = true;
    const stop = startVisibleInterval(
      () => void runUpdateChecks(checks, { maxAgeMs: intervalMs / 2 }, () => current),
      intervalMs,
      { immediate: true },
    );
    return () => {
      current = false;
      stop();
    };
  }, [active, checksKey, watched]);

  const recheck = useCallback(async () => {
    setRechecking(true);
    try {
      await runUpdateChecks(updateChecks(latest.current.devices, latest.current.selfVersion), { force: true });
    } finally {
      setRechecking(false);
    }
  }, []);

  const startAll = useCallback(() => {
    const { self } = latest.current.plan;
    const selfDue = self.state === 'pending' && self.from ? { from: self.from, to: self.to } : null;
    const targets = updateTargets(latest.current.plan);
    changeUpdateQueue((state) => startQueue(state, { targets, self: selfDue }, Date.now()));
  }, []);

  const installSelf = useCallback(async () => {
    const { self } = latest.current.plan;
    if (!self.from || !self.to) return;
    const name = latest.current.selfName;
    setInstallingSelf(true);
    try {
      const result = await startPeerUpdate(SELF_UPDATE_TARGET_ID, self.to, self.from, () => {
        toast.error(t('settings.remoteControl.v2.peerUpdate.toast.failed', { name }));
      });
      if (!result.ok) toast.error(t(updateErrorKey(result.code), { name }));
    } finally {
      setInstallingSelf(false);
    }
  }, [t]);

  const installSelfWhenIdle = useCallback(async () => {
    const { self } = latest.current.plan;
    if (!self.to) return;
    const answer = await askPeerUpdateStatus(SELF_UPDATE_TARGET_ID, {
      action: 'install',
      expectedVersion: self.to,
      whenIdle: true,
    });
    if (answer.ok) changeExisting(deferQueueSelf);
    else toast.error(t(updateErrorKey(answer.code), { name: latest.current.selfName }));
  }, [t]);

  const cancelSelfIdleInstall = useCallback(async () => {
    const answer = await askPeerUpdateStatus(SELF_UPDATE_TARGET_ID, { action: 'cancel-idle-install' });
    if (!answer.ok) toast.error(t('settings.about.autoUpdateSaveFailed'));
  }, [t]);

  const setAutoUpdate = useCallback(async (ids: readonly string[], patch: AutoUpdatePatch) => {
    const results = await Promise.all(ids.map((id) => updatePeerAutoUpdatePolicy(id, patch)));
    return results.every((result) => result.ok);
  }, []);

  return {
    plan,
    entries,
    cloud,
    rechecking,
    installingSelf,
    recheck,
    startAll,
    stop: useCallback(() => changeExisting((state) => stopQueue(state, Date.now())), []),
    retry: useCallback((ids) => changeExisting((state) => retryQueueItems(state, ids, Date.now())), []),
    continueWithoutLost: useCallback(() => changeExisting(continueQueueWithoutLost), []),
    skip: useCallback((ids) => changeExisting((state) => skipQueueItems(state, ids, Date.now())), []),
    updateNow: useCallback(
      (target, options = {}) =>
        changeUpdateQueue((state) => updateQueueTargetNow(state, target, options, Date.now())),
      [],
    ),
    dismissFinished: useCallback(() => changeExisting(dismissFinishedQueueItems), []),
    installSelf,
    installSelfWhenIdle,
    cancelSelfIdleInstall,
    setAutoUpdate,
  };
}
