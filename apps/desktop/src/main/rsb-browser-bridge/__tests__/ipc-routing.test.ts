// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { retainBrowserTab } from '../../../renderer/features/right-sidebar/lib/rsbBrowserBridge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserWebviewPool, BROWSER_WEBVIEW_POOL_CAPACITY } from '../../../renderer/features/right-sidebar/lib/browserWebviewPool';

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

vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: (event: { trusted?: boolean }) => { if (!event.trusted) throw new Error('PERMISSION_DENIED'); },
}));

import { app, ipcMain, webContents, type WebContents } from 'electron';
import {
  RSB_BROWSER_BRIDGE_RETENTION_CHANNEL,
  RSB_BROWSER_BRIDGE_PIN_CHANNEL,
  RSB_BROWSER_BRIDGE_UNPIN_CHANNEL,
  RSB_BROWSER_BRIDGE_RELEASE_CHANNEL,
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
  browserWebviewPool.releaseAll();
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
      expect(owner.send).toHaveBeenCalledWith(RSB_BROWSER_BRIDGE_RESOURCE_EVENT_CHANNEL, { tabId: 'file', kind: 'evict-request', webContentsId: 101 });
      report({ sender: owner }, { ...record, visible: true });
      vi.mocked(app.getAppMetrics).mockReturnValue(metrics(FG_MEMORY_KILL_KB));
      vi.advanceTimersByTime(RESOURCE_WATCHDOG_INTERVAL_MS);
      expect(owner.send).toHaveBeenCalledWith(RSB_BROWSER_BRIDGE_RESOURCE_EVENT_CHANNEL, { tabId: 'file', kind: 'kill-notice', cause: 'memory', webContentsId: 101 });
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
});

it('retention requires a trusted host, the registered source and the exact guest', () => {
  const guest = { ...fakeGuest(7), on: vi.fn(), once: vi.fn(), removeListener: vi.fn() } as unknown as WebContents;
  vi.mocked(webContents.fromId).mockReturnValue(guest);
  const registry = new TabRegistry({ lookupWebContents: webContents.fromId, logger: { info: vi.fn(), warn: vi.fn() } });
  registry.report({ sessionId: 'source', tabId: 'editor', webContentsId: 101 });
  register(registry);
  const retain = handler(RSB_BROWSER_BRIDGE_RETENTION_CHANNEL);
  const request = { sessionId: 'source', tabId: 'editor', webContentsId: 101, retained: true, generation: registry.retentionGeneration('editor') };
  expect(() => retain({ sender: { id: 7 } }, request)).toThrow('PERMISSION_DENIED');
  expect(() => retain({ trusted: true, sender: { id: 8 } }, request)).toThrow('PERMISSION_DENIED');
  expect(() => retain({ trusted: true, sender: { id: 7 } }, { ...request, sessionId: 'other' })).toThrow('NOT_FOUND');
  expect(() => retain({ trusted: true, sender: { id: 7 } }, { ...request, webContentsId: 102 })).toThrow('NOT_FOUND');
  const event = { trusted: true, sender: { id: 7 } };
  expect(() => retain(event, { ...request, generation: undefined })).toThrow('INVALID_PARAMS');
  expect(() => retain(event, { ...request, generation: request.generation - 1 })).toThrow('INVALID_PARAMS');
  expect(retain(event, request)).toEqual({ retained: true, webContentsId: 101, generation: request.generation });
  expect(retain(event, { ...request, retained: undefined })).toEqual({ retained: true, webContentsId: 101, generation: request.generation });
  expect(retain(event, { ...request, retained: false })).toEqual({ retained: false, webContentsId: 101, generation: request.generation });
});

it.each([
  { dispatch: 'before-crash', retained: true },
  { dispatch: 'after-crash', retained: true },
  { dispatch: 'before-crash', retained: false },
  { dispatch: 'after-crash', retained: false },
])('rejects stale retention=$retained dispatched $dispatch without leaking a slot', async ({ dispatch, retained }) => {
  const guest = Object.assign(new EventEmitter(), fakeGuest(7), { hostWebContents: { id: 7, isDestroyed: () => false, send: vi.fn() } });
  vi.mocked(webContents.fromId).mockReturnValue(guest as unknown as WebContents);
  const registry = new TabRegistry({ lookupWebContents: webContents.fromId, logger: { info: vi.fn(), warn: vi.fn() } });
  const record = { sessionId: 'source', tabId: 'editor', webContentsId: guest.id };
  registry.report(record);
  register(registry);
  const entry = browserWebviewPool.acquire(record.tabId);
  Object.assign(entry.webview, { getWebContentsId: () => guest.id });
  const retain = handler(RSB_BROWSER_BRIDGE_RETENTION_CHANNEL);
  const event = { trusted: true, sender: { id: 7 } };
  let deliver!: () => void;
  let queued!: () => void;
  const ready = new Promise<void>((resolve) => { queued = resolve; });
  const api = vi.fn(async (input: { retained?: boolean }) => {
    if (input.retained === undefined) return retain(event, input);
    const result = dispatch === 'before-crash' ? retain(event, input) : undefined;
    return new Promise((resolve, reject) => {
      deliver = () => {
        try { resolve(dispatch === 'before-crash' ? result : retain(event, input)); }
        catch (error) { reject(error); }
      };
      queued();
    });
  });
  const previous = window.electronAPI;
  Object.assign(window, { electronAPI: { rsbBrowserBridge: { retention: api } } });
  try {
    const pending = retainBrowserTab(record.sessionId, record.tabId, retained);
    const rejected = expect(pending).rejects.toThrow();
    await ready;
    guest.emit('render-process-gone', {}, { reason: 'crashed' });
    entry.webview.dispatchEvent(Object.assign(new Event('render-process-gone'), { details: { reason: 'crashed' } }));
    const newlyRetained = !retained;
    if (newlyRetained) {
      retain(event, { ...record, retained: true, generation: registry.retentionGeneration(record.tabId) });
      browserWebviewPool.setRetained(record.tabId, true);
    }
    deliver();
    await rejected;
    expect(registry.isRetained(record.tabId)).toBe(newlyRetained);
    expect(browserWebviewPool.isRetained(record.tabId)).toBe(newlyRetained);
    const oldGeneration = registry.retentionGeneration(record.tabId);
    registry.report(record);
    expect(registry.retentionGeneration(record.tabId)).toBe(oldGeneration);
    api.mockImplementation(async (input) => retain(event, input));
    expect(await retainBrowserTab(record.sessionId, record.tabId, true)).toBe(true);
    expect(registry.isRetained(record.tabId)).toBe(true);
    expect(browserWebviewPool.isRetained(record.tabId)).toBe(true);
  } finally {
    Object.assign(window, { electronAPI: previous });
  }
});

