import { useEffect, useRef } from 'react';
import { isSharedTaskPeer, isTransientPeerUnreachableError } from '@cindy/device-link';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isRemoteDeviceMarkedDisconnected, remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { getNativeWindowHidden, isWindowHidden } from '@/lib/hiddenAnimationGate';
import { extractIpcError, extractRemoteOptionalReadMiss } from '@/utils/ipcError';

type Read = 'list' | 'detail' | 'transcript';
type Blocker = 'disconnected' | 'offline' | 'unresponsive' | 'relay' | 'standby'
  | 'localControl' | 'remoteControl' | 'revoked' | 'denied' | 'unsupported';

export interface SubagentPollRound {
  background: boolean;
  current: () => boolean;
  canRead: (channel: Read) => boolean;
  report: (channel: Read, error: unknown) => void;
  succeeded: (channel: Read) => void;
}

interface Reader {
  read: (round: SubagentPollRound) => Promise<void>;
  interval: () => number;
  current: () => boolean;
}

const blockers = new Map<string, Blocker>([
  ['STANDBY', 'standby'],
  ['NOT_CONNECTED', 'disconnected'],
  ['DEVICE_OFFLINE', 'offline'],
  ['DEVICE_UNRESPONSIVE', 'unresponsive'],
  ['CONTROL_DISABLED', 'localControl'],
  ['REMOTE_DISABLED', 'remoteControl'],
  ['ACCESS_REVOKED', 'revoked'],
  ['PERMISSION_DENIED', 'denied'],
  ['CHANNEL_NOT_ALLOWED', 'unsupported'],
  ['UNSUPPORTED_CAPABILITY', 'unsupported'],
]);

function blockerFor(error: unknown, channel: Read) {
  const code = extractIpcError(error)?.code ??
    (error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined);
  if (code) {
    const blocker = blockers.get(code.replace(/^DEVICE_LINK_/, ''));
    if (blocker) return blocker;
  }
  if (isTransientPeerUnreachableError(error)) return 'disconnected';
  if (extractRemoteOptionalReadMiss(error, `local-db:subagent-runs:${channel}`)) return 'unsupported';
  const message = error instanceof Error ? error.message : String(error);
  for (const [raw, blocker] of blockers) {
    if (message.startsWith(`[${raw}]`) || message.includes(`: Error: [${raw}]`)) return blocker;
  }
  return undefined;
}

