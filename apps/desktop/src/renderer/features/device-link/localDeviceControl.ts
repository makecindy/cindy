import { useSyncExternalStore } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';

type Listener = (deviceId?: string, enabled?: boolean) => void;
type Link = Window['electronAPI']['deviceLink'];

function createControl(api: Link, owner: ReturnType<typeof getDataOwnerGeneration>) {
  const listeners = new Set<Listener>();
  const disabled = new Set<string>();
  const revisions = new Map<string, number>();
  let off: (() => void) | undefined;
  let pending: ReturnType<Link['getState']> | undefined;
  let initialized = !api.getState;
  let pushed = false;
  const current = () => getDataOwnerGeneration() === owner && api === window.electronAPI.deviceLink;
  const epoch = (id: string) => {
    if (!current()) return null;
    if (isSharedTaskPeer(id)) return 0;
    return initialized && !disabled.has(id) ? revisions.get(id) ?? 0 : null;
  };
  const update = (id: string, enabled: boolean) => {
    if (isSharedTaskPeer(id)) return;
    if (enabled) {
      if (disabled.delete(id)) revisions.set(id, (revisions.get(id) ?? 0) + 1);
    } else {
      if (disabled.has(id)) return;
      disabled.add(id);
    }
    for (const notify of listeners) notify(id, enabled);
  };
  const probe = () => {
    if (pending) return pending;
    const request = api.getState().then(state => {
      if (current() && pending === request && !pushed) {
        const ids = new Set(state.disabledControlDeviceIds ?? []);
        if (!initialized) for (const id of disabled) if (!ids.has(id)) update(id, true);
        for (const id of ids) update(id, false);
      }
      return state;
    }).finally(() => {
      if (pending !== request) return;
      pending = undefined;
      if (!initialized && current()) {
        initialized = true;
        for (const notify of listeners) notify();
      }
    });
    pending = request;
    return request;
  };
  const subscribe = (listener: Listener) => {
    listeners.add(listener);
    if (listeners.size === 1) {
      off = api.onControlTargetChanged?.(event => {
        if (!current()) return;
        pushed = true;
        for (const id of event.disabledControlDeviceIds ?? []) update(id, false);
        update(event.deviceId, event.enabled);
      });
      if (!initialized) void probe().catch(() => {});
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size) return;
      off?.();
      pending = undefined;
      initialized = !api.getState;
      pushed = false;
    };
  };
  const control = {
    current, epoch, subscribe, probe, disabled: disabled as ReadonlySet<string>,
    initialized: () => initialized,
    denied(id: string, version: number | null, error: unknown) {
      if (extractIpcError(error)?.code !== 'DEVICE_LINK_CONTROL_DISABLED' || isSharedTaskPeer(id)) return false;
      if (listeners.size && current() && epoch(id) === version) update(id, false);
      return true;
    },
  };
  return control;
}

let active: ReturnType<typeof createControl> | undefined;

export function localDeviceControl() {
  if (!active?.current()) active = createControl(window.electronAPI.deviceLink, getDataOwnerGeneration());
  return active;
}

const skip = () => () => {};

export function useLocalControlEpoch(id: string | null | undefined) {
  const control = id ? localDeviceControl() : null;
  return useSyncExternalStore(control?.subscribe ?? skip, () => id && control ? control.epoch(id) : null);
}