it('does not reuse a retention generation after release and re-registration', () => {
  const guest = Object.assign(new EventEmitter(), fakeGuest(7));
  vi.mocked(webContents.fromId).mockReturnValue(guest as unknown as WebContents);
  const registry = new TabRegistry({ lookupWebContents: webContents.fromId, logger: { info: vi.fn(), warn: vi.fn() } });
  const record = { sessionId: 'source', tabId: 'editor', webContentsId: guest.id };
  registry.report(record);
  register(registry);
  const retain = handler(RSB_BROWSER_BRIDGE_RETENTION_CHANNEL);
  const event = { trusted: true, sender: { id: 7 } };
  const generation = registry.retentionGeneration(record.tabId);
  registry.release(record.tabId);
  registry.report(record);
  expect(() => retain(event, { ...record, retained: true, generation })).toThrow('INVALID_PARAMS');
  expect(registry.isRetained(record.tabId)).toBe(false);
});

it.each(['crash', 'replace-live', 'replace-dead'])('restores pool capacity and lease independence after %s', (transition) => {
  const owner = { id: 7, isDestroyed: () => false, send: vi.fn((channel: string, payload: { tabId: string }) => {
    if (channel === RSB_BROWSER_BRIDGE_PIN_CHANNEL) browserWebviewPool.pinForAutomation(payload.tabId);
    if (channel === RSB_BROWSER_BRIDGE_UNPIN_CHANNEL) browserWebviewPool.unpinForAutomation(payload.tabId);
  }) };
  const guest = Object.assign(new EventEmitter(), fakeGuest(owner.id), { hostWebContents: owner });
  vi.mocked(webContents.fromId).mockReturnValue(guest as unknown as WebContents);
  const registry = new TabRegistry({ lookupWebContents: webContents.fromId, logger: { info: vi.fn(), warn: vi.fn() } });
  register(registry);
  const record = { sessionId: 'synthetic-task', tabId: 'editor', webContentsId: guest.id };
  const editor = browserWebviewPool.acquire(record.tabId);
  registry.report(record);
  const finishTool = registry.acquirePinLease(record.tabId);
  for (let i = 1; i < BROWSER_WEBVIEW_POOL_CAPACITY; i++) {
    browserWebviewPool.acquire('other-' + i);
    browserWebviewPool.pinForAutomation('other-' + i);
  }
  expect(() => browserWebviewPool.acquire('next')).toThrow('BROWSER_CAPACITY_PROTECTED');
  if (transition === 'crash') {
    guest.emit('render-process-gone', {}, { reason: 'crashed' });
    registry.report(record);
    finishTool();
  } else {
    const replacement = Object.assign(new EventEmitter(), fakeGuest(owner.id), { id: 202, hostWebContents: owner });
    vi.mocked(webContents.fromId).mockImplementation((id) =>
      (id === 202 ? replacement : transition === 'replace-live' ? guest : undefined) as WebContents | undefined);
    registry.report({ ...record, webContentsId: 202 });
    expect(browserWebviewPool.isPinnedForAutomation(record.tabId)).toBe(false);
    const finishReplacement = registry.acquirePinLease(record.tabId);
    finishTool();
    expect(browserWebviewPool.isPinnedForAutomation(record.tabId)).toBe(true);
    finishReplacement();
  }
  expect(owner.send).toHaveBeenCalledWith(RSB_BROWSER_BRIDGE_UNPIN_CHANNEL, { tabId: record.tabId });
  expect(browserWebviewPool.peek(record.tabId)).toBe(editor);
  expect(() => browserWebviewPool.acquire('next')).not.toThrow();
  expect(browserWebviewPool.peek(record.tabId)).toBeNull();
  expect(browserWebviewPool.peek('other-1')).not.toBeNull();
});