export function createRemoteSubagentPoll(deviceId: string) {
  const owner = getDataOwnerGeneration();
  const api = typeof window === 'undefined' ? undefined : window.electronAPI;
  const link = api?.deviceLink;
  const doc = typeof document === 'undefined' ? undefined : document;
  let nativeHidden = doc ? getNativeWindowHidden() : undefined;
  const visible = () => !doc?.hidden && doc?.visibilityState !== 'hidden'
    && !(nativeHidden ?? (doc && isWindowHidden()));
  const blocked = new Set<Blocker>();
  const retries = new Map<Read, { failures: number; at: number }>();
  let reader: Reader | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let pending = false;
  let attempted = false;
  let epoch = 0;
  let wasVisible = visible();
  let version: string | undefined;
  let presenceOnline: boolean | undefined;
  let controlEnabled: boolean | undefined;
  let relayOnline: boolean | undefined;
  let disconnected = isRemoteDeviceMarkedDisconnected(deviceId);
  let unresponsive = unresponsiveDevicesStore.has(deviceId);

  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const ready = () => reader?.current() && isDataOwnerGenerationCurrent(owner) && visible()
    && !blocked.size && !isRemoteDeviceMarkedDisconnected(deviceId) && !unresponsiveDevicesStore.has(deviceId);
  const remaining = (channel: Read) => (retries.get(channel)?.at ?? 0) - Date.now();
  const pause = (reason: Blocker) => {
    blocked.add(reason);
    clear();
  };
  const schedule = (delay: number) => {
    clear();
    if (ready()) timer = setTimeout(request, Math.max(delay, remaining('list')));
  };
  function request(manual = false) {
    if (!reader || !ready()) return;
    if (busy) {
      pending = true;
      return;
    }
    if (!manual && remaining('list') > 0) return schedule(0);
    clear();
    busy = true;
    pending = false;
    const active = reader;
    const started = epoch;
    const current = () => active === reader && epoch === started && Boolean(ready());
    const round: SubagentPollRound = {
      current,
      background: attempted && !manual,
      canRead: channel => current() && remaining(channel) <= 0 && (channel === 'list' || !retries.has('list')),
      succeeded: channel => retries.delete(channel),
      report(channel, error) {
        if (started !== epoch || !isDataOwnerGenerationCurrent(owner)) return;
        const reason = blockerFor(error, channel);
        if (reason === 'unsupported' && channel !== 'list') {
          retries.set(channel, { failures: 1, at: Infinity });
        } else if (reason) {
          pause(reason);
        } else {
          const failures = (retries.get(channel)?.failures ?? 0) + 1;
          const delay = Math.min(300_000, active.interval() * 2 ** (failures - 1));
          retries.set(channel, { failures, at: Date.now() + delay });
        }
      },
    };
    attempted = true;
    void active.read(round).catch(error => round.report('list', error)).finally(() => {
      busy = false;
      if (!reader || !ready()) return;
      if (pending) request();
      else schedule(reader.interval());
    });
  }

  const recover = (...reasons: Blocker[]) => {
    for (const reason of reasons) blocked.delete(reason);
    epoch++;
    for (const [channel, retry] of retries) {
      if (retry.at !== Infinity || reasons.includes('unsupported')) retries.delete(channel);
    }
    request();
  };
  const resume = (reason: Blocker) => {
    if (blocked.has(reason)) recover(reason);
  };
  const updateVisibility = () => {
    const next = visible();
    if (wasVisible === next) return;
    wasVisible = next;
    if (wasVisible) request();
    else clear();
  };
  const reopened = (event: { deviceId: string; offline?: boolean }) => {
    if (event.deviceId !== deviceId) return;
    if (event.offline) pause('offline');
    else recover('offline', 'disconnected', 'revoked', 'denied', 'remoteControl', 'unsupported');
  };
  doc?.addEventListener('visibilitychange', updateVisibility);
  const cleanups = [
    api?.onWindowHiddenChange?.(hidden => {
      nativeHidden = hidden;
      updateVisibility();
    }),
    remoteProjectsStore.subscribe(() => {
      const next = isRemoteDeviceMarkedDisconnected(deviceId);
      if (next === disconnected) return;
      disconnected = next;
      if (next) clear();
      else recover('disconnected');
    }),
    unresponsiveDevicesStore.subscribe(() => {
      const next = unresponsiveDevicesStore.has(deviceId);
      if (next === unresponsive) return;
      unresponsive = next;
      if (next) clear();
      else recover('unresponsive');
    }),
    link?.onPresenceChanged?.(event => {
      if (event.deviceId !== deviceId) return;
      const wasOnline = presenceOnline;
      const wasEnabled = controlEnabled;
      presenceOnline = event.online;
      if (!event.online) return pause('offline');
      const upgraded = version !== undefined && event.appVersion && event.appVersion !== version;
      version = event.appVersion ?? version;
      controlEnabled = event.remoteControlEnabled ?? controlEnabled;
      if (event.remoteControlEnabled === false) pause('remoteControl');
      const enabled = event.remoteControlEnabled === true && blocked.has('remoteControl')
        && (wasEnabled !== true || wasOnline === false);
      if (enabled) blocked.delete('remoteControl');
      if (upgraded || enabled || blocked.has('offline')) recover('offline', 'disconnected', 'unsupported');
      else if (wasOnline !== true) resume('disconnected');
    }),
    isSharedTaskPeer(deviceId) ? undefined : link?.onStatusChanged?.(event => {
      const wasOnline = relayOnline;
      relayOnline = event.status === 'online';
      if (!relayOnline && !event.directDataDeviceIds?.includes(deviceId)) return pause('relay');
      if (blocked.has('relay') || event.dataPathChangedDeviceId === deviceId) recover('relay', 'disconnected');
      else if (!event.dataPathChangedDeviceId && relayOnline && wasOnline !== true) resume('disconnected');
    }),
    link?.onPeerLinkReopened?.(reopened),
    link?.onPeerLinkReset?.(reopened),
    link?.onResponsivenessChanged?.(event => {
      if (event.deviceId !== deviceId) return;
      if (event.unresponsive) pause('unresponsive');
      else resume('unresponsive');
    }),
    link?.onAccessRevoked?.(event => {
      if (event.deviceId === deviceId) pause('revoked');
    }),
    link?.onControlTargetChanged?.(event => {
      if (event.deviceId !== deviceId) return;
      if (!event.enabled) pause('localControl');
      else resume('localControl');
    }),
    link?.onOwnershipChanged?.(event => {
      if (event.standby) pause('standby');
      else resume('standby');
    }),
  ];
  return {
    request,
    start(next: Reader) {
      reader = next;
      request();
      return () => {
        reader = undefined;
        clear();
      };
    },
    dispose() {
      reader = undefined;
      epoch++;
      clear();
      doc?.removeEventListener('visibilitychange', updateVisibility);
      for (const off of cleanups) off?.();
    },
  };
}

export type RemoteSubagentPoll = ReturnType<typeof createRemoteSubagentPoll>;

export function useRemoteSubagentPoll(deviceId: string | null | undefined, sessionId: string | undefined) {
  const poll = useRef<RemoteSubagentPoll | null>(null);
  useEffect(() => {
    if (!deviceId || !sessionId) return;
    const controller = createRemoteSubagentPoll(deviceId);
    poll.current = controller;
    return () => {
      poll.current = null;
      controller.dispose();
    };
  }, [deviceId, sessionId]);
  return poll;
}
