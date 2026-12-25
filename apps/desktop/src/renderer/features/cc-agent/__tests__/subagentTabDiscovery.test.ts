import { readFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sharedTaskHostPeer } from '@cindy/device-link';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import type { SubagentRunsListResponse } from '@cindy/maker-shared/subagent-workspace';

import {
  REMOTE_SUBAGENT_DISCOVERY_POLL_MS,
  REMOTE_SUBAGENT_PRESENCE_POLL_MS,
  startSubagentTabDiscovery,
} from '../subagentTabDiscovery';

function runs(count: number, status: 'completed' | 'running' = 'running'): SubagentRunsListResponse {
  return {
    supported: true,
    runs: Array.from({ length: count }, (_, index) => ({
      id: `run-${index}`,
      provider: 'pi',
      status,
    })) as unknown as SubagentRunsListResponse['runs'],
  };
}

function nonPiRuns(...providers: Array<'claude-code' | 'codex'>): SubagentRunsListResponse {
  return {
    supported: true,
    runs: providers.map((provider, index) => ({
      id: `legacy-${index}`,
      provider,
    })) as unknown as SubagentRunsListResponse['runs'],
  };
}


const EMPTY: SubagentRunsListResponse = { supported: true, runs: [] };
const UNSUPPORTED: SubagentRunsListResponse = { supported: false, runs: [] };

interface Harness {
  listLocal: ReturnType<typeof vi.fn>;
  listRemote: ReturnType<typeof vi.fn>;
  registerTab: ReturnType<typeof vi.fn>;
  subscribeLocalChanges: ReturnType<typeof vi.fn>;
  unsubscribe: ReturnType<typeof vi.fn>;
  emitLocalChange: () => void;
}

