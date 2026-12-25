import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { getDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getCurrentAuthDeviceId, useCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { toast } from '@/lib/toast';
import type { DeviceRejoinHints } from '../../../shared/deviceLinkIpc';

type Directory = Awaited<ReturnType<typeof window.electronAPI.deviceLink.listDevices>>;
type Snapshot = {
  owner: DataOwnerGeneration;
  deviceId: string;
  until: number;
  monotonicUntil: number;
  hints: DeviceRejoinHints;
};

export interface RejoinGuidance {
  message: string;
  notify: (variant: 'warning' | 'error') => void;
}

const key = 'settings.remoteControl.v2';

export function rejoinMessage(t: TFunction, hints?: DeviceRejoinHints | 'denied'): string {
  if (!hints) return t(`${key}.refusedRejoinRequiresRemoval`);
  const steps = t(`${key}.rejoinGuide.steps`);
  if (hints === 'denied') return [t(`${key}.rejoinGuide.denied`), steps].join('\n');
  if (!hints.target) return [t(`${key}.rejoinGuide.ambiguous`), steps].join('\n');
  const lines: string[] = [];
  const names = (values: string[]) => values.slice(0, 3).map(name => `“${name}”`).join(' / ');
  if (hints.phones.length) lines.push(t(`${key}.rejoinGuide.phone`, { names: names(hints.phones) }));
  if (hints.computers.length) lines.push(t(`${key}.rejoinGuide.computer`, { names: names(hints.computers) }));
  if (!lines.length) {
    lines.push(t(hints.uncertain ? `${key}.rejoinGuide.unknown` : `${key}.rejoinGuide.offline`));
    lines.push(t(`${key}.rejoinGuide.connect`));
  }
  lines.push(t(`${key}.rejoinGuide.target`, { name: hints.target }));
  return lines.join('\n');
}

function read(value: Snapshot | 'denied' | undefined) {
  if (!value || value === 'denied') return value;
  return value.owner === getDataOwnerGeneration() && value.deviceId === getCurrentAuthDeviceId()
      && Date.now() < value.until && performance.now() < value.monotonicUntil ? value.hints : undefined;
}

export function useRejoinGuidance(active: boolean, owner: DataOwnerGeneration) {
  const { t } = useTranslation();
  const deviceId = useCurrentAuthDeviceId();
  const [snapshot, setSnapshot] = useState<Snapshot | 'denied'>();
  const notice = useRef<string | undefined>(undefined);
  const latest = useRef<Snapshot | 'denied' | undefined>(undefined);

  const record = useCallback((directory?: Directory | 'denied', started = Date.now(), mono = performance.now()) => {
    if (!directory || directory === 'denied') {
      latest.current = directory;
      setSnapshot(directory);
      return;
    }
    const id = getCurrentAuthDeviceId();
    const current = getDataOwnerGeneration();
    const budget = Math.min(30_000, directory.displayBudget?.remainingMs ?? 0);
    if (!current.dataOwnerId || !id || directory.accountDirectory !== true || directory.partial || directory.stale
      || !directory.rejoinHints || !directory.devices.some(row => row.isSelf && row.deviceId === id)
      || !Number.isFinite(budget) || budget <= 0) {
      setSnapshot(undefined);
      return;
    }
    setSnapshot({ owner: current, deviceId: id, until: started + budget, monotonicUntil: mono + budget, hints: directory.rejoinHints });
  }, []);

  const current = active && (snapshot === 'denied' || (snapshot?.owner === owner && snapshot.deviceId === deviceId))
    ? snapshot : undefined;
  const message = rejoinMessage(t, read(current));
  useLayoutEffect(() => {
    latest.current = current;
    if (notice.current) toast.update(notice.current, message);
    if (!current || current === 'denied') return;
    const timer = setTimeout(() => setSnapshot(undefined),
      Math.max(0, Math.min(current.until - Date.now(), current.monotonicUntil - performance.now())));
    return () => clearTimeout(timer);
  }, [current, message]);
  useLayoutEffect(() => {
    setSnapshot(undefined);
    return () => {
      latest.current = undefined;
      if (notice.current) {
        toast.update(notice.current, t(`${key}.refusedRejoinRequiresRemoval`));
        toast.dismiss(notice.current);
        notice.current = undefined;
      }
    };
  }, [active, deviceId, owner, t]);

  const notify = useCallback((variant: 'warning' | 'error') => {
    if (owner !== getDataOwnerGeneration()) return;
    const text = rejoinMessage(t, read(latest.current));
    if (notice.current) toast.dismiss(notice.current);
    notice.current = toast[variant](text, { title: t('settings.remoteControl.v2.rejoinGuide.reason') });
  }, [owner, t]);

  return { guidance: { message, notify }, record };
}
