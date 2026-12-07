import { afterEach, describe, expect, it, vi } from 'vitest';

import { deriveRemoteConnectionStatus } from '../useRemoteSessionConnection';
import { untrustedTransportDevicesStore } from '@/features/device-link/untrustedTransportDevicesStore';

describe('deriveRemoteConnectionStatus & untrustedTransportDevicesStore', () => {
  afterEach(() => {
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
});