function harness(): Harness {
  let onChanged: (() => void) | null = null;
  const unsubscribe = vi.fn(() => {
    onChanged = null;
  });
  return {
    listLocal: vi.fn(async () => EMPTY),
    listRemote: vi.fn(async () => EMPTY),
    registerTab: vi.fn(async () => {}),
    subscribeLocalChanges: vi.fn((cb: () => void) => {
      onChanged = cb;
      return unsubscribe;
    }),
    unsubscribe,
    emitLocalChange: () => onChanged?.(),
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

describe('startSubagentTabDiscovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('remote polling', () => {
    const listeners = new Map<string, (event: unknown) => void>();
    const emit = (name: string, event: object = {}, deviceId = 'desktop') =>
      listeners.get(name)?.({ deviceId, ...event });
    const start = (h: Harness, deviceId = 'desktop') => startSubagentTabDiscovery({
      ...h, sessionId: 's1', deviceId, isRequestOwnerCurrent: () => true,
    });

    beforeEach(() => {
      const subscribe = (name: string) => (listener: (event: unknown) => void) => {
        listeners.set(name, listener);
        return () => listeners.delete(name);
      };
      vi.stubGlobal('window', {
        electronAPI: {
          deviceLink: Object.fromEntries([
            'onPresenceChanged', 'onStatusChanged', 'onPeerLinkReopened', 'onPeerLinkReset',
            'onResponsivenessChanged', 'onAccessRevoked', 'onControlTargetChanged', 'onOwnershipChanged',
          ].map(name => [name, subscribe(name)])),
          onWindowHiddenChange: subscribe('hidden'),
        },
      });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      listeners.clear();
      unresponsiveDevicesStore.clearAll();
      remoteProjectsStore.clear();
    });

    it.each([
      ['DEVICE_LINK_STANDBY', 'onOwnershipChanged', { standby: false }],
      ['DEVICE_LINK_NOT_CONNECTED', 'onStatusChanged', { status: 'online' }],
      ['DEVICE_LINK_DEVICE_OFFLINE', 'onPresenceChanged', { online: true }],
      ['DEVICE_LINK_DEVICE_UNRESPONSIVE', 'onResponsivenessChanged', { unresponsive: false, recovered: true }],
      ['DEVICE_LINK_REMOTE_DISABLED', 'onPresenceChanged', { online: true, remoteControlEnabled: true }],
      ['DEVICE_LINK_CONTROL_DISABLED', 'onControlTargetChanged', { enabled: true }],
      ['DEVICE_LINK_ACCESS_REVOKED', 'onPeerLinkReopened', {}],
      ['DEVICE_LINK_CHANNEL_NOT_ALLOWED', 'onPeerLinkReset', {}],
    ] as const)('stops after %s until its recovery', async (code, event, payload) => {
      const h = harness();
      h.listRemote.mockRejectedValueOnce(new Error(`[${code}] unavailable`));
      const stop = start(h);
      try {
        await vi.advanceTimersByTimeAsync(300_000);
        expect(h.listRemote).toHaveBeenCalledOnce();
        emit(event, payload);
        await settle();
        expect(h.listRemote).toHaveBeenCalledTimes(2);
      } finally {
        stop();
      }
      expect(listeners.size).toBe(0);
    });

    it.each(['hidden', 'disconnected', 'offline', 'unresponsive'])('stops for five minutes while %s', async reason => {
      const h = harness();
      remoteProjectsStore.setDeviceSessions('desktop', 'Desktop', []);
      const stop = start(h);
      try {
        await settle();
        const block = (value: boolean) => {
          if (reason === 'hidden') listeners.get('hidden')?.(value);
          if (reason === 'offline') emit('onPresenceChanged', { online: !value });
          if (reason === 'unresponsive') unresponsiveDevicesStore.apply('desktop', value);
          if (reason === 'disconnected') {
            if (value) remoteProjectsStore.markDeviceDisconnected('desktop');
            else remoteProjectsStore.setDeviceSessions('desktop', 'Desktop', []);
          }
        };
        block(true);
        await vi.advanceTimersByTimeAsync(300_000);
        expect(h.listRemote).toHaveBeenCalledOnce();
        block(false);
        await settle();
        expect(h.listRemote).toHaveBeenCalledTimes(2);
      } finally {
        stop();
      }
    });

    it('keeps shared history readable without the main relay and fences permission denial', async () => {
      const peer = sharedTaskHostPeer('task', 'desktop');
      const h = harness();
      h.listRemote.mockResolvedValueOnce(EMPTY).mockRejectedValueOnce(new Error('[PERMISSION_DENIED] denied'));
      const stop = start(h, peer);
      try {
        await settle();
        emit('onStatusChanged', { status: 'stopped' });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(h.listRemote).toHaveBeenCalledTimes(2);
        emit('onPeerLinkReopened');
        emit('onPresenceChanged', { online: true }, peer);
        emit('onPeerLinkReset', { offline: true }, peer);
        emit('onPresenceChanged', { online: true }, peer);
        await vi.advanceTimersByTimeAsync(300_000);
        expect(h.listRemote).toHaveBeenCalledTimes(2);
        emit('onPeerLinkReopened', {}, peer);
        await settle();
        expect(h.listRemote).toHaveBeenCalledTimes(3);
        expect(h.listLocal).not.toHaveBeenCalled();
      } finally {
        stop();
      }
    });

    it('ignores unrelated path changes and steady online ticks until a real reconnect', async () => {
      const h = harness();
      h.listRemote.mockRejectedValueOnce(new Error('[DEVICE_LINK_NOT_CONNECTED] closed'));
      const stop = start(h);
      try {
        emit('onStatusChanged', { status: 'online' });
        emit('onPresenceChanged', { online: true });
        await settle();
        emit('onStatusChanged', { status: 'online', dataPathChangedDeviceId: 'other' });
        emit('onPresenceChanged', { online: true, busy: true });
        await vi.advanceTimersByTimeAsync(300_000);
        expect(h.listRemote).toHaveBeenCalledOnce();
        emit('onStatusChanged', { status: 'connecting' });
        emit('onStatusChanged', { status: 'connecting', directDataDeviceIds: ['desktop'] });
        await settle();
        expect(h.listRemote).toHaveBeenCalledTimes(2);
        expect(h.listRemote).toHaveBeenLastCalledWith('desktop', { background: true });
      } finally {
        stop();
      }
    });

    it('rechecks an unsupported channel on version change without clearing revoked access', async () => {
      const h = harness();
      h.listRemote.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] old peer'));
      const stop = start(h);
      try {
        emit('onPresenceChanged', { online: true, appVersion: '1' });
        await settle();
        emit('onPresenceChanged', { online: true, appVersion: '1' });
        await vi.advanceTimersByTimeAsync(300_000);
        expect(h.listRemote).toHaveBeenCalledOnce();
        emit('onPresenceChanged', { online: true, appVersion: '2' });
        await settle();
        expect(h.listRemote).toHaveBeenCalledTimes(2);
        emit('onAccessRevoked');
        emit('onPresenceChanged', { online: true, appVersion: '3' });
        await vi.advanceTimersByTimeAsync(300_000);
        expect(h.listRemote).toHaveBeenCalledTimes(2);
      } finally {
        stop();
      }
    });

    it('keeps blockers independent and replays once after a recovery during a slow read', async () => {
      const h = harness();
      const pending = Promise.withResolvers<SubagentRunsListResponse>();
      h.listRemote.mockReturnValueOnce(pending.promise);
      const stop = start(h);
      try {
        emit('onControlTargetChanged', { enabled: false });
        emit('onAccessRevoked');
        emit('onOwnershipChanged', { standby: true });
        emit('onPeerLinkReopened');
        pending.reject(new Error('[DEVICE_LINK_ACCESS_REVOKED] stale'));
        await settle();
        emit('onOwnershipChanged', { standby: false });
        await vi.advanceTimersByTimeAsync(300_000);
        expect(h.listRemote).toHaveBeenCalledOnce();
        emit('onControlTargetChanged', { enabled: true });
        await settle();
        expect(h.listRemote).toHaveBeenCalledTimes(2);
      } finally {
        stop();
      }
    });

    it('backs off to five minutes and resets after success without a visibility bypass', async () => {
      const h = harness();
      h.listRemote.mockRejectedValue(new Error('timeout'));
      const stop = start(h);
      try {
        await settle();
        let calls = 1;
        for (const delay of [5, 10, 20, 40, 80, 160, 300, 300, 5]) {
          if (calls <= 8) {
            listeners.get('hidden')?.(true);
            listeners.get('hidden')?.(false);
          }
          await vi.advanceTimersByTimeAsync(delay * 1000 - 1);
          expect(h.listRemote).toHaveBeenCalledTimes(calls);
          if (calls === 8) h.listRemote.mockResolvedValue(EMPTY);
          await vi.advanceTimersByTimeAsync(1);
          expect(h.listRemote).toHaveBeenCalledTimes(++calls);
        }
      } finally {
        stop();
      }
    });
  });

  it('discovers a remote task through device-link, never the local DB', async () => {
    const h = harness();
    h.listRemote.mockResolvedValue(runs(1));

    const dispose = startSubagentTabDiscovery({
      sessionId: 's1',
      deviceId: 'device-a',
      listLocal: h.listLocal,
      listRemote: h.listRemote,
      subscribeLocalChanges: h.subscribeLocalChanges,
      registerTab: h.registerTab,
      isRequestOwnerCurrent: () => true,
    });
    await settle();

    expect(h.listRemote).toHaveBeenCalledWith('device-a');
    expect(h.listLocal).not.toHaveBeenCalled();
    expect(h.subscribeLocalChanges).not.toHaveBeenCalled();
    expect(h.registerTab).toHaveBeenCalledOnce();
    dispose();
  });

  it('stops the remote poll once the tab is registered', async () => {
    const h = harness();
    h.listRemote.mockResolvedValueOnce(EMPTY).mockResolvedValue(runs(2));

    const dispose = startSubagentTabDiscovery({
      sessionId: 's1',
      deviceId: 'device-a',
      listLocal: h.listLocal,
      listRemote: h.listRemote,
      subscribeLocalChanges: h.subscribeLocalChanges,
      registerTab: h.registerTab,
      isRequestOwnerCurrent: () => true,
    });
    await settle();
    expect(h.registerTab).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(REMOTE_SUBAGENT_DISCOVERY_POLL_MS);
    await settle();
    expect(h.listRemote).toHaveBeenCalledTimes(2);
    expect(h.registerTab).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(REMOTE_SUBAGENT_DISCOVERY_POLL_MS * 4);
    await settle();
    expect(h.listRemote).toHaveBeenCalledTimes(2);
    expect(h.registerTab).toHaveBeenCalledOnce();
    dispose();
  });

  it('exposes Claude history and opens the tab when a new Codex run is added', async () => {
    const h = harness();
    h.listLocal.mockResolvedValue(nonPiRuns('claude-code'));

    const onPresenceChange = vi.fn();
    const dispose = startSubagentTabDiscovery({
      sessionId: 's1',
      deviceId: null,
      listLocal: h.listLocal,
      listRemote: h.listRemote,
      subscribeLocalChanges: h.subscribeLocalChanges,
      registerTab: h.registerTab,
      onPresenceChange,
      isRequestOwnerCurrent: () => true,
    });
    await settle();
    expect(onPresenceChange).toHaveBeenCalledWith(true);
    expect(h.registerTab).not.toHaveBeenCalled();

    h.listLocal.mockResolvedValue(nonPiRuns('claude-code', 'codex'));
    h.emitLocalChange();
    await settle();
    expect(h.registerTab).toHaveBeenCalledOnce();
    dispose();
  });

  it('polls at a 5s-scale cadence, not the panel-level 1s', () => {
    expect(REMOTE_SUBAGENT_DISCOVERY_POLL_MS).toBeGreaterThanOrEqual(5_000);
  });

  describe('Host change push', () => {
    function remoteHarness() {
      const h = harness();
      let onRemote: (() => void) | null = null;
      const unsubscribeRemote = vi.fn(() => { onRemote = null; });
      const subscribeRemoteChanges = vi.fn((cb: () => void) => { onRemote = cb; return unsubscribeRemote; });
      return { ...h, subscribeRemoteChanges, unsubscribeRemote, emitRemoteChange: () => onRemote?.() };
    }

    it('reads on the push and drops the poll to the fallback once the Host declares it', async () => {
      const h = remoteHarness();
      h.listRemote.mockResolvedValue({ ...EMPTY, changePush: true });
      const dispose = startSubagentTabDiscovery({
        sessionId: 's1', deviceId: 'device-a',
        listLocal: h.listLocal, listRemote: h.listRemote,
        subscribeLocalChanges: h.subscribeLocalChanges, subscribeRemoteChanges: h.subscribeRemoteChanges,
        registerTab: h.registerTab, isRequestOwnerCurrent: () => true,
        pushFallbackPollMs: 60_000,
      });
      await settle();
      expect(h.listRemote).toHaveBeenCalledTimes(2);
      expect(h.subscribeRemoteChanges).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(REMOTE_SUBAGENT_DISCOVERY_POLL_MS * 4);
      await settle();
      expect(h.listRemote).toHaveBeenCalledTimes(2);
      h.listRemote.mockResolvedValue({ ...runs(1), changePush: true });
      h.emitRemoteChange();
      await settle();
      expect(h.listRemote).toHaveBeenCalledTimes(3);
      expect(h.registerTab).toHaveBeenCalledOnce();
      expect(h.unsubscribeRemote).toHaveBeenCalled();
      dispose();
    });

    it('keeps the fallback poll for a lost push and coalesces a push that lands mid-read', async () => {
      const h = remoteHarness();
      let finish!: (value: SubagentRunsListResponse) => void;
      h.listRemote.mockResolvedValue({ ...EMPTY, changePush: true });
      const presence: boolean[] = [];
      const dispose = startSubagentTabDiscovery({
        sessionId: 's1', deviceId: 'device-a',
        listLocal: h.listLocal, listRemote: h.listRemote,
        subscribeLocalChanges: h.subscribeLocalChanges, subscribeRemoteChanges: h.subscribeRemoteChanges,
        registerTab: h.registerTab, isRequestOwnerCurrent: () => true,
        onPresenceChange: (present) => presence.push(present),
        pushFallbackPollMs: 1_000,
      });
      await settle();
      expect(presence).toEqual([false, false]);
      h.listRemote.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(h.listRemote).toHaveBeenCalledTimes(3);
      h.emitRemoteChange();
      h.emitRemoteChange();
      h.listRemote.mockResolvedValue({ ...runs(1), changePush: true });
      finish({ ...EMPTY, changePush: true });
      await settle();
      expect(h.listRemote).toHaveBeenCalledTimes(4);
      expect(presence).toEqual([false, false, false, true]);
      expect(h.registerTab).toHaveBeenCalledOnce();
      dispose();
      expect(h.unsubscribeRemote).toHaveBeenCalled();
    });

    it('catches a change pushed between the Host snapshot and the listener install', async () => {
      const h = remoteHarness();
      h.listRemote.mockResolvedValueOnce({ ...EMPTY, changePush: true });
      h.listRemote.mockResolvedValue({ ...runs(1), changePush: true });
      const dispose = startSubagentTabDiscovery({
        sessionId: 's1', deviceId: 'device-a',
        listLocal: h.listLocal, listRemote: h.listRemote,
        subscribeLocalChanges: h.subscribeLocalChanges, subscribeRemoteChanges: h.subscribeRemoteChanges,
        registerTab: h.registerTab, isRequestOwnerCurrent: () => true,
        pushFallbackPollMs: 60_000,
      });
      await settle();
      expect(h.listRemote).toHaveBeenCalledTimes(2);
      expect(h.registerTab).toHaveBeenCalledOnce();
      dispose();
    });

    it('keeps the discovery poll for a Host that does not declare the push', async () => {
      const h = remoteHarness();
      h.listRemote.mockResolvedValue(EMPTY);
      const dispose = startSubagentTabDiscovery({
        sessionId: 's1', deviceId: 'device-a',
        listLocal: h.listLocal, listRemote: h.listRemote,
        subscribeLocalChanges: h.subscribeLocalChanges, subscribeRemoteChanges: h.subscribeRemoteChanges,
        registerTab: h.registerTab, isRequestOwnerCurrent: () => true,
      });
      await settle();
      await vi.advanceTimersByTimeAsync(REMOTE_SUBAGENT_DISCOVERY_POLL_MS);
      await settle();
      expect(h.listRemote).toHaveBeenCalledTimes(2);
      expect(h.subscribeRemoteChanges).not.toHaveBeenCalled();
      dispose();
    });
  });

  it('never registers a tab when the owner reports no runs or no support', async () => {
    const h = harness();
    h.listRemote.mockResolvedValue(EMPTY);

    const dispose = startSubagentTabDiscovery({
      sessionId: 's1',
      deviceId: 'device-a',
      listLocal: h.listLocal,
      listRemote: h.listRemote,
      subscribeLocalChanges: h.subscribeLocalChanges,
      registerTab: h.registerTab,
      isRequestOwnerCurrent: () => true,
    });
    await vi.advanceTimersByTimeAsync(REMOTE_SUBAGENT_DISCOVERY_POLL_MS * 3);
    await settle();
    expect(h.registerTab).not.toHaveBeenCalled();

    h.listRemote.mockResolvedValue(UNSUPPORTED);
    await vi.advanceTimersByTimeAsync(REMOTE_SUBAGENT_DISCOVERY_POLL_MS);
    await settle();
    expect(h.registerTab).not.toHaveBeenCalled();
    dispose();
  });

  it('keeps the local task on its change push with no polling', async () => {
    const h = harness();
    h.listLocal.mockResolvedValueOnce(EMPTY).mockResolvedValue(runs(1));

    const dispose = startSubagentTabDiscovery({
      sessionId: 's1',
      deviceId: null,
      listLocal: h.listLocal,
      listRemote: h.listRemote,
      subscribeLocalChanges: h.subscribeLocalChanges,
      registerTab: h.registerTab,
      isRequestOwnerCurrent: () => true,
    });
    await settle();
    expect(h.listRemote).not.toHaveBeenCalled();
    expect(h.registerTab).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(REMOTE_SUBAGENT_DISCOVERY_POLL_MS * 3);
    await settle();
    expect(h.listLocal).toHaveBeenCalledTimes(1);

    h.emitLocalChange();
    await settle();
    expect(h.registerTab).toHaveBeenCalledOnce();
    expect(h.unsubscribe).toHaveBeenCalled();
    dispose();
  });

  describe('durable-run presence for the sidebar entry', () => {
    it('reports a task that owns runs, whatever harness it is on now', async () => {
      const h = harness();
      h.listLocal.mockResolvedValue(runs(1));
      const presence: boolean[] = [];

      const dispose = startSubagentTabDiscovery({
        sessionId: 's1',
        deviceId: null,
        listLocal: h.listLocal,
        listRemote: h.listRemote,
        subscribeLocalChanges: h.subscribeLocalChanges,
        registerTab: h.registerTab,
        isRequestOwnerCurrent: () => true,
        onPresenceChange: (present) => presence.push(present),
      });
      await settle();

      expect(presence).toEqual([true]);
      expect(h.registerTab).toHaveBeenCalledOnce();
      dispose();
    });

    it('reports no presence for a task with no Pi runs, and opens nothing', async () => {
      const h = harness();
      h.listLocal.mockResolvedValue(EMPTY);
      const presence: boolean[] = [];

      const dispose = startSubagentTabDiscovery({
        sessionId: 's1',
        deviceId: null,
        listLocal: h.listLocal,
        listRemote: h.listRemote,
        subscribeLocalChanges: h.subscribeLocalChanges,
        registerTab: h.registerTab,
        isRequestOwnerCurrent: () => true,
        onPresenceChange: (present) => presence.push(present),
      });
      await settle();

      expect(presence).toEqual([false]);
      expect(h.registerTab).not.toHaveBeenCalled();
      dispose();
    });

    it('falls back once the records are gone', async () => {
      const h = harness();
      h.listLocal.mockResolvedValueOnce(runs(1)).mockResolvedValue(EMPTY);
      const presence: boolean[] = [];

      const dispose = startSubagentTabDiscovery({
        sessionId: 's1',
        deviceId: null,
        listLocal: h.listLocal,
        listRemote: h.listRemote,
        subscribeLocalChanges: h.subscribeLocalChanges,
        registerTab: h.registerTab,
        isRequestOwnerCurrent: () => true,
        onPresenceChange: (present) => presence.push(present),
      });
      await settle();
      expect(presence).toEqual([true]);

      expect(h.unsubscribe).not.toHaveBeenCalled();
      h.emitLocalChange();
      await settle();

      expect(presence).toEqual([true, false]);
      expect(h.registerTab).toHaveBeenCalledOnce();
      dispose();
    });

    it('keeps terminal runs counted, exactly as a Pi task shows them', async () => {
      const h = harness();
      h.listLocal.mockResolvedValue(runs(1, 'completed'));
      const presence: boolean[] = [];

      const dispose = startSubagentTabDiscovery({
        sessionId: 's1',
        deviceId: null,
        listLocal: h.listLocal,
        listRemote: h.listRemote,
        subscribeLocalChanges: h.subscribeLocalChanges,
        registerTab: h.registerTab,
        isRequestOwnerCurrent: () => true,
        onPresenceChange: (present) => presence.push(present),
      });
      await settle();
      h.emitLocalChange();
      await settle();

      expect(presence).toEqual([true, true]);
      expect(h.registerTab).not.toHaveBeenCalled();
      h.listLocal.mockResolvedValue(runs(2, 'completed'));
      h.emitLocalChange();
      await settle();
      expect(h.registerTab).toHaveBeenCalledOnce();
      h.emitLocalChange();
      await settle();
      expect(h.registerTab).toHaveBeenCalledOnce();
      h.listLocal.mockResolvedValue(runs(3, 'completed'));
      h.emitLocalChange();
      await settle();
      expect(h.registerTab).toHaveBeenCalledTimes(2);
      dispose();
    });

    it('keeps a slow remote presence poll after registering, and sees the falling edge', async () => {
      const h = harness();
      h.listRemote.mockResolvedValueOnce(runs(1)).mockResolvedValue(EMPTY);
      const presence: boolean[] = [];

      const dispose = startSubagentTabDiscovery({
        sessionId: 's1',
        deviceId: 'device-a',
        listLocal: h.listLocal,
        listRemote: h.listRemote,
        subscribeLocalChanges: h.subscribeLocalChanges,
        registerTab: h.registerTab,
        isRequestOwnerCurrent: () => true,
        onPresenceChange: (present) => presence.push(present),
        presencePollMs: 1_000,
      });
      await settle();
      expect(presence).toEqual([true]);
      expect(h.registerTab).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(presence).toEqual([true, false]);

      h.listRemote.mockResolvedValue(runs(1));
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(presence.at(-1)).toBe(true);
      expect(h.registerTab).toHaveBeenCalledOnce();
      dispose();
    });

    it('polls terminal history slowly on a legacy Host and discovers a newly finished run', async () => {
      const h = harness();
      h.listRemote.mockResolvedValueOnce(runs(1, 'completed')).mockResolvedValue(runs(2, 'completed'));
      const dispose = startSubagentTabDiscovery({
        ...h, sessionId: 's1', deviceId: 'legacy', isRequestOwnerCurrent: () => true,
        onPresenceChange: vi.fn(),
      });
      await settle();
      await vi.advanceTimersByTimeAsync(REMOTE_SUBAGENT_PRESENCE_POLL_MS - 1);
      expect(h.listRemote).toHaveBeenCalledTimes(1);
      expect(h.registerTab).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(h.registerTab).toHaveBeenCalledOnce();
      dispose();
    });

    it('polls presence more slowly than it polls for discovery', () => {
      expect(REMOTE_SUBAGENT_PRESENCE_POLL_MS).toBeGreaterThan(REMOTE_SUBAGENT_DISCOVERY_POLL_MS);
    });

    it('stops the remote presence poll on dispose', async () => {
      const h = harness();
      h.listRemote.mockResolvedValue(runs(1));

      const dispose = startSubagentTabDiscovery({
        sessionId: 's1',
        deviceId: 'device-a',
        listLocal: h.listLocal,
        listRemote: h.listRemote,
        subscribeLocalChanges: h.subscribeLocalChanges,
        registerTab: h.registerTab,
        isRequestOwnerCurrent: () => true,
        onPresenceChange: () => undefined,
        presencePollMs: 1_000,
      });
      await settle();
      expect(h.listRemote).toHaveBeenCalledTimes(1);

      dispose();
      await vi.advanceTimersByTimeAsync(10_000);
      await settle();
      expect(h.listRemote).toHaveBeenCalledTimes(1);
    });

    it('leaves the one-shot contract untouched without a presence consumer', async () => {
      const h = harness();
      h.listLocal.mockResolvedValue(runs(1));

      const dispose = startSubagentTabDiscovery({
        sessionId: 's1',
        deviceId: null,
        listLocal: h.listLocal,
        listRemote: h.listRemote,
        subscribeLocalChanges: h.subscribeLocalChanges,
        registerTab: h.registerTab,
        isRequestOwnerCurrent: () => true,
      });
      await settle();

      expect(h.unsubscribe).toHaveBeenCalled();
      h.emitLocalChange();
      await settle();
      expect(h.listLocal).toHaveBeenCalledTimes(1);
      dispose();
    });
  });

  describe('CCAgentSessionView wiring', () => {
    const source = readFileSync(
      path.resolve(__dirname, '../CCAgentSessionView.tsx'),
      'utf8',
    ).replace(/\r\n/g, '\n');

    it('reads on a whole-session invalidation, not just a per-run change', () => {
      const subscribe = source.slice(
        source.indexOf('subscribeLocalChanges: (onChanged) =>'),
        source.indexOf('registerTab: () => openSubagentsTab('),
      );
      expect(subscribe).not.toContain('payload.runId === null');
      expect(subscribe).toContain('isCurrentSubagentRunsChange(payload, ownerStamp, sessionId)');
      expect(source).toContain(
        "import { isCurrentSubagentRunsChange } from '@/features/right-sidebar/plugins/subagents/subagentChangeFence';",
      );
    });

    it('lets discovery run for a task on any harness', () => {
      const effect = source.slice(
        source.indexOf('return startSubagentTabDiscovery({') - 900,
        source.indexOf('return startSubagentTabDiscovery({'),
      );
      expect(effect).toContain('if (awaitingCreation || !ownsWindowRoute || !viewVisible || !sessionId) return;');
      expect(effect).not.toContain("session?.agentKind !== 'pi'");
      const deps = source.slice(source.indexOf('return startSubagentTabDiscovery({'));
      const depsLine = deps.slice(0, deps.indexOf('\n\n'));
      expect(depsLine).toContain('}, [awaitingCreation, ownsWindowRoute, remoteDeviceId, sessionId, viewVisible]);');
      expect(depsLine).toContain('onPresenceChange:');
    });

    it('declares the entry available for a local Pi task or for one that owns runs', () => {
      expect(source).toContain(
        "(session.agentKind === 'pi' && !session.remoteHostId) || subagentRunsPresent",
      );
      expect(source).not.toContain(
        "session ? session.agentKind === 'pi' || subagentRunsPresent : undefined",
      );
      expect(source).not.toContain("subagentsAvailable={session ? session.agentKind === 'pi' : undefined}");
      expect(source).toContain(
        "const subagentRunsPresent = Boolean(sessionId) && sessionOwningSubagentRuns === sessionId;",
      );
    });
  });

  it('drops a response that crossed a data-owner boundary', async () => {
    const h = harness();
    h.listRemote.mockResolvedValue(runs(1));

    const dispose = startSubagentTabDiscovery({
      sessionId: 's1',
      deviceId: 'device-a',
      listLocal: h.listLocal,
      listRemote: h.listRemote,
      subscribeLocalChanges: h.subscribeLocalChanges,
      registerTab: h.registerTab,
      isRequestOwnerCurrent: () => false,
    });
    await settle();
    expect(h.registerTab).not.toHaveBeenCalled();
    dispose();
  });

  it('does not start a second remote read while the first is still in flight', async () => {
    const h = harness();
    let release!: (value: SubagentRunsListResponse) => void;
    h.listRemote.mockImplementation(() => new Promise<SubagentRunsListResponse>((resolve) => {
      release = resolve;
    }));

    const dispose = startSubagentTabDiscovery({
      sessionId: 's1',
      deviceId: 'device-a',
      listLocal: h.listLocal,
      listRemote: h.listRemote,
      subscribeLocalChanges: h.subscribeLocalChanges,
      registerTab: h.registerTab,
      isRequestOwnerCurrent: () => true,
    });
    await settle();
    expect(h.listRemote).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(REMOTE_SUBAGENT_DISCOVERY_POLL_MS * 5);
    await settle();
    expect(h.listRemote).toHaveBeenCalledTimes(1);

    release?.(EMPTY);
    await settle();
    expect(h.listRemote).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(REMOTE_SUBAGENT_DISCOVERY_POLL_MS);
    await settle();
    expect(h.listRemote).toHaveBeenCalledTimes(2);
    dispose();
  });

  it('keeps polling after a failed remote read', async () => {
    const h = harness();
    h.listRemote.mockRejectedValueOnce(new Error('link down')).mockResolvedValue(EMPTY);

    const dispose = startSubagentTabDiscovery({
      sessionId: 's1',
      deviceId: 'device-a',
      listLocal: h.listLocal,
      listRemote: h.listRemote,
      subscribeLocalChanges: h.subscribeLocalChanges,
      registerTab: h.registerTab,
      isRequestOwnerCurrent: () => true,
    });
    await settle();
    expect(h.listRemote).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(REMOTE_SUBAGENT_DISCOVERY_POLL_MS);
    await settle();
    expect(h.listRemote).toHaveBeenCalledTimes(2);
    dispose();
  });

  it('stops polling and swallows read failures after dispose', async () => {
    const h = harness();
    h.listRemote.mockRejectedValue(new Error('link down'));

    const dispose = startSubagentTabDiscovery({
      sessionId: 's1',
      deviceId: 'device-a',
      listLocal: h.listLocal,
      listRemote: h.listRemote,
      subscribeLocalChanges: h.subscribeLocalChanges,
      registerTab: h.registerTab,
      isRequestOwnerCurrent: () => true,
    });
    await settle();
    dispose();

    const callsAtDispose = h.listRemote.mock.calls.length;
    await vi.advanceTimersByTimeAsync(REMOTE_SUBAGENT_DISCOVERY_POLL_MS * 3);
    await settle();
    expect(h.listRemote).toHaveBeenCalledTimes(callsAtDispose);
  });

  it('defers initial local discovery after paint with background fallback and cancels when disposed before paint', async () => {
    const h = harness();
    h.listLocal.mockResolvedValue(runs(1));

    const disposeEarly = startSubagentTabDiscovery({
      sessionId: 's-early',
      deviceId: null,
      listLocal: h.listLocal,
      listRemote: h.listRemote,
      subscribeLocalChanges: h.subscribeLocalChanges,
      registerTab: h.registerTab,
      isRequestOwnerCurrent: () => true,
      deferInitialDiscovery: true,
    });
    expect(h.listLocal).not.toHaveBeenCalled();
    disposeEarly();
    await vi.advanceTimersByTimeAsync(100);
    await settle();
    expect(h.listLocal).not.toHaveBeenCalled();

    const dispose = startSubagentTabDiscovery({
      sessionId: 's-deferred',
      deviceId: null,
      listLocal: h.listLocal,
      listRemote: h.listRemote,
      subscribeLocalChanges: h.subscribeLocalChanges,
      registerTab: h.registerTab,
      isRequestOwnerCurrent: () => true,
      deferInitialDiscovery: true,
    });
    expect(h.listLocal).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(50);
    await settle();
    expect(h.listLocal).toHaveBeenCalledTimes(1);
    expect(h.registerTab).toHaveBeenCalledTimes(1);
    dispose();
  });
});
