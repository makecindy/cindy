import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
  return {
    app: { getAppMetrics: vi.fn(() => []) },
    clipboard: { writeImage: vi.fn() },
    ipcMain: {
      handle: vi.fn((channel: string, handler: (event: unknown, payload: unknown) => unknown) => {
        handlers.set(channel, handler);
      }),
      __handlers: handlers,
    },
    webContents: { fromId: vi.fn() },
  };
});

import { app, ipcMain, webContents, type WebContents } from 'electron';
import {
  RSB_BROWSER_BRIDGE_AUTOMATION_FEEDBACK_CHANNEL,
  RSB_BROWSER_BRIDGE_PIN_CHANNEL,
  RSB_BROWSER_BRIDGE_UNPIN_CHANNEL,
  RSB_BROWSER_BRIDGE_RELEASE_CHANNEL,
  RSB_BROWSER_BRIDGE_REPORT_CHANNEL,
  RSB_BROWSER_BRIDGE_SNAPSHOT_CHANNEL,
  RSB_FILE_PREVIEW_OPENER_CHANNEL,
  RSB_BROWSER_BRIDGE_RESOURCE_EVENT_CHANNEL,
} from '../../../shared/rsbBrowserBridge.js';
import { _resetRsbBrowserBridgeIpcForTests, registerRsbBrowserBridgeIpc } from '../ipc.js';
import { BG_MEMORY_EVICT_KB, FG_MEMORY_KILL_KB, RESOURCE_WATCHDOG_INTERVAL_MS } from '../resource-watchdog.js';
import { TabRegistry } from '../registry.js';

function handler(channel: string) {
  const handlers = (ipcMain as unknown as {
    __handlers: Map<string, (event: unknown, payload: unknown) => unknown>;
  }).__handlers;
  const registered = handlers.get(channel);
  if (!registered) throw new Error(`missing handler: ${channel}`);
  return registered;
}

function fakeGuest(ownerId: number) {
  return {
    id: 101,
    hostWebContents: { id: ownerId },
    isDestroyed: () => false,
    getType: () => 'webview',
  };
}

function makeRegistry(target: unknown) {
  let pinListener: ((tabId: string, pinned: boolean) => void) | undefined;
  return {
    registry: {
      getWebContentsByTabId: () => target,
      release: vi.fn(),
      onPinChange: (listener: (tabId: string, pinned: boolean) => void) => {
        pinListener = listener;
        return () => undefined;
      },
      listAll: () => [],
      isPinned: () => false,
    } as unknown as TabRegistry,
    emitPin: (tabId: string, pinned: boolean) => pinListener?.(tabId, pinned),
  };
}

function register(registry: TabRegistry) {
  registerRsbBrowserBridgeIpc({
    registry,
    getHostWebContents: () => null,
    logger: { info: vi.fn(), warn: vi.fn() },
  });
}

beforeEach(() => {
  _resetRsbBrowserBridgeIpcForTests();
  (ipcMain as unknown as { __handlers: Map<string, unknown> }).__handlers.clear();
});

afterEach(() => {
  _resetRsbBrowserBridgeIpcForTests();
});

