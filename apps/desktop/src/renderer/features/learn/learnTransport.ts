import { isSharedTaskPeer } from '@cindy/device-link';

import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { extractIpcError } from '@/utils/ipcError';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';

import type { LearnEventPayload } from '../../../shared/learnTypes';

type FullLearn = typeof window.electronAPI.learn;

export interface RoutableLearn {
  listRuns: FullLearn['listRuns'];
  getProposalDiff: FullLearn['getProposalDiff'];
  apply: FullLearn['apply'];
  discard: FullLearn['discard'];
  cancel: FullLearn['cancel'];
}

function resolveDeviceId(contextSessionId: string | null | undefined): string | undefined {
  return getStickySessionDeviceId(contextSessionId);
}

export function learnApiFor(contextSessionId: string | null | undefined, options?: { pinAction: true }): RoutableLearn {
  const pinned = options?.pinAction ? {
    deviceId: resolveDeviceId(contextSessionId), owner: getDataOwnerGeneration(),
  } : undefined;
  const t =
    (channel: string, local: (...args: never[]) => unknown) =>
    (...args: unknown[]): Promise<unknown> => {
      if (pinned && !isDataOwnerGenerationCurrent(pinned.owner)) {
        return Promise.reject(new Error('[OWNER_CHANGED] Active account changed'));
      }
      const deviceId = pinned ? pinned.deviceId : resolveDeviceId(contextSessionId);
      if (!deviceId) return Promise.resolve(local(...(args as never[])));
      if (channel === 'learn:list-runs' && isSharedTaskPeer(deviceId)) {
        return Promise.resolve({ ready: true, runs: [] });
      }
      return window.electronAPI.deviceLink.invoke(deviceId, channel, args);
    };
  const localApi = window.electronAPI.learn;
  return {
    listRuns: t('learn:list-runs', localApi.listRuns) as FullLearn['listRuns'],
    getProposalDiff: t('learn:get-proposal-diff', localApi.getProposalDiff) as FullLearn['getProposalDiff'],
    apply: t('learn:apply', localApi.apply) as FullLearn['apply'],
    discard: t('learn:discard', localApi.discard) as FullLearn['discard'],
    cancel: t('learn:cancel', localApi.cancel) as FullLearn['cancel'],
  };
}

export function isLearnResultUnknown(error: unknown): boolean {
  const code = extractIpcError(error)?.code;
  return code === 'RESULT_UNKNOWN' || code === 'REMOTE_RESULT_UNKNOWN';
}

export async function readLearnRunAfterUnknown(
  api: RoutableLearn, error: unknown, runId: string,
) {
  if (!isLearnResultUnknown(error)) return undefined;
  const snapshot = await api.listRuns().catch(() => undefined);
  return snapshot?.ready ? snapshot.runs.find(run => run.runId === runId) : undefined;
}

export function subscribeLearnEvents(
  contextSessionId: string | null | undefined,
  cb: (payload: LearnEventPayload) => void,
): () => void {
  const bind = (deviceId: string | undefined): (() => void) => {
    if (!deviceId) {
      return window.electronAPI.learn.onEvent(cb);
    }
    if (isSharedTaskPeer(deviceId)) return () => {};
    return (
      window.electronAPI.deviceLink?.onRemotePush?.((push, localOwnerStamp) => {
        if (push.deviceId !== deviceId || push.channel !== 'learn:event') return;
        if (!isDeviceLinkRemotePushCurrent(push, localOwnerStamp)) return;
        cb(push.payload as LearnEventPayload);
      }) ?? (() => {})
    );
  };

  let current = resolveDeviceId(contextSessionId);
  let offInner = bind(current);
  const offStore = remoteProjectsStore.subscribe(() => {
    const next = resolveDeviceId(contextSessionId);
    if (next === current) return;
    current = next;
    offInner();
    offInner = bind(next);
  });
  return () => {
    offStore();
    offInner();
  };
}
