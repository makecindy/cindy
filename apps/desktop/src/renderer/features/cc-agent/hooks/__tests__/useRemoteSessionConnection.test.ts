// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  applyDeviceLinkStateSnapshot,
  deriveRemoteConnectionStatus,
  retainDeviceLinkConnectionState,
  useDeviceLinkConnectionIssue,
  useRemoteSessionConnection,
} from '../useRemoteSessionConnection';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { untrustedTransportDevicesStore } from '@/features/device-link/untrustedTransportDevicesStore';

describe('deriveRemoteConnectionStatus & untrustedTransportDevicesStore', () => {
  afterEach(() => {
    cleanup();
    remoteProjectsStore.clear();
    untrustedTransportDevicesStore.clearAll();
  });

  it('prioritizes identity-untrusted over host-offline while self link is online', () => {
    expect(deriveRemoteConnectionStatus('online', false, false, true)).toBe('identity-untrusted');
    expect(deriveRemoteConnectionStatus('online', true, true, true)).toBe('identity-untrusted');
    expect(deriveRemoteConnectionStatus('connecting', false, false, true)).toBe('reconnecting');
    expect(deriveRemoteConnectionStatus('online', true, false, false)).toBe('connected');
    expect(deriveRemoteConnectionStatus('online', false, false, false)).toBe('host-offline');
  });

  it('tracks untrusted peer ids with referential stability and notifies subscribers on change', () => {
    const listener = vi.fn();
    const off = untrustedTransportDevicesStore.subscribe(listener);
    try {
      const initial = untrustedTransportDevicesStore.getSnapshot();
      expect(initial.size).toBe(0);

      untrustedTransportDevicesStore.apply('mac-1', true);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(untrustedTransportDevicesStore.getSnapshot().has('mac-1')).toBe(true);

      const afterAdd = untrustedTransportDevicesStore.getSnapshot();
      untrustedTransportDevicesStore.apply('mac-1', true);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(untrustedTransportDevicesStore.getSnapshot()).toBe(afterAdd);

      untrustedTransportDevicesStore.apply('mac-2', true);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(untrustedTransportDevicesStore.has('mac-2')).toBe(true);
      expect(Array.from(untrustedTransportDevicesStore.getSnapshot())).toEqual(['mac-1', 'mac-2']);

      untrustedTransportDevicesStore.apply('mac-1', false);
      expect(listener).toHaveBeenCalledTimes(3);
      expect(Array.from(untrustedTransportDevicesStore.getSnapshot())).toEqual(['mac-2']);

      untrustedTransportDevicesStore.clearAll();
      expect(listener).toHaveBeenCalledTimes(4);
      expect(untrustedTransportDevicesStore.getSnapshot().size).toBe(0);
    } finally {
      off();
    }
  });

  it('serves synchronous direct-ready state on first render without duplicate getState IPCs across remounts', async () => {
    setDataOwnerGeneration('owner-conn-1', 1);
    let onStatusChanged!: (payload: { status: 'stopped' | 'connecting' | 'online'; directDataDeviceIds?: string[] }) => void;
    let onConnectionIssue!: (payload: { issue: DeviceLinkConnectionIssuePayload | null }) => void;
    const getState = vi.fn(async () => ({
      linkStatus: 'connecting' as const,
      directDataDeviceIds: ['mac-studio'],
      connectionIssue: null,
    }));
    Object.assign(window, {
      electronAPI: {
        deviceLink: {
          getState,
          onStatusChanged: (cb: typeof onStatusChanged) => {
            onStatusChanged = cb;
            return () => {};
          },
          onConnectionIssue: (cb: typeof onConnectionIssue) => {
            onConnectionIssue = cb;
            return () => {};
          },
        },
      },
    });

    const releaseRetainer = retainDeviceLinkConnectionState({ hydrate: false });
    try {
      applyDeviceLinkStateSnapshot({
        linkStatus: 'connecting',
        directDataDeviceIds: ['mac-studio'],
        connectionIssue: null,
      });

      const observed: string[] = [];
      const first = renderHook(() => {
        const status = useRemoteSessionConnection('mac-studio');
        observed.push(status);
        return status;
      });
      expect(observed[0]).toBe('connected');
      expect(first.result.current).toBe('connected');
      expect(getState).not.toHaveBeenCalled();

      first.unmount();

      const observedSecond: string[] = [];
      const second = renderHook(() => {
        const status = useRemoteSessionConnection('mac-studio');
        const issue = useDeviceLinkConnectionIssue(true, 'mac-studio');
        observedSecond.push(status);
        return { status, issue };
      });
      expect(observedSecond[0]).toBe('connected');
      expect(second.result.current.issue).toBeNull();
      expect(getState).not.toHaveBeenCalled();

      act(() => {
        onStatusChanged({ status: 'connecting', directDataDeviceIds: [] });
        onConnectionIssue({
          issue: {
            kind: 'relay-network-blocked',
            title: 'Blocked',
            detail: 'Relay blocked',
            occurredAt: 1,
          } as unknown as DeviceLinkConnectionIssuePayload,
        });
      });
      expect(second.result.current.status).toBe('reconnecting');
      expect(second.result.current.issue).not.toBeNull();

      second.unmount();
    } finally {
      releaseRetainer();
    }
  });

  it('coalesces concurrent getState calls across connection hooks and isolates owner generations', async () => {
    setDataOwnerGeneration('owner-conn-2', 1);
    const getState = vi.fn(async () => ({
      linkStatus: 'connecting' as const,
      directDataDeviceIds: ['mac-studio'],
      connectionIssue: null,
    }));
    Object.assign(window, {
      electronAPI: {
        deviceLink: {
          getState,
          onStatusChanged: () => () => {},
          onConnectionIssue: () => () => {},
        },
      },
    });

    const hook = renderHook(() => ({
      status: useRemoteSessionConnection('mac-studio'),
      issue: useDeviceLinkConnectionIssue(true, 'mac-studio'),
    }));
    await act(async () => {});
    expect(getState).toHaveBeenCalledTimes(1);
    expect(hook.result.current.status).toBe('connected');

    act(() => {
      setDataOwnerGeneration('owner-conn-3', 2);
    });
    await act(async () => {});
    expect(getState).toHaveBeenCalledTimes(2);
    hook.unmount();
  });
});