describe('RSB browser bridge ownership routing', () => {
  it('attributes preview links to their host for the lifetime of the guest', () => {
    const owner = { id: 7, send: vi.fn(), isDestroyed: () => false };
    const mockGuest = { ...fakeGuest(7), hostWebContents: owner, once: vi.fn() };
    const guest = mockGuest as unknown as WebContents;
    vi.mocked(webContents.fromId).mockReturnValue(guest);
    const registry = new TabRegistry({ lookupWebContents: webContents.fromId, logger: { info: vi.fn(), warn: vi.fn() } });
    register(registry);
    const report = handler(RSB_FILE_PREVIEW_OPENER_CHANNEL);
    const record = { sessionId: 'source-task', tabId: 'file-preview', webContentsId: 101 };
    const notify = vi.fn();
    registry.onReport(notify);
    expect(() => report({ sender: { id: 9 } }, record)).toThrow(/INVALID_PARAMS/);
    expect(registry.findByWebContentsId(101)).toBeNull();
    report({ sender: { id: 7 } }, record);
    expect(notify).toHaveBeenCalledWith(record);
    expect(registry.findByWebContentsId(101)).toEqual(record);
    expect(registry.listBySession('source-task')).toEqual([]);
    expect(registry.getWebContentsByTabId('file-preview')).toBeNull();
    const closeChild = registry.acquirePinLease(record.tabId);
    expect(owner.send).toHaveBeenCalledWith(RSB_BROWSER_BRIDGE_PIN_CHANNEL, { tabId: record.tabId });
    closeChild();
    expect(owner.send).toHaveBeenCalledWith(RSB_BROWSER_BRIDGE_UNPIN_CHANNEL, { tabId: record.tabId });
    mockGuest.isDestroyed = () => true;
    mockGuest.once.mock.calls.find(([event]) => event === 'destroyed')![1]();
    expect(registry.findByWebContentsId(101)).toBeNull();
    vi.mocked(webContents.fromId).mockReset();
  });

  it('routes preview resource limits to its owner and preserves the automation boundary', () => {
    vi.useFakeTimers();
    try {
      const owner = { id: 7, send: vi.fn(), once: vi.fn(), isDestroyed: () => false };
      const guest = { ...fakeGuest(owner.id), hostWebContents: owner, once: vi.fn(),
        getOSProcessId: () => 88, isCurrentlyAudible: () => false, forcefullyCrashRenderer: vi.fn() };
      vi.mocked(webContents.fromId).mockReturnValue(guest as unknown as WebContents);
      const metrics = (memory: number) => [{ pid: 88, memory: { workingSetSize: memory }, cpu: { percentCPUUsage: 0 } }] as ReturnType<typeof app.getAppMetrics>;
      vi.mocked(app.getAppMetrics).mockReturnValue(metrics(BG_MEMORY_EVICT_KB));
      const registry = new TabRegistry({ lookupWebContents: webContents.fromId, logger: { info: vi.fn(), warn: vi.fn() } });
      register(registry);
      const report = handler(RSB_FILE_PREVIEW_OPENER_CHANNEL);
      const record = { sessionId: 'source', tabId: 'file', webContentsId: 101 };
      report({ sender: owner }, { ...record, visible: true });
      vi.advanceTimersByTime(RESOURCE_WATCHDOG_INTERVAL_MS);
      expect(owner.send).not.toHaveBeenCalled();
      report({ sender: owner }, { ...record, visible: false });
      vi.advanceTimersByTime(RESOURCE_WATCHDOG_INTERVAL_MS);
      expect(owner.send).toHaveBeenCalledWith(RSB_BROWSER_BRIDGE_RESOURCE_EVENT_CHANNEL, { tabId: 'file', kind: 'evict-request' });
      report({ sender: owner }, { ...record, visible: true });
      vi.mocked(app.getAppMetrics).mockReturnValue(metrics(FG_MEMORY_KILL_KB));
      vi.advanceTimersByTime(RESOURCE_WATCHDOG_INTERVAL_MS);
      expect(owner.send).toHaveBeenCalledWith(RSB_BROWSER_BRIDGE_RESOURCE_EVENT_CHANNEL, { tabId: 'file', kind: 'kill-notice', cause: 'memory' });
      expect(guest.forcefullyCrashRenderer).toHaveBeenCalledOnce();
      expect(registry.listAll()).toEqual([]);
      expect(registry.getWebContentsByTabId('file')).toBeNull();
    } finally {
      vi.mocked(app.getAppMetrics).mockReturnValue([]);
      vi.mocked(webContents.fromId).mockReset();
      vi.useRealTimers();
    }
  });

  it('routes pin changes to the renderer that owns the tab', () => {
    const guest = fakeGuest(7);
    const owner = { id: 7, send: vi.fn(), isDestroyed: () => false };
    const harness = makeRegistry(guest);
    (guest as { hostWebContents: unknown }).hostWebContents = owner;
    register(harness.registry);

    harness.emitPin('tab-a', true);

    expect(owner.send).toHaveBeenCalledWith(RSB_BROWSER_BRIDGE_PIN_CHANNEL, { tabId: 'tab-a' });
  });

  it('rejects release from a renderer that does not own the tab', () => {
    const guest = fakeGuest(7);
    const harness = makeRegistry(guest);
    register(harness.registry);

    expect(() =>
      handler(RSB_BROWSER_BRIDGE_RELEASE_CHANNEL)(
        { sender: { id: 9 } },
        { tabId: 'tab-a', webContentsId: guest.id },
      ),
    ).toThrow(/INVALID_PARAMS/);
  });

  it('allows release from the current tab owner', () => {
    const guest = fakeGuest(7);
    const harness = makeRegistry(guest);
    register(harness.registry);

    expect(
      handler(RSB_BROWSER_BRIDGE_RELEASE_CHANNEL)(
        { sender: { id: 7 } },
        { tabId: 'tab-a', webContentsId: guest.id },
      ),
    ).toEqual({ ok: true });
  });

  it('routes automation feedback to the tab owner and delivers clear after guest destruction', () => {
    const owner = { id: 7, send: vi.fn(), isDestroyed: () => false };
    const mockGuest = { ...fakeGuest(7), hostWebContents: owner, once: vi.fn() };
    vi.mocked(webContents.fromId).mockReturnValue(mockGuest as unknown as WebContents);
    const registry = new TabRegistry({
      lookupWebContents: webContents.fromId,
      logger: { info: vi.fn(), warn: vi.fn() },
    });
    register(registry);

    handler(RSB_BROWSER_BRIDGE_REPORT_CHANNEL)(
      { sender: owner },
      { sessionId: 's1', tabId: 'tab-glow', webContentsId: 101 },
    );
    registry.setAutomationControl('tab-glow', true);
    registry.emitAutomationCursor('tab-glow', {
      x: 120,
      y: 240,
      action: 'click',
      pressed: true,
      seq: 1,
    });

    expect(owner.send).toHaveBeenCalledWith(RSB_BROWSER_BRIDGE_AUTOMATION_FEEDBACK_CHANNEL, {
      kind: 'control-state',
      tabId: 'tab-glow',
      active: true,
    });
    expect(owner.send).toHaveBeenCalledWith(RSB_BROWSER_BRIDGE_AUTOMATION_FEEDBACK_CHANNEL, {
      kind: 'cursor',
      tabId: 'tab-glow',
      cursor: { x: 120, y: 240, action: 'click', pressed: true, seq: 1 },
    });

    const snap = handler(RSB_BROWSER_BRIDGE_SNAPSHOT_CHANNEL)(
      { sender: owner },
      { liveTabIds: ['tab-glow'] },
    );
    expect(snap).toMatchObject({ ok: true, controlledTabIds: ['tab-glow'] });

    mockGuest.isDestroyed = () => true;
    const destroyedCb = mockGuest.once.mock.calls.find(([event]) => event === 'destroyed')?.[1];
    destroyedCb?.();

    expect(owner.send).toHaveBeenLastCalledWith(RSB_BROWSER_BRIDGE_AUTOMATION_FEEDBACK_CHANNEL, {
      kind: 'control-state',
      tabId: 'tab-glow',
      active: false,
    });
    vi.mocked(webContents.fromId).mockReset();
  });

  it('replays active control-state when a previously controlled tab reports its guest later', () => {
    const owner = { id: 8, send: vi.fn(), isDestroyed: () => false };
    const mockGuest = { ...fakeGuest(8), hostWebContents: owner, once: vi.fn() };
    vi.mocked(webContents.fromId).mockReturnValue(mockGuest as unknown as WebContents);
    const registry = new TabRegistry({
      lookupWebContents: webContents.fromId,
      logger: { info: vi.fn(), warn: vi.fn() },
    });
    register(registry);

    registry.acquireAutomationControlLease('tab-restored');
    expect(owner.send).not.toHaveBeenCalled();

    handler(RSB_BROWSER_BRIDGE_REPORT_CHANNEL)(
      { sender: owner },
      { sessionId: 's1', tabId: 'tab-restored', webContentsId: 108 },
    );

    expect(owner.send).toHaveBeenCalledWith(RSB_BROWSER_BRIDGE_AUTOMATION_FEEDBACK_CHANNEL, {
      kind: 'control-state',
      tabId: 'tab-restored',
      active: true,
    });
    vi.mocked(webContents.fromId).mockReset();
  });

  it('scopes snapshot controlledTabIds to the requesting window and clears prior owner on cross-window move', () => {
    const mainOwner = { id: 10, send: vi.fn(), isDestroyed: () => false };
    const popoutOwner = { id: 11, send: vi.fn(), isDestroyed: () => false };
    const mainGuest = { ...fakeGuest(10), id: 201, hostWebContents: mainOwner, once: vi.fn() };
    const popoutGuest = { ...fakeGuest(11), id: 202, hostWebContents: popoutOwner, once: vi.fn() };
    const guests = new Map<number, unknown>([
      [201, mainGuest],
      [202, popoutGuest],
    ]);
    vi.mocked(webContents.fromId).mockImplementation(
      (id) => (guests.get(id) as WebContents | undefined) ?? undefined,
    );
    const registry = new TabRegistry({
      lookupWebContents: webContents.fromId,
      logger: { info: vi.fn(), warn: vi.fn() },
    });
    register(registry);

    handler(RSB_BROWSER_BRIDGE_REPORT_CHANNEL)(
      { sender: mainOwner },
      { sessionId: 's1', tabId: 'tab-move', webContentsId: 201 },
    );
    const release = registry.acquireAutomationControlLease('tab-move');

    expect(
      handler(RSB_BROWSER_BRIDGE_SNAPSHOT_CHANNEL)(
        { sender: mainOwner },
        { liveTabIds: ['tab-move'] },
      ),
    ).toMatchObject({ ok: true, controlledTabIds: ['tab-move'] });

    expect(
      handler(RSB_BROWSER_BRIDGE_SNAPSHOT_CHANNEL)(
        { sender: popoutOwner },
        { liveTabIds: [] },
      ),
    ).toMatchObject({ ok: true, controlledTabIds: [] });

    mainOwner.send.mockClear();
    popoutOwner.send.mockClear();

    handler(RSB_BROWSER_BRIDGE_REPORT_CHANNEL)(
      { sender: popoutOwner },
      { sessionId: 's1', tabId: 'tab-move', webContentsId: 202 },
    );

    expect(mainOwner.send).toHaveBeenCalledWith(RSB_BROWSER_BRIDGE_AUTOMATION_FEEDBACK_CHANNEL, {
      kind: 'control-state',
      tabId: 'tab-move',
      active: false,
    });
    expect(popoutOwner.send).toHaveBeenCalledWith(RSB_BROWSER_BRIDGE_AUTOMATION_FEEDBACK_CHANNEL, {
      kind: 'control-state',
      tabId: 'tab-move',
      active: true,
    });

    release();
    expect(popoutOwner.send).toHaveBeenLastCalledWith(RSB_BROWSER_BRIDGE_AUTOMATION_FEEDBACK_CHANNEL, {
      kind: 'control-state',
      tabId: 'tab-move',
      active: false,
    });
    vi.mocked(webContents.fromId).mockReset();
  });
});
