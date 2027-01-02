import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { isAtLeastVersion } from '@/features/device-link/cloudHostUpdate';
import { mayBeOwnDownload, probePeerUpdate } from '@/features/remote-connection-v2/peerAppUpdate';
import { readCloudHostUpdate } from '@/features/remote-connection-v2/updateAll/cloudHostUpdates';
import { readIdleSeconds } from '@/features/remote-connection-v2/updateAll/updateQueueHost';
import type { UpdateQueueTarget } from '@/features/remote-connection-v2/updateAll/updateQueueState';
import type { UpdateAll } from '@/features/remote-connection-v2/updateAll/useUpdateAll';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { isCloudHostUpdateInProgress } from '../../../../shared/cloudComputer';
import {
  NO_RESTART_IMPACT,
  describeRestartImpact,
  runningWork,
  type RestartImpact,
  type RestartPresence,
} from './restartImpact';
import type { StatusDevice, StatusVisitor } from './statusModel';

const log = createLogger('useUpdateNow');
const RECENT_USE_SECONDS = 600;

type Check =
  | { kind: 'ready'; target: UpdateQueueTarget; impact: RestartImpact }
  | { kind: 'moving' | 'current' | 'failed' };

async function readPresence(deviceId: string): Promise<RestartPresence> {
  const idleSeconds = await readIdleSeconds(deviceId);
  if (idleSeconds === null) return 'unknown';
  return idleSeconds < RECENT_USE_SECONDS ? 'recent' : 'away';
}

function sessionImpact(device: StatusDevice): Pick<RestartImpact, 'mine' | 'others'> {
  return {
    mine: device.viewerOpen || device.sessions.some((session) => session.mine),
    others: device.sessions.filter((session) => !session.mine).map((session) => session.name),
  };
}

async function checkCloudHost(device: StatusDevice, target: UpdateQueueTarget, cloudId: string): Promise<Check> {
  const status = await readCloudHostUpdate(cloudId);
  if (!status) return { kind: 'failed' };
  if (isCloudHostUpdateInProgress(status.operation?.status)) return { kind: 'moving' };
  const to = status.available ? status.latest?.version : undefined;
  if (!to) return { kind: 'failed' };
  if (isAtLeastVersion(device.version, to)) return { kind: 'current' };
  const busy = device.busy || device.tasks > 0;
  return {
    kind: 'ready',
    target: { ...target, to },
    impact: { ...NO_RESTART_IMPACT, ...sessionImpact(device), work: busy ? 'cloud' : 'none' },
  };
}

async function checkPeer(device: StatusDevice, target: UpdateQueueTarget): Promise<Check> {
  const entry = await probePeerUpdate(device.id, { force: true, observedVersion: device.version });
  if (entry.kind === 'updating' && !mayBeOwnDownload(entry)) return { kind: 'moving' };
  if (entry.kind === 'up-to-date') return { kind: 'current' };
  if (entry.kind !== 'available' && entry.kind !== 'updating') return { kind: 'failed' };
  const activity = entry.kind === 'available' ? entry : { busy: device.busy, activeTaskCount: device.tasks };
  const idleBlockedBy = entry.kind === 'available' ? entry.idleBlockedBy : undefined;
  const sessions = sessionImpact(device);
  const tasksMayHidePresence = idleBlockedBy === 'tasks' && !sessions.mine && sessions.others.length === 0;
  const presence = idleBlockedBy === undefined || tasksMayHidePresence
    ? await readPresence(device.id)
    : idleBlockedBy === 'person' ? 'recent' : idleBlockedBy === 'unknown' ? 'unknown' : 'away';
  return {
    kind: 'ready',
    target: { ...target, from: entry.currentVersion, to: entry.targetVersion },
    impact: {
      ...sessions,
      work: runningWork(activity),
      presence,
      password: entry.policy?.unattendedInstallSupported === false,
    },
  };
}

export interface UpdateNow {
  askingIds: ReadonlySet<string>;
  ask(device: StatusDevice, target: UpdateQueueTarget): void;
  askSelf(visitors: readonly StatusVisitor[]): void;
}

export function useUpdateNow({ plan, updateNow, retry, installSelf }: UpdateAll): UpdateNow {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [askingIds, setAskingIds] = useState<ReadonlySet<string>>(() => new Set());
  const busyIds = useRef(new Set<string>());
  const closed = useRef(new AbortController());

  useEffect(() => {
    const controller = new AbortController();
    closed.current = controller;
    return () => controller.abort();
  }, []);

  const agreed = useCallback(
    (title: string, impact: RestartImpact): Promise<boolean> => {
      const lines = describeRestartImpact(impact, t);
      if (lines.length === 0) return Promise.resolve(true);
      return confirm(
        {
          title,
          content: (
            <div className="flex flex-col gap-2 text-13 leading-[1.55] text-[var(--confirm-desc)]">
              {lines.map((line) => <p key={line}>{line}</p>)}
            </div>
          ),
          describeContent: true,
          confirmText: t('statusDevices.update.action.now'),
          layer: 'modal-nested',
        },
        closed.current.signal,
      );
    },
    [confirm, t],
  );

  const ask = useCallback(
    (device: StatusDevice, target: UpdateQueueTarget) => {
      if (busyIds.current.has(device.id)) return;
      const { signal } = closed.current;
      const mark = (busy: boolean) => {
        if (busy) busyIds.current.add(device.id);
        else busyIds.current.delete(device.id);
        if (!signal.aborted) setAskingIds(new Set(busyIds.current));
      };
      const name = device.actionName;
      const run = async () => {
        const check = target.cloudId
          ? await checkCloudHost(device, target, target.cloudId)
          : await checkPeer(device, target);
        if (signal.aborted) return;
        if (check.kind === 'current') toast.info(t('settings.remoteControl.v2.peerUpdate.toast.noUpdate', { name }));
        if (check.kind === 'failed') toast.error(t('settings.remoteControl.v2.peerUpdate.toast.failed', { name }));
        if (check.kind === 'moving') retry([device.id]);
        if (check.kind !== 'ready') return;
        const title = t('statusDevices.update.confirm.title', { name, version: check.target.to });
        if (!(await agreed(title, check.impact)) || signal.aborted) return;
        updateNow(check.target, { force: check.impact.work === 'cloud' });
      };
      mark(true);
      void run()
        .catch((error: unknown) => {
          log.warn('update check broke off', error);
          if (!signal.aborted) toast.error(t('settings.remoteControl.v2.peerUpdate.toast.failed', { name }));
        })
        .finally(() => mark(false));
    },
    [agreed, retry, t, updateNow],
  );

  const { tasks, hasBackgroundWork } = plan.self;
  const askSelf = useCallback(
    (visitors: readonly StatusVisitor[]) => {
      const { signal } = closed.current;
      const work = tasks > 0 || hasBackgroundWork ? { tasks, background: hasBackgroundWork } : 'none';
      const impact: RestartImpact = { ...NO_RESTART_IMPACT, others: visitors.map(({ name }) => name), work };
      void agreed(t('settings.remoteControl.v2.peerUpdate.confirm.selfTitle'), impact).then((ok) => {
        if (ok && !signal.aborted) void installSelf();
      });
    },
    [agreed, hasBackgroundWork, installSelf, t, tasks],
  );

  return { askingIds, ask, askSelf };
}
