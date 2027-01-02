import { useSyncExternalStore } from 'react';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { deviceLinkReadCode } from '@/lib/deviceLinkReadError';
import type { RemoteSessionStatus } from './remoteProjectsStore';

export type TaskReadFailure = 'timeout' | 'disconnected' | 'upgrading' | 'invalid' | 'unknown';

export interface TaskRead {
  readonly deviceId: string;
  readonly status: RemoteSessionStatus;
  readonly lastSuccessAt: number | null;
  readonly failure: TaskReadFailure | null;
  readonly recoveredAt: number | null;
}

export function taskReadFailure(error: unknown): TaskReadFailure {
  switch (deviceLinkReadCode(error)) {
    case 'DEVICE_LINK_TIMEOUT': return 'timeout';
    case 'DEVICE_LINK_NOT_CONNECTED':
    case 'DEVICE_LINK_DEVICE_OFFLINE':
    case 'CINDY_UPSTREAM_DISCONNECTED':
    case 'REMOTE_DAEMON_STOPPED': return 'disconnected';
    case 'CINDY_APP_UPGRADING':
    case 'CINDY_DAEMON_UPGRADING': return 'upgrading';
    default: return 'unknown';
  }
}

const reads = new Map<string, Partial<Record<RemoteSessionStatus, TaskRead>>>();

function readsForDevice(deviceId: string) {
  let entry = reads.get(deviceId);
  if (!entry) {
    entry = {};
    reads.set(deviceId, entry);
  }
  return entry;
}

export function captureTaskReadGrant(deviceId: string): () => boolean {
  const entry = readsForDevice(deviceId);
  return () => reads.get(deviceId) === entry;
}

const revocationListeners = new Set<(deviceId: string) => void>();

export function subscribeTaskReadRevocation(listener: (deviceId: string) => void): () => void {
  revocationListeners.add(listener);
  return () => revocationListeners.delete(listener);
}

export function reportTaskReadRevocation(deviceId: string): void {
  for (const listener of revocationListeners) listener(deviceId);
}

const listeners = new Set<() => void>();
let notices: readonly TaskRead[] = [];
const recoveryTimers = new Map<TaskRead, ReturnType<typeof setTimeout>>();

function publish(next: readonly TaskRead[]): void {
  notices = next;
  for (const listener of listeners) listener();
}

function removeNotices(matches: (read: TaskRead) => boolean): readonly TaskRead[] {
  return notices.filter((read) => {
    if (!matches(read)) return true;
    clearTimeout(recoveryTimers.get(read));
    recoveryTimers.delete(read);
    return false;
  });
}

export function getTaskRead(deviceId: string, status: RemoteSessionStatus): TaskRead | undefined {
  return reads.get(deviceId)?.[status];
}

export function recordTaskRead(deviceId: string, status: RemoteSessionStatus, failure: TaskReadFailure | null): void {
  const previous = getTaskRead(deviceId, status);
  const now = Date.now();
  const read: TaskRead = {
    deviceId, status, failure,
    lastSuccessAt: failure ? previous?.lastSuccessAt ?? null : now,
    recoveredAt: !failure && previous?.failure ? now : null,
  };
  readsForDevice(deviceId)[status] = read;
  if (failure === (previous?.failure ?? null)) return;
  const remaining = removeNotices((entry) => entry.deviceId === deviceId && entry.status === status);
  if (read.recoveredAt !== null) {
    recoveryTimers.set(read, setTimeout(() => {
      recoveryTimers.delete(read);
      publish(notices.filter((entry) => entry !== read));
    }, 6000));
  }
  publish([...remaining, read]);
}

export function clearTaskReads(deviceId?: string): void {
  if (deviceId === undefined) reads.clear();
  else reads.delete(deviceId);
  const remaining = removeNotices((read) => deviceId === undefined || read.deviceId === deviceId);
  if (remaining.length !== notices.length) publish(remaining);
}

subscribeDataOwnerGeneration(() => clearTaskReads());

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTaskReadNotices(): readonly TaskRead[] {
  return useSyncExternalStore(subscribe, () => notices);
}
