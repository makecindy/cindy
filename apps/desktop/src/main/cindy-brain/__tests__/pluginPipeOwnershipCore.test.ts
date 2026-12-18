import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { isHostClientMode, setHostClientMode } from '../../host-client-mode.js';
import {
  assertEmbeddedPluginPipeOwner,
  EMBEDDED_PLUGIN_RUNTIME_OWNED_BY_HOST_REASON,
  embeddedPluginRuntimeBlockedReason,
  isEmbeddedPluginLogicAllowed,
} from '../pluginPipeOwnershipCore.js';
import { GhostRuntime, type SandboxHandle } from '../runtime/GhostRuntime.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

const loadPipeHandlers = createGhostProductionCallbacks<{
  ping(event: { sender: { id: number } }): unknown;
  send(event: { sender: { id: number; isDestroyed(): boolean } }, payload: unknown): Promise<unknown>;
  ghostIdForLogicWebContents(id: number): string | null;
}>({
  functions: ['ghostIdForLogicWebContents'],
  variables: ['executionPipe'],
  callbacks: {
    ping: ['ipcMain.handle', 'ghost-pipe:ping'],
    send: ['ipcMain.handle', 'ghost-pipe:send'],
  },
});

const loadRuntimeFactory = createGhostProductionCallbacks<{
  getGhostRuntime(): GhostRuntime;
}>({
  functions: ['getGhostRuntime'],
  initialize: 'let runtimeSingleton = null;',
});

const sampleGhost: InstalledGhost = {
  dir: '/fixture/pipe',
  enabled: true,
  approval: { state: 'approved', revision: 'r1' },
  manifest: {
    schemaVersion: 3,
    id: 'pipe-demo',
    name: 'Pipe Demo',
    version: '1.0.0',
    kind: 'chip',
    entry: 'main.js',
  },
};

describe('pluginPipeOwnershipCore and Desktop attached-mode plugin runtime fencing', () => {
  afterEach(() => {
    setHostClientMode(false);
  });

  it('distinguishes embedded ownership from Host-attached ownership', () => {
    expect(isEmbeddedPluginLogicAllowed(false)).toBe(true);
    expect(isEmbeddedPluginLogicAllowed(true)).toBe(false);
    expect(embeddedPluginRuntimeBlockedReason(false)).toBeNull();
    expect(embeddedPluginRuntimeBlockedReason(true)).toBe(EMBEDDED_PLUGIN_RUNTIME_OWNED_BY_HOST_REASON);
    expect(() => assertEmbeddedPluginPipeOwner(false)).not.toThrow();
    expect(() => assertEmbeddedPluginPipeOwner(true)).toThrow(EMBEDDED_PLUGIN_RUNTIME_OWNED_BY_HOST_REASON);
  });

  it('refuses ghost-pipe:ping, ghost-pipe:send, and logic webContents lookup in Host-attached mode', async () => {
    let attached = true;
    const requireAvailable = vi.fn();
    const consumers = vi.fn(() => ['panel']);
    const lookupLogicGhost = vi.fn(() => 'pipe-demo');
    const notifyHandle = vi.fn(() => ({ ok: true }));
    const handlers = loadPipeHandlers({
      isHostClientMode: () => attached,
      lookupLogicGhost,
      requireGhostAvailableForActiveSession: requireAvailable,
      nativePluginUi: { consumers },
      getGhostNotifySlot: () => ({ handleNotify: notifyHandle }),
      GHOST_CARD_ACTION_ACK_TYPE: 'card-action-ack',
    });

    expect(handlers.ghostIdForLogicWebContents(7)).toBeNull();
    expect(() => handlers.ping({ sender: { id: 7 } })).toThrow(EMBEDDED_PLUGIN_RUNTIME_OWNED_BY_HOST_REASON);
    await expect(
      handlers.send({ sender: { id: 7, isDestroyed: () => false } }, { type: 'notify', text: 'hi' }),
    ).rejects.toThrow(EMBEDDED_PLUGIN_RUNTIME_OWNED_BY_HOST_REASON);
    expect(requireAvailable).not.toHaveBeenCalled();
    expect(notifyHandle).not.toHaveBeenCalled();
    expect(lookupLogicGhost).not.toHaveBeenCalled();

    attached = false;
    expect(handlers.ghostIdForLogicWebContents(7)).toBe('pipe-demo');
    expect(handlers.ping({ sender: { id: 7 } })).toEqual({
      ok: true,
      id: 'pipe-demo',
      nativeUiConsumers: ['panel'],
    });
    await expect(
      handlers.send({ sender: { id: 7, isDestroyed: () => false } }, { type: 'notify', text: 'hi' }),
    ).resolves.toEqual({ ok: true });
    expect(notifyHandle).toHaveBeenCalledOnce();
  });

  it('blocks Desktop GhostRuntime from spawning Electron logic sandboxes in Host-attached mode', async () => {
    let attached = true;
    const create = vi.fn<() => SandboxHandle>(() => ({
      load: async () => {},
      destroy() {},
      crashForTest() {},
      onGone() {},
    }));
    const noop = () => {};
    const runtime = loadRuntimeFactory({
      GhostRuntime,
      isHostClientMode: () => attached,
      electronSandboxAdapter: { create },
      log: { info: noop, warn: noop },
      pluginRetirement: { admit: () => null },
      getGhostPipeDispatcher: () => ({ onRuntimeState: noop }),
      disposePluginRuntimeHostServices: noop,
      modelPickerSingleton: null,
      pluginInvocations: { invalidate: noop },
      broadcastGhostRuntimeStates: noop,
      releasePluginUiRegions: noop,
      releasePluginAppearance: noop,
      pluginDeviceSync: { invalidate: noop },
      pluginLiveScreenViews: { invalidate: noop },
    }).getGhostRuntime();

    const blocked = await runtime.spawn(sampleGhost);
    expect(blocked).toEqual({ ok: false, reason: EMBEDDED_PLUGIN_RUNTIME_OWNED_BY_HOST_REASON });
    expect(create).not.toHaveBeenCalled();

    attached = false;
    const allowed = await runtime.spawn(sampleGhost);
    expect(allowed).toEqual({ ok: true, state: 'running' });
    expect(create).toHaveBeenCalledOnce();
    runtime.destroyAll();
  });

  it('preserves live host-client-mode toggling semantics', () => {
    expect(isHostClientMode()).toBe(false);
    setHostClientMode(true);
    expect(isHostClientMode()).toBe(true);
    expect(() => assertEmbeddedPluginPipeOwner(isHostClientMode())).toThrow(EMBEDDED_PLUGIN_RUNTIME_OWNED_BY_HOST_REASON);
  });
});
