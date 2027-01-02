import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { writeFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createBrowserMcpServer } from '@cindy/mcps';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';

import { TabRegistry, type TabRecord } from '../../../rsb-browser-bridge/registry.js';
import type {
  RsbBrowserBridgeTabOp,
  RsbBrowserBridgeTabOpResult,
} from '../../../../shared/rsbBrowserBridge.js';
import * as rendererBridge from '../../../rsb-browser-bridge/renderer-bridge.js';
import { RsbWebviewBackend } from '../rsb-webview-backend.js';

interface FakeRegistry extends TabRegistry {
  pinHistory: Array<{ op: 'pin' | 'unpin'; tabId: string }>;
  activePinLeases: Set<symbol>;
}

function fakeRegistry(rows: TabRecord[], wcMap: Map<string, WebContents>): FakeRegistry {
  const pinHistory: Array<{ op: 'pin' | 'unpin'; tabId: string }> = [];
  const activePinLeases = new Set<symbol>();
  const reg = {
    onReport: vi.fn(() => vi.fn()),
    listAll: () => rows.slice(),
    listBySession: (sid: string) => rows.filter((r) => r.sessionId === sid),
    getWebContentsByTabId: (tabId: string) => wcMap.get(tabId) ?? null,
    findByWebContentsId: (webContentsId: number) => rows.find((r) => r.webContentsId === webContentsId) ?? null,
    listPinned: () => (activePinLeases.size > 0 ? ['t1'] : []),
    isPinned: () => activePinLeases.size > 0,
    pin: (tabId: string) => {
      pinHistory.push({ op: 'pin', tabId });
      return true;
    },
    unpin: (tabId: string) => {
      pinHistory.push({ op: 'unpin', tabId });
      return true;
    },
    acquirePinLease: (tabId: string) => {
      const token = Symbol(tabId);
      activePinLeases.add(token);
      pinHistory.push({ op: 'pin', tabId });
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        activePinLeases.delete(token);
        pinHistory.push({ op: 'unpin', tabId });
      };
    },
    pinHistory,
    activePinLeases,
  };
  return reg as unknown as FakeRegistry;
}

function fakeWc(opts?: { url?: string; title?: string }): WebContents & {
  loadURLMock: ReturnType<typeof vi.fn>;
  capturePageMock: ReturnType<typeof vi.fn>;
  printToPDFMock: ReturnType<typeof vi.fn>;
  consoleListeners: Array<(...args: unknown[]) => void>;
} {
  const wc = {
    getURL: () => opts?.url ?? 'https://example.com',
    getTitle: () => opts?.title ?? 'Example',
    isDestroyed: () => false,
    loadURL: vi.fn(async () => undefined),
    capturePage: vi.fn(async () => ({
      toPNG: () => Buffer.from('PNGDATA'),
      toJPEG: (quality: number) => Buffer.from(`JPEGDATA-${quality}`),
    })),
    printToPDF: vi.fn(async () => Buffer.from('PDFDATA')),
    on: vi.fn(),
    consoleListeners: [] as Array<(...args: unknown[]) => void>,
  };
  wc.on.mockImplementation((event: string, fn: (...args: unknown[]) => void) => {
    if (event === 'console-message') wc.consoleListeners.push(fn);
  });
  const result = wc as unknown as WebContents & {
    loadURLMock: typeof wc.loadURL;
    capturePageMock: typeof wc.capturePage;
    printToPDFMock: typeof wc.printToPDF;
    consoleListeners: typeof wc.consoleListeners;
  };
  Object.assign(result, {
    loadURLMock: wc.loadURL,
    capturePageMock: wc.capturePage,
    printToPDFMock: wc.printToPDF,
  });
  return result;
}

function logger() {
  return { info: vi.fn(), warn: vi.fn() };
}

const dispatchTabOpSpy = vi.spyOn(rendererBridge, 'dispatchTabOp');

beforeEach(() => {
  dispatchTabOpSpy.mockReset();
});

afterEach(() => {
  dispatchTabOpSpy.mockReset();
});

describe('RsbWebviewBackend waits for a pinned guest to resume', () => {
  it.each(['confirmed', 'timed out', 'replaced', 'released'] as const)(
    'starts navigation only after a live guest is confirmed (%s)',
    async (outcome) => {
      const owner = fakeWc();
      const guest = Object.assign(fakeWc(), { id: 42, hostWebContents: owner });
      const guests = new Map<string, WebContents>([['t1', guest]]);
      const registry = fakeRegistry([{ sessionId: 's1', tabId: 't1', webContentsId: 42 }], guests);
      const confirmation = Promise.withResolvers<RsbBrowserBridgeTabOpResult>();
      const requestSent = Promise.withResolvers<void>();
      dispatchTabOpSpy.mockImplementationOnce(() => {
        requestSent.resolve();
        return confirmation.promise;
      });
      const log = logger();
      const backend = new RsbWebviewBackend({
        registry,
        getActiveSessionId: () => 's1',
        bridge: { getHostWebContents: () => null, logger: log },
        logger: log,
      });
      try {
        const call = backend.call({ action: 'navigate', targetId: 't1', url: 'https://example.com/game' });
        await requestSent.promise;
        expect(dispatchTabOpSpy).toHaveBeenCalledWith(
          { op: 'confirm-pin', tabId: 't1', webContentsId: 42 },
          expect.anything(),
          expect.any(Function),
          { ensureHost: false, targetWebContents: owner },
        );
        expect(registry.isPinned('t1')).toBe(true);
        expect(guest.loadURLMock).not.toHaveBeenCalled();

        if (outcome === 'replaced') guests.set('t1', fakeWc());
        if (outcome === 'released') backend.clearSessionMarks('s1');
        if (outcome === 'timed out') confirmation.reject(new Error('pin confirmation timed out'));
        else confirmation.resolve({ reqId: 'confirm-1', ok: true });

        const shouldNavigate = outcome === 'confirmed';
        await expect(call).resolves.toMatchObject({ ok: shouldNavigate });
        expect(guest.loadURLMock).toHaveBeenCalledTimes(shouldNavigate ? 1 : 0);
        expect(registry.isPinned('t1')).toBe(false);
      } finally {
        await backend.dispose();
      }
    },
  );
});

describe('RsbWebviewBackend — bundled recipe sessions', () => {
  it('preserves existing CDP input transport and binds native key events to the guest', async () => {
    const wc = fakeWc();
    const send = vi.fn(async (_method: string) => ({}));
    const events: Array<{ type: string; keyCode: string; modifiers?: string[] }> = [];
    Object.assign(wc, {
      executeJavaScript: vi.fn(async () => ({ ok: true })),
      sendInputEvent(this: WebContents, event: { type: string; keyCode: string; modifiers?: string[] }) {
        expect(this).toBe(wc);
        events.push(event);
      },
      removeListener: vi.fn(),
      debugger: { isAttached: () => true, sendCommand: send, on: vi.fn(), removeListener: vi.fn() },
    });
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([{ sessionId: 'owner', tabId: 't', webContentsId: 1 }], new Map([['t', wc]])),
      getActiveSessionId: () => 'owner',
      bridge: { getHostWebContents: () => null, logger: logger() }, logger: logger(),
    });
    try {
      const begin = await backend.call({ action: 'recipeCommand', targetId: 't', recipeCommand: { method: 'Cindy.begin' } });
      const sessionId = (begin.data as { sessionId: string }).sessionId;
      for (const method of ['Input.dispatchKeyEvent', 'Input.insertText']) {
        const reply = await backend.call({ action: 'recipeCommand', targetId: 't', recipeCommand: { method, sessionId, params: { key: 'Enter', text: 'text' } } });
        expect(reply.ok).toBe(true);
        expect(send.mock.calls.some(([sent]) => sent === method)).toBe(true);
      }
      const reply = await backend.call({ action: 'act', targetId: 't', request: { kind: 'press', key: 'Shift+Enter' } });
      expect(reply.ok).toBe(true);
      expect(events).toEqual([
        { type: 'keyDown', keyCode: 'ENTER', modifiers: ['shift'] },
        { type: 'char', keyCode: '\r', modifiers: ['shift'] },
        { type: 'keyUp', keyCode: 'ENTER', modifiers: ['shift'] },
      ]);
    } finally { await backend.dispose(); }
  });

  it('forwards platform and clipboard reader for macOS editing shortcuts on native act press', async () => {
    const wc = fakeWc();
    const events: Array<{ type: string; keyCode: string; modifiers?: string[] }> = [];
    const executeJavaScript = vi.fn(async (source: string) =>
      source.includes('"type":"awaitObserved"')
        ? { ok: true, observed: true, defaultPrevented: false }
        : { ok: true },
    );
    const readClipboardText = vi.fn(() => 'from-clipboard');
    Object.assign(wc, {
      executeJavaScript,
      sendInputEvent(this: WebContents, event: { type: string; keyCode: string; modifiers?: string[] }) {
        expect(this).toBe(wc);
        events.push(event);
      },
      removeListener: vi.fn(),
      debugger: { isAttached: () => true, sendCommand: vi.fn(async () => ({})), on: vi.fn(), removeListener: vi.fn() },
    });
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([{ sessionId: 'owner', tabId: 't', webContentsId: 1 }], new Map([['t', wc]])),
      getActiveSessionId: () => 'owner',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
      platform: 'darwin',
      readClipboardText,
    });
    try {
      const selectReply = await backend.call({ action: 'act', targetId: 't', request: { kind: 'press', key: 'Meta+A' } });
      expect(selectReply.ok).toBe(true);
      expect(readClipboardText).not.toHaveBeenCalled();

      const pasteReply = await backend.call({ action: 'act', targetId: 't', request: { kind: 'press', key: 'Meta+V' } });
      expect(pasteReply.ok).toBe(true);
      expect(readClipboardText).toHaveBeenCalledTimes(1);
      expect(executeJavaScript).toHaveBeenLastCalledWith(
        expect.stringContaining('"command":"paste","pasteText":"from-clipboard"'),
        true,
      );
      expect(events).toEqual([
        { type: 'keyDown', keyCode: 'A', modifiers: ['meta'] },
        { type: 'keyUp', keyCode: 'A', modifiers: ['meta'] },
        { type: 'keyDown', keyCode: 'V', modifiers: ['meta'] },
        { type: 'keyUp', keyCode: 'V', modifiers: ['meta'] },
      ]);
    } finally { await backend.dispose(); }
  });

  it('routes commands to the owning guest, rejects another session and releases listeners', async () => {
    const wc = fakeWc();
    const send = vi.fn(async (_method: string) => ({ root: { nodeId: 42 } }));
    const listeners = new Set<unknown>();
    Object.assign(wc, { removeListener: vi.fn(), debugger: {
      isAttached: () => true, sendCommand: send,
      on: (_event: string, listener: unknown) => { listeners.add(listener); },
      removeListener: (_event: string, listener: unknown) => { listeners.delete(listener); },
    } });
    let activeSession = 'owner';
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([{ sessionId: 'owner', tabId: 't', webContentsId: 1 }], new Map([['t', wc]])),
      getActiveSessionId: () => activeSession,
      bridge: { getHostWebContents: () => null, logger: logger() }, logger: logger(),
    });
    try {
      const begin = await backend.call({ action: 'recipeCommand', targetId: 't', recipeCommand: { method: 'Cindy.begin' } });
      expect(begin.ok).toBe(true);
      const sessionId = (begin.data as { sessionId: string }).sessionId;
      const request = { action: 'recipeCommand' as const, targetId: 't', recipeCommand: { method: 'DOM.getDocument', sessionId } };
      expect((await backend.call(request)).data).toMatchObject({ root: { nodeId: 42 } });
      activeSession = 'other';
      expect((await backend.call(request)).ok).toBe(false);
      expect(send.mock.calls.filter(([method]) => method === 'DOM.getDocument')).toHaveLength(1);
      activeSession = 'owner';
      const before = listeners.size;
      expect((await backend.call({ ...request, recipeCommand: { method: 'Cindy.end', sessionId } })).ok).toBe(true);
      expect(listeners.size).toBeLessThan(before);
    } finally { await backend.dispose(); }
  });

  it('reclaims active recipe sessions and debugger listeners when closing a tab', async () => {
    const wc = fakeWc();
    const listeners = new Set<unknown>();
    Object.assign(wc, {
      removeListener: vi.fn(),
      debugger: {
        isAttached: () => true,
        sendCommand: vi.fn(async () => ({ root: { nodeId: 1 } })),
        on: (_event: string, listener: unknown) => { listeners.add(listener); },
        removeListener: (_event: string, listener: unknown) => { listeners.delete(listener); },
      },
    });
    const hostWc = { id: 99, isDestroyed: () => false } as unknown as WebContents;
    dispatchTabOpSpy.mockResolvedValue({ reqId: 'close-1', ok: true, tabId: 't-close' });
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([{ sessionId: 'owner', tabId: 't-close', webContentsId: 1 }], new Map([['t-close', wc]])),
      getActiveSessionId: () => 'owner',
      bridge: { getHostWebContents: () => hostWc, logger: logger() },
      logger: logger(),
    });
    try {
      const begin = await backend.call({
        action: 'recipeCommand',
        targetId: 't-close',
        recipeCommand: { method: 'Cindy.begin' },
      });
      expect(begin.ok).toBe(true);
      const sessionId = (begin.data as { sessionId: string }).sessionId;
      const beforeCloseListeners = listeners.size;
      expect(beforeCloseListeners).toBeGreaterThan(0);

      const closed = await backend.call({ action: 'close', targetId: 't-close' });
      expect(closed.ok).toBe(true);
      expect(listeners.size).toBeLessThan(beforeCloseListeners);

      const afterClose = await backend.call({
        action: 'recipeCommand',
        targetId: 't-close',
        recipeCommand: { method: 'DOM.getDocument', sessionId },
      });
      expect(afterClose.ok).toBe(false);
    } finally {
      await backend.dispose();
    }
  });

  it('carries the agent cdp action through to the owning guest and releases the session', async () => {
    const wc = fakeWc();
    const sent: Array<[string, Record<string, unknown> | undefined]> = [];
    const send = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      sent.push([method, params]);
      if (method === 'Accessibility.getFullAXTree') return { nodes: [{ nodeId: '1', role: { value: 'button' }, name: { value: 'Reveal code' }, backendDOMNodeId: 41 }] };
      if (method === 'DOM.getContentQuads') return { quads: [[10, 20, 110, 20, 110, 60, 10, 60]] };
      return {};
    });
    const listeners = new Set<unknown>();
    Object.assign(wc, { removeListener: vi.fn(), debugger: {
      isAttached: () => true, sendCommand: send,
      on: (_event: string, listener: unknown) => { listeners.add(listener); },
      removeListener: (_event: string, listener: unknown) => { listeners.delete(listener); },
    } });
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([{ sessionId: 'owner', tabId: 't', webContentsId: 1 }], new Map([['t', wc]])),
      getActiveSessionId: () => 'owner',
      bridge: { getHostWebContents: () => null, logger: logger() }, logger: logger(),
    });
    const server = createBrowserMcpServer({ getRuntime: () => backend, getBackendKind: () => 'rsb-webview' });
    const client = new Client({ name: 'rsb-cdp', version: '0.0.0' });
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
    try {
      const run = () => client.callTool({ name: 'call_tool', arguments: { name: 'browser', args: {
        action: 'cdp', targetId: 't', commands: [{ method: 'nodes' }, { method: 'click', params: { node: 41 } }],
      } } });
      const reply = await run();
      const afterFirst = listeners.size;
      const body = JSON.parse((reply.content as Array<{ text: string }>)[0].text);
      expect(body).toMatchObject({ ok: true, data: { results: [
        { method: 'nodes', result: { nodes: '[41] button "Reveal code"', count: 1 } },
        { method: 'click', result: { clicked: 41, x: 60, y: 40 } },
      ] } });
      expect(sent.filter(([method]) => method === 'Input.dispatchMouseEvent').map(([, params]) => [params?.type, params?.x, params?.y]))
        .toEqual([['mouseMoved', 60, 40], ['mousePressed', 60, 40], ['mouseReleased', 60, 40]]);
      expect((await run()).isError).toBeFalsy();
      expect(listeners.size).toBe(afterFirst);
    } finally { await client.close(); await server.close(); await backend.dispose(); }
  });

  it('rejects recipeCommand mouse events instead of silently dropping when viewport is zero-sized', async () => {
    const wc = fakeWc();
    const sent: string[] = [];
    let viewport = { clientWidth: 0, clientHeight: 0 };
    const send = vi.fn(async (method: string) => {
      sent.push(method);
      if (method === 'Page.getLayoutMetrics') {
        return { cssVisualViewport: viewport };
      }
      return {};
    });
    Object.assign(wc, {
      removeListener: vi.fn(),
      debugger: { isAttached: () => true, sendCommand: send, on: vi.fn(), removeListener: vi.fn() },
    });
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([{ sessionId: 'owner', tabId: 't', webContentsId: 1 }], new Map([['t', wc]])),
      getActiveSessionId: () => 'owner',
      bridge: { getHostWebContents: () => null, logger: logger() }, logger: logger(),
    });
    try {
      const begin = await backend.call({ action: 'recipeCommand', targetId: 't', recipeCommand: { method: 'Cindy.begin' } });
      const sessionId = (begin.data as { sessionId: string }).sessionId;
      const blocked = await backend.call({
        action: 'recipeCommand',
        targetId: 't',
        recipeCommand: { method: 'Input.dispatchMouseEvent', sessionId, params: { type: 'mousePressed', x: 50, y: 50 } },
      });
      expect(blocked.ok).toBe(false);
      expect(blocked.message).toMatch(/viewport has zero size \(0x0\)/);
      expect(sent).not.toContain('Input.dispatchMouseEvent');

      viewport = { clientWidth: 1280, clientHeight: 720 };
      const allowed = await backend.call({
        action: 'recipeCommand',
        targetId: 't',
        recipeCommand: { method: 'Input.dispatchMouseEvent', sessionId, params: { type: 'mousePressed', x: 50, y: 50 } },
      });
      expect(allowed.ok).toBe(true);
      expect(sent).toContain('Input.dispatchMouseEvent');
    } finally { await backend.dispose(); }
  });
});

describe('RsbWebviewBackend — diagnostic actions', () => {
  it('health probe performs a no-side-effect renderer bridge round trip', async () => {
    dispatchTabOpSpy.mockResolvedValueOnce({ reqId: 'probe-1', ok: true });
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([], new Map()),
      getActiveSessionId: () => null,
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    await expect(backend.probeControl()).resolves.toBeUndefined();
    expect(dispatchTabOpSpy).toHaveBeenCalledWith(
      { op: 'probe' },
      expect.any(Object),
      expect.any(Function),
      { ensureHost: false },
    );
  });

  it('manual recovery probe verifies the configured host startup path', async () => {
    dispatchTabOpSpy.mockResolvedValueOnce({ reqId: 'probe-2', ok: true });
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([], new Map()),
      getActiveSessionId: () => null,
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    await expect(backend.probeControl({ ensureHost: true })).resolves.toBeUndefined();
    expect(dispatchTabOpSpy).toHaveBeenCalledWith(
      { op: 'probe' },
      expect.any(Object),
      expect.any(Function),
      { ensureHost: true },
    );
  });

  it('status returns ready + tab count for active session', async () => {
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: {
        getHostWebContents: () => null,
        logger: logger(),
      },
      logger: logger(),
    });

    const res = await backend.call({ action: 'status' });

    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({ backend: 'rsb-webview', sessionId: 's1', tabCount: 1 });
  });

  it('start / stop are no-op success', async () => {
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([], new Map()),
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    expect((await backend.call({ action: 'start' })).ok).toBe(true);
    expect((await backend.call({ action: 'stop' })).ok).toBe(true);
  });

  it('profiles returns a single RSB profile', async () => {
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([], new Map()),
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({ action: 'profiles' });
    const data = res.data as { profiles: Array<{ name: string }> };
    expect(data.profiles).toHaveLength(1);
    expect(data.profiles[0].name).toBe('rsb');
  });

  it('doctor returns registry overview', async () => {
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({ action: 'doctor' });
    expect(res.data).toMatchObject({
      backend: 'rsb-webview',
      ok: true,
      activeSessionId: 's1',
      totalRegisteredTabs: 1,
    });
  });
});

describe('RsbWebviewBackend — tabs', () => {
  it('lists tabs for the active session with url / title from WebContents', async () => {
    const wc = fakeWc({ url: 'https://anthropic.com', title: 'Anthropic' });
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({ action: 'tabs' });
    const data = res.data as { tabs: Array<{ targetId: string; url: string; title: string }> };
    expect(data.tabs).toEqual([
      expect.objectContaining({
        targetId: 't1',
        tabId: 't1',
        url: 'https://anthropic.com',
        title: 'Anthropic',
      }),
    ]);
  });

  it('returns error when no active session', async () => {
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([], new Map()),
      getActiveSessionId: () => null,
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({ action: 'tabs' });
    expect(res.ok).toBe(false);
    expect(res.message).toBe('no active RSB session');
  });

  it('falls back to empty url/title when WebContents getURL/getTitle throw', async () => {
    const wc = {
      getURL: () => {
        throw new Error('not attached');
      },
      getTitle: () => {
        throw new Error('not attached');
      },
      isDestroyed: () => false,
    } as unknown as WebContents;
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({ action: 'tabs' });
    const data = res.data as { tabs: Array<{ url: string; title: string }> };
    expect(data.tabs[0]).toEqual(expect.objectContaining({ url: '', title: '' }));
  });

  it('retains evicted logical tabs alongside newly opened mounted tabs without reopening host', async () => {
    const wcA = fakeWc({ url: 'https://static-a.example/page', title: 'Static A' });
    const wcB = fakeWc({ url: 'https://static-b.example/page', title: 'Static B' });
    const ensureHost = vi.fn(async () => undefined);
    const registry = fakeRegistry(
      [
        { sessionId: 's1', tabId: 't-a', webContentsId: 101 },
        { sessionId: 's1', tabId: 't-b', webContentsId: 102 },
        { sessionId: 's2', tabId: 't-other', webContentsId: 201 },
      ],
      new Map([
        ['t-a', wcA],
        ['t-b', wcB],
        ['t-other', fakeWc({ url: 'https://other-task.example', title: 'Other Task' })],
      ]),
    );
    dispatchTabOpSpy.mockResolvedValueOnce({
      reqId: 'list-1',
      ok: true,
      tabs: [
        { tabId: 't-orig', url: 'https://orig.example/read-only', title: 'Original Page' },
        { tabId: 't-a', url: 'https://static-a.example/initial', title: 'Old A' },
        { tabId: 't-b', url: 'https://static-b.example/page', title: '' },
      ],
    });
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's2',
      bridge: { getHostWebContents: () => null, ensureHost, logger: logger() },
      logger: logger(),
    });

    const res = await backend.call({ action: 'tabs', __mcpSessionId: 's1' } as never);
    expect(res.ok).toBe(true);
    expect(dispatchTabOpSpy).toHaveBeenCalledWith(
      { op: 'list', sessionId: 's1' } satisfies RsbBrowserBridgeTabOp,
      expect.any(Object),
      expect.any(Function),
      { ensureHost: false },
    );
    expect(ensureHost).not.toHaveBeenCalled();
    expect(registry.pinHistory).toEqual([]);
    expect((res.data as { tabs: unknown[] }).tabs).toEqual([
      {
        targetId: 't-orig',
        suggestedTargetId: 't-orig',
        tabId: 't-orig',
        url: 'https://orig.example/read-only',
        title: 'Original Page',
        pinned: false,
      },
      {
        targetId: 't-a',
        suggestedTargetId: 't-a',
        tabId: 't-a',
        url: 'https://static-a.example/page',
        title: 'Static A',
        pinned: false,
      },
      {
        targetId: 't-b',
        suggestedTargetId: 't-b',
        tabId: 't-b',
        url: 'https://static-b.example/page',
        title: 'Static B',
        pinned: false,
      },
    ]);
  });

  it('drops explicitly closed tabs even before async registry release lands and strips unsafe logical metadata', async () => {
    const registry = fakeRegistry(
      [
        { sessionId: 's1', tabId: 't-closed', webContentsId: 101 },
        { sessionId: 's2', tabId: 't-s2', webContentsId: 202 },
      ],
      new Map([
        ['t-closed', fakeWc({ url: 'https://closed.example', title: 'Closed' })],
        ['t-s2', fakeWc({ url: 'https://foreign.example', title: 'Foreign' })],
      ]),
    );
    dispatchTabOpSpy.mockResolvedValueOnce({
      reqId: 'list-2',
      ok: true,
      tabs: [
        {
          tabId: 't-cred',
          url: 'https://alice:secret@safe.example/doc?view=1',
          title: 'Safe Doc',
          favicon: 'data:image/png;base64,secret',
          nativePopupSurfaceId: 'surf-1',
        } as unknown as { tabId: string; url: string; title: string },
        {
          tabId: 't-js',
          url: 'javascript:alert(1)',
          title: 'Untrusted Scheme',
        },
        {
          tabId: 't-cred',
          url: 'https://dup.example',
          title: 'Dup',
        },
      ],
    });
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    const res = await backend.call({ action: 'tabs' });
    expect(res.ok).toBe(true);
    expect((res.data as { tabs: unknown[] }).tabs).toEqual([
      {
        targetId: 't-cred',
        suggestedTargetId: 't-cred',
        tabId: 't-cred',
        url: 'https://safe.example/doc?view=1',
        title: 'Safe Doc',
        pinned: false,
      },
      {
        targetId: 't-js',
        suggestedTargetId: 't-js',
        tabId: 't-js',
        url: '',
        title: 'Untrusted Scheme',
        pinned: false,
      },
    ]);
  });

  it('does not mix stale logical title onto a live guest that navigated to a different URL', async () => {
    const wc = fakeWc({ url: 'https://new-destination.example/page', title: '' });
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    dispatchTabOpSpy.mockResolvedValueOnce({
      reqId: 'list-3',
      ok: true,
      tabs: [{ tabId: 't1', url: 'https://old.example/page', title: 'Old Page Title' }],
    });
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    const res = await backend.call({ action: 'tabs' });
    expect(res.ok).toBe(true);
    expect((res.data as { tabs: Array<{ url: string; title: string }> }).tabs).toEqual([
      expect.objectContaining({
        tabId: 't1',
        url: 'https://new-destination.example/page',
        title: '',
      }),
    ]);
  });

  it('falls back to TabRegistry when logical list op rejects while backend is active, but fails on dispose', async () => {
    const wc = fakeWc({ url: 'https://fallback.example', title: 'Fallback' });
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    dispatchTabOpSpy.mockRejectedValueOnce(new Error('host renderer not available'));
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    const fallbackRes = await backend.call({ action: 'tabs' });
    expect(fallbackRes.ok).toBe(true);
    expect((fallbackRes.data as { tabs: Array<{ tabId: string; url: string }> }).tabs).toEqual([
      expect.objectContaining({ tabId: 't1', url: 'https://fallback.example' }),
    ]);

    let rejectInflight: ((err: Error) => void) | undefined;
    dispatchTabOpSpy.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectInflight = reject; }),
    );
    const pendingTabs = backend.call({ action: 'tabs' });
    await Promise.resolve();
    const disposing = backend.dispose();
    rejectInflight?.(new Error('bridge closed'));
    await disposing;
    await expect(pendingTabs).resolves.toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
  });

  it('MCP browser tabs tool retains evicted original tab after opening A and B and drops it on close', async () => {
    const wcMap = new Map<number, WebContents>();
    const makeLiveWc = (url: string, title: string) =>
      Object.assign(fakeWc({ url, title }), {
        once: vi.fn(),
        removeListener: vi.fn(),
      }) as unknown as WebContents;
    wcMap.set(10, makeLiveWc('https://orig.example/read-only', 'Original'));
    wcMap.set(11, makeLiveWc('https://a.example/static', 'Static A'));
    wcMap.set(12, makeLiveWc('https://b.example/static', 'Static B'));

    const registry = new TabRegistry({
      lookupWebContents: (id) => wcMap.get(id) ?? null,
      logger: logger(),
    });
    registry.report({ sessionId: 's1', tabId: 't-orig', webContentsId: 10 });
    registry.report({ sessionId: 's1', tabId: 't-a', webContentsId: 11 });
    registry.report({ sessionId: 's1', tabId: 't-b', webContentsId: 12 });
    registry.release('t-orig', 10);
    expect(registry.listBySession('s1').map((r) => r.tabId)).toEqual(['t-a', 't-b']);

    const logicalStore = [
      { tabId: 't-orig', url: 'https://orig.example/read-only', title: 'Original' },
      { tabId: 't-a', url: 'https://a.example/static', title: 'Static A' },
      { tabId: 't-b', url: 'https://b.example/static', title: 'Static B' },
    ];
    dispatchTabOpSpy.mockImplementation(async (op) => {
      if (op.op === 'list' && op.sessionId === 's1') {
        return { reqId: 'mcp-list', ok: true, tabs: logicalStore.slice() };
      }
      if (op.op === 'close' && op.sessionId === 's1') {
        const idx = logicalStore.findIndex((t) => t.tabId === op.tabId);
        if (idx >= 0) logicalStore.splice(idx, 1);
        registry.release(op.tabId);
        return { reqId: 'mcp-close', ok: true, tabId: op.tabId };
      }
      return { reqId: 'other', ok: false, error: 'unexpected op' };
    });

    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const server = createBrowserMcpServer({
      getRuntime: () => backend,
      getBackendKind: () => 'rsb-webview',
    });
    const client = new Client({ name: 'rsb-tabs-16277', version: '0.0.0' });
    const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
    try {
      const firstReply = await client.callTool({
        name: 'call_tool',
        arguments: { name: 'browser', args: { action: 'tabs' } },
      });
      const firstBody = JSON.parse((firstReply.content as Array<{ text: string }>)[0].text);
      expect(firstBody.ok).toBe(true);
      expect(firstBody.data.tabs.map((t: { targetId: string; url: string; title: string }) => ({
        targetId: t.targetId,
        url: t.url,
        title: t.title,
      }))).toEqual([
        { targetId: 't-orig', url: 'https://orig.example/read-only', title: 'Original' },
        { targetId: 't-a', url: 'https://a.example/static', title: 'Static A' },
        { targetId: 't-b', url: 'https://b.example/static', title: 'Static B' },
      ]);

      const closeReply = await client.callTool({
        name: 'call_tool',
        arguments: { name: 'browser', args: { action: 'close', targetId: 't-orig' } },
      });
      expect(JSON.parse((closeReply.content as Array<{ text: string }>)[0].text).ok).toBe(true);

      const secondReply = await client.callTool({
        name: 'call_tool',
        arguments: { name: 'browser', args: { action: 'tabs' } },
      });
      const secondBody = JSON.parse((secondReply.content as Array<{ text: string }>)[0].text);
      expect(secondBody.ok).toBe(true);
      expect(secondBody.data.tabs.map((t: { targetId: string }) => t.targetId)).toEqual([
        't-a',
        't-b',
      ]);
    } finally {
      await client.close();
      await server.close();
      await backend.dispose();
    }
  });

  it('preserves live tabs hosted by a popped-out window while still dropping same-host closed tabs', async () => {
    const mainHostWc = { id: 1, isDestroyed: () => false } as unknown as WebContents;
    const poppedHostWc = { id: 2, isDestroyed: () => false } as unknown as WebContents;
    const closedSameHostWc = Object.assign(
      fakeWc({ url: 'https://closed-same-host.example', title: 'Closed' }),
      { hostWebContents: mainHostWc },
    ) as unknown as WebContents;
    const poppedLiveWc = Object.assign(
      fakeWc({ url: 'https://popped-memory-only.example', title: 'Popped Tab' }),
      { hostWebContents: poppedHostWc },
    ) as unknown as WebContents;

    const registry = fakeRegistry(
      [
        { sessionId: 's1', tabId: 't-closed-local', webContentsId: 101 },
        { sessionId: 's1', tabId: 't-popped-live', webContentsId: 102 },
        { sessionId: 's2', tabId: 't-other-session', webContentsId: 201 },
      ],
      new Map([
        ['t-closed-local', closedSameHostWc],
        ['t-popped-live', poppedLiveWc],
        ['t-other-session', Object.assign(fakeWc({ url: 'https://other.example', title: 'Other' }), { hostWebContents: poppedHostWc }) as unknown as WebContents],
      ]),
    );
    dispatchTabOpSpy.mockResolvedValueOnce({
      reqId: 'list-multi-win',
      ok: true,
      tabs: [{ tabId: 't-evicted-main', url: 'https://evicted.example', title: 'Evicted Main' }],
    });
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => mainHostWc, logger: logger() },
      logger: logger(),
    });

    const res = await backend.call({ action: 'tabs' });
    expect(res.ok).toBe(true);
    expect((res.data as { tabs: Array<{ tabId: string; url: string; title: string }> }).tabs).toEqual([
      expect.objectContaining({
        tabId: 't-evicted-main',
        url: 'https://evicted.example',
        title: 'Evicted Main',
      }),
      expect.objectContaining({
        tabId: 't-popped-live',
        url: 'https://popped-memory-only.example',
        title: 'Popped Tab',
      }),
    ]);
  });

  it('retains evicted memory-only tabs created in popped-out windows, filters non-hosted stale entries, and overrides stale primary copies', async () => {
    const mainHostWc = { id: 1, isDestroyed: () => false } as unknown as WebContents;
    const poppedHostWc = { id: 2, isDestroyed: () => false } as unknown as WebContents;
    const closedInPopoutWc = Object.assign(
      fakeWc({ url: 'https://closed-in-popout.example', title: 'Closed In Popout' }),
      { hostWebContents: poppedHostWc },
    ) as unknown as WebContents;

    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't-pop-closed', webContentsId: 205 }],
      new Map([['t-pop-closed', closedInPopoutWc]]),
    );

    dispatchTabOpSpy.mockImplementation(async (_op, _bridge, _assertActive, dispatchOptions) => {
      if (dispatchOptions?.targetWebContents === poppedHostWc) {
        return {
          reqId: 'list-popout',
          ok: true,
          tabs: [
            { tabId: 't-pop-navigated', url: 'https://after-nav.example/path', title: 'After Nav' },
            { tabId: 't-pop-created', url: 'https://user:secret@plus.example/doc', title: 'Plus Tab' },
            { tabId: 't-stale-main-closed', url: 'https://stale.example', title: 'Stale Closed' },
          ],
        };
      }
      return {
        reqId: 'list-primary',
        ok: true,
        tabs: [
          { tabId: 't-main-evicted', url: 'https://main.example', title: 'Main Tab' },
          { tabId: 't-pop-navigated', url: 'https://before-nav.example', title: 'Before Nav' },
        ],
      };
    });

    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: {
        getHostWebContents: () => mainHostWc,
        getAdditionalListHostsForSession: (sid) =>
          sid === 's1'
            ? [
                {
                  webContents: poppedHostWc,
                  tabIds: ['t-pop-navigated', 't-pop-created', 't-pop-closed'],
                },
              ]
            : [],
        logger: logger(),
      },
      logger: logger(),
    });

    const res = await backend.call({ action: 'tabs' });
    expect(res.ok).toBe(true);
    expect(dispatchTabOpSpy).toHaveBeenCalledTimes(2);
    expect(dispatchTabOpSpy).toHaveBeenNthCalledWith(
      2,
      { op: 'list', sessionId: 's1' },
      expect.any(Object),
      expect.any(Function),
      { ensureHost: false, targetWebContents: poppedHostWc },
    );
    expect((res.data as { tabs: Array<{ tabId: string; url: string; title: string }> }).tabs).toEqual([
      expect.objectContaining({
        tabId: 't-main-evicted',
        url: 'https://main.example',
        title: 'Main Tab',
      }),
      expect.objectContaining({
        tabId: 't-pop-navigated',
        url: 'https://after-nav.example/path',
        title: 'After Nav',
      }),
      expect.objectContaining({
        tabId: 't-pop-created',
        url: 'https://plus.example/doc',
        title: 'Plus Tab',
      }),
    ]);
  });

  it('degrades gracefully when a popped-out window list query fails while keeping primary and live popped-out tabs', async () => {
    const mainHostWc = { id: 1, isDestroyed: () => false } as unknown as WebContents;
    const poppedHostWc = { id: 2, isDestroyed: () => false } as unknown as WebContents;
    const poppedLiveWc = Object.assign(
      fakeWc({ url: 'https://popped-still-live.example', title: 'Popped Live' }),
      { hostWebContents: poppedHostWc },
    ) as unknown as WebContents;

    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't-pop-live', webContentsId: 206 }],
      new Map([['t-pop-live', poppedLiveWc]]),
    );

    dispatchTabOpSpy.mockImplementation(async (_op, _bridge, _assertActive, dispatchOptions) => {
      if (dispatchOptions?.targetWebContents === poppedHostWc) {
        throw new Error('popout window timed out');
      }
      return {
        reqId: 'list-primary',
        ok: true,
        tabs: [{ tabId: 't-main', url: 'https://main.example', title: 'Main' }],
      };
    });

    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: {
        getHostWebContents: () => mainHostWc,
        getAdditionalListHostsForSession: () => [
          { webContents: poppedHostWc, tabIds: ['t-pop-live'] },
        ],
        logger: logger(),
      },
      logger: logger(),
    });

    const res = await backend.call({ action: 'tabs' });
    expect(res.ok).toBe(true);
    expect((res.data as { tabs: Array<{ tabId: string; url: string; title: string }> }).tabs).toEqual([
      expect.objectContaining({ tabId: 't-main', url: 'https://main.example', title: 'Main' }),
      expect.objectContaining({ tabId: 't-pop-live', url: 'https://popped-still-live.example', title: 'Popped Live' }),
    ]);
  });

  it('preserves live same-host TabRegistry records when primary host reports logical tab list unavailable for an unhydrated memory-only session', async () => {
    const mainHostWc = { id: 1, isDestroyed: () => false } as unknown as WebContents;
    const poppedHostWc = { id: 2, isDestroyed: () => false } as unknown as WebContents;
    const mainLiveWc = Object.assign(
      fakeWc({ url: 'https://memory-live.example/page', title: 'Memory Live' }),
      { hostWebContents: mainHostWc },
    ) as unknown as WebContents;

    const registry = fakeRegistry(
      [{ sessionId: 's-mem', tabId: 't-live-same-host', webContentsId: 301 }],
      new Map([['t-live-same-host', mainLiveWc]]),
    );

    dispatchTabOpSpy.mockImplementation(async (_op, _bridge, _assertActive, dispatchOptions) => {
      if (dispatchOptions?.targetWebContents === poppedHostWc) {
        return {
          reqId: 'list-popout',
          ok: true,
          tabs: [{ tabId: 't-pop-evicted', url: 'https://pop-evicted.example', title: 'Pop Evicted' }],
        };
      }
      return {
        reqId: 'list-primary-unavailable',
        ok: false,
        error: 'logical tab list unavailable',
      };
    });

    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's-mem',
      bridge: {
        getHostWebContents: () => mainHostWc,
        getAdditionalListHostsForSession: () => [
          { webContents: poppedHostWc, tabIds: ['t-pop-evicted'] },
        ],
        logger: logger(),
      },
      logger: logger(),
    });

    const res = await backend.call({ action: 'tabs' });
    expect(res.ok).toBe(true);
    expect((res.data as { tabs: Array<{ tabId: string; url: string; title: string }> }).tabs).toEqual([
      expect.objectContaining({
        tabId: 't-live-same-host',
        url: 'https://memory-live.example/page',
        title: 'Memory Live',
      }),
      expect.objectContaining({
        tabId: 't-pop-evicted',
        url: 'https://pop-evicted.example',
        title: 'Pop Evicted',
      }),
    ]);
  });
});

describe('RsbWebviewBackend — open / focus / close (renderer bridge)', () => {
  it('open dispatches an open op and returns the new tabId', async () => {
    dispatchTabOpSpy.mockResolvedValueOnce({
      reqId: 'x',
      ok: true,
      tabId: 't-new',
    } as RsbBrowserBridgeTabOpResult);
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([], new Map()),
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    const res = await backend.call({
      action: 'open',
      url: 'https://example.com',
    } as never);

    expect(dispatchTabOpSpy).toHaveBeenCalledWith(
      { op: 'open', sessionId: 's1', url: 'https://example.com' } satisfies RsbBrowserBridgeTabOp,
      expect.any(Object),
      expect.any(Function),
    );
    expect(res.ok).toBe(true);
    expect(res.data).toEqual({ targetId: 't-new', tabId: 't-new' });
  });

  it('focus rejects when no targetId is provided', async () => {
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([], new Map()),
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({ action: 'focus' } as never);
    expect(res.ok).toBe(false);
    expect(res.message).toBe('targetId required');
  });

  it('focus error from renderer propagates as actionFailed', async () => {
    dispatchTabOpSpy.mockResolvedValueOnce({
      reqId: 'x',
      ok: false,
      error: 'tab x not found',
    });
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([], new Map()),
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({ action: 'focus', targetId: 't-x' } as never);
    expect(res.ok).toBe(false);
    expect(res.message).toBe('tab x not found');
  });

  it('close round-trips through the bridge', async () => {
    dispatchTabOpSpy.mockResolvedValueOnce({ reqId: 'x', ok: true, tabId: 't1' });
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([], new Map()),
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({ action: 'close', targetId: 't1' } as never);
    expect(dispatchTabOpSpy).toHaveBeenCalledWith(
      { op: 'close', sessionId: 's1', tabId: 't1' } satisfies RsbBrowserBridgeTabOp,
      expect.any(Object),
      expect.any(Function),
    );
    expect(res.ok).toBe(true);
  });
});

describe('RsbWebviewBackend — direct WebContents actions', () => {
  it('navigate calls wc.loadURL', async () => {
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    const res = await backend.call({
      action: 'navigate',
      targetId: 't1',
      url: 'https://destination.test',
    } as never);

    expect(wc.loadURLMock).toHaveBeenCalledWith('https://destination.test');
    expect(res.ok).toBe(true);
  });

  it('navigate fails clearly when targetId missing', async () => {
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([], new Map()),
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({ action: 'navigate', url: 'x' } as never);
    expect(res.ok).toBe(false);
    expect(res.message).toBe('targetId required');
  });

  it('navigate fails when tab unknown', async () => {
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([], new Map()),
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({
      action: 'navigate',
      targetId: 't-ghost',
      url: 'x',
    } as never);
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/t-ghost not in active session s1/);
  });

  describe('navigate ERR_ABORTED (-3) redirect reconciliation', () => {
    function navHarness() {
      let currentUrl = 'about:blank';
      const emitter = new EventEmitter();
      const stops = vi.fn();
      const wc = fakeWc({ url: currentUrl });
      Object.assign(wc, {
        getURL: () => currentUrl,
        stop: stops,
        on: emitter.on.bind(emitter),
        once: emitter.once.bind(emitter),
        removeListener: emitter.removeListener.bind(emitter),
        off: emitter.off.bind(emitter),
      });
      const registry = fakeRegistry(
        [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
        new Map([['t1', wc]]),
      );
      const log = logger();
      const backend = new RsbWebviewBackend({
        registry,
        getActiveSessionId: () => 's1',
        bridge: { getHostWebContents: () => null, logger: logger() },
        logger: log,
      });
      const emitStart = (url: string, opts?: { isMainFrame?: boolean; isInPlace?: boolean; objectEvent?: boolean; initiator?: unknown }) => {
        const isMainFrame = opts?.isMainFrame ?? true;
        const isInPlace = opts?.isInPlace ?? false;
        const initiator = Object.prototype.hasOwnProperty.call(opts ?? {}, 'initiator') ? opts?.initiator : {};
        if (opts?.objectEvent) {
          emitter.emit('did-start-navigation', { url, isMainFrame, isSameDocument: isInPlace, initiator });
        } else {
          emitter.emit('did-start-navigation', { initiator }, url, isInPlace, isMainFrame, 42, 1);
        }
      };
      const emitCommitAndFinish = (url: string) => {
        currentUrl = url;
        emitter.emit('did-navigate', {}, url, 200, 'OK');
        emitter.emit('did-finish-load');
        emitter.emit('did-stop-loading');
      };
      const emitFail = (errno: number, code: string, url: string, isMainFrame = true) => {
        emitter.emit('did-fail-load', {}, errno, code, url, isMainFrame);
        return Object.assign(new Error(`${code} (${errno}) loading ${url}`), { code, errno, url });
      };
      const assertNoLeakedListeners = () => {
        for (const ev of ['did-start-navigation', 'will-navigate', 'did-navigate', 'did-finish-load', 'did-stop-loading', 'did-fail-load', 'destroyed', 'render-process-gone']) {
          expect(emitter.listenerCount(ev)).toBe(0);
        }
        expect(registry.isPinned('t1')).toBe(false);
      };
      return {
        log,
        wc,
        emitter,
        stops,
        registry,
        backend,
        setUrl: (u: string) => { currentUrl = u; },
        emitStart,
        emitCommitAndFinish,
        emitFail,
        assertNoLeakedListeners,
      };
    }

    it.each([
      ['https://reader:sample@dest.test:8443/hidden?code=sample#private', 'ERR_CONNECTION_REFUSED', 'ERR_CONNECTION_REFUSED (-102) loading https://dest.test:8443'],
      ['data:text/plain,hidden', 'ERR_CONNECTION_REFUSED', 'ERR_CONNECTION_REFUSED (-102)'],
      ['not a url?code=sample', 'failure at hidden?code=sample', 'ERR_CONNECTION_REFUSED (-102)'],
    ])('keeps only a controlled error and the redirect origin in failures (%#)', async (destination, description, expected) => {
      const h = navHarness();
      h.wc.loadURLMock.mockImplementationOnce(async (url: string) => {
        h.emitStart(url);
        h.emitStart(destination);
        const aborted = h.emitFail(-3, 'ERR_ABORTED', url);
        h.emitFail(-102, description, destination);
        throw aborted;
      });
      const result = await h.backend.call({ action: 'navigate', targetId: 't1', url: 'https://start.test/' } as never);
      const warning = h.log.warn.mock.calls.find(([message]) => message === 'rsb-webview backend.call threw');
      const error = warning?.[1].err;
      expect(result.ok).toBe(false);
      expect.soft(result.message).toBe(expected);
      expect.soft(error?.message).toBe(expected);
      expect.soft(error).not.toHaveProperty('url');
      expect(JSON.stringify([result, warning, error?.stack])).not.toMatch(/hidden|sample|private/);
      h.assertNoLeakedListeners();
    });

    it('returns the full redirect destination on success and keeps it out of failures', async () => {
      const h = navHarness();
      const destination = 'https://reader:sample@dest.test:8443/hidden?code=sample#private';
      const redirectThen = (finish: () => void) => async (url: string) => {
        h.emitStart(url);
        h.emitStart(destination);
        const aborted = h.emitFail(-3, 'ERR_ABORTED', url);
        finish();
        throw aborted;
      };
      const navigate = () => h.backend.call({ action: 'navigate', targetId: 't1', url: 'https://start.test/' } as never);
      h.wc.loadURLMock.mockImplementationOnce(redirectThen(() => h.emitCommitAndFinish(destination)));
      expect((await navigate()).data).toEqual({ tabId: 't1', url: destination });
      h.wc.loadURLMock.mockImplementationOnce(redirectThen(() => h.emitFail(-102, 'ERR_CONNECTION_REFUSED', destination)));
      const failed = await navigate();
      const warning = h.log.warn.mock.calls.find(([message]) => message === 'rsb-webview backend.call threw');
      const error = warning?.[1].err;
      expect(failed.ok).toBe(false);
      expect(error).toBeDefined();
      expect(JSON.stringify([failed, warning, error.message, error.stack])).not.toMatch(/hidden|sample|private/);
      h.assertNoLeakedListeners();
    });

    it.each(['old deadline', 'new completion', 'same URL', 'already redirecting'])('isolates overlapping explicit navigations (%s)', async mode => {
      vi.useFakeTimers();
      try {
        const h = navHarness();
        const first = Promise.withResolvers<void>();
        const second = Promise.withResolvers<void>();
        const a = 'https://first.test/start';
        const b = mode === 'same URL' ? a : 'https://second.test/end';
        h.wc.loadURLMock.mockImplementationOnce(() => {
          h.emitStart(a);
          if (mode === 'already redirecting') {
            h.emitStart('https://redirect.test/');
            first.reject(h.emitFail(-3, 'ERR_ABORTED', a));
          }
          return first.promise;
        }).mockImplementationOnce(() => {
          h.emitStart(b);
          if (mode !== 'already redirecting') first.reject(h.emitFail(-3, 'ERR_ABORTED', a));
          return second.promise;
        });
        const navigate = (url: string, timeoutMs: number) =>
          h.backend.call({ action: 'navigate', targetId: 't1', url, timeoutMs } as never);
        const old = navigate(a, 100);
        await vi.advanceTimersByTimeAsync(10);
        expect(h.wc.loadURLMock).toHaveBeenCalledTimes(1);
        const current = navigate(b, 500);
        await vi.advanceTimersByTimeAsync(mode === 'old deadline' || mode === 'already redirecting' ? 100 : 1);
        expect(h.wc.loadURLMock).toHaveBeenCalledTimes(2);
        h.emitCommitAndFinish(b);
        second.resolve();
        const [oldResult, currentResult] = await Promise.all([old, current]);
        expect.soft(h.stops).not.toHaveBeenCalled();
        expect.soft(oldResult.ok).toBe(false);
        expect.soft(oldResult.message).toMatch(/ERR_ABORTED/);
        expect(currentResult).toMatchObject({ ok: true, data: { tabId: 't1', url: b } });
        h.assertNoLeakedListeners();
      } finally {
        vi.useRealTimers();
      }
    });

    it('revokes stop authority when an address-bar loadURL interrupts a pending navigation', async () => {
      vi.useFakeTimers();
      try {
        const h = navHarness();
        const aiUrl = 'https://ai.test/start';
        const userUrl = 'https://user.test/slow';
        const aiLoad = Promise.withResolvers<void>();
        const userLoad = Promise.withResolvers<void>();
        h.wc.loadURLMock.mockImplementationOnce((u: string) => {
          h.emitStart(u, { objectEvent: true });
          return aiLoad.promise;
        }).mockImplementationOnce((u: string) => {
          h.emitStart(u, { objectEvent: true, initiator: undefined });
          aiLoad.reject(h.emitFail(-3, 'ERR_ABORTED', aiUrl));
          return userLoad.promise;
        });
        const old = h.backend.call({ action: 'navigate', targetId: 't1', url: aiUrl, timeoutMs: 100 } as never);
        await vi.advanceTimersByTimeAsync(10);
        const addressBar = h.wc.loadURL(userUrl);
        expect(h.wc.loadURLMock).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(200);
        const oldResult = await old;
        expect(oldResult.ok).toBe(false);
        expect(h.stops).not.toHaveBeenCalled();
        expect(oldResult.message).toMatch(/ERR_ABORTED/);
        h.emitCommitAndFinish(userUrl);
        userLoad.resolve();
        await expect(addressBar).resolves.toBeUndefined();
        h.assertNoLeakedListeners();
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not let a call waiting on a script redirect stop an address-bar navigation', async () => {
      vi.useFakeTimers();
      try {
        const h = navHarness();
        const startUrl = 'https://ai.test/start';
        const redirectUrl = 'https://ai.test/redirect';
        const userUrl = 'https://user.test/slow';
        const userLoad = Promise.withResolvers<void>();
        h.wc.loadURLMock.mockImplementationOnce(async (u: string) => {
          h.emitStart(u, { objectEvent: true });
          h.emitStart(redirectUrl, { objectEvent: true });
          throw h.emitFail(-3, 'ERR_ABORTED', u);
        }).mockImplementationOnce((u: string) => {
          h.emitStart(u, { objectEvent: true, initiator: undefined });
          return userLoad.promise;
        });
        const old = h.backend.call({ action: 'navigate', targetId: 't1', url: startUrl, timeoutMs: 100 } as never);
        await vi.advanceTimersByTimeAsync(10);
        const addressBar = h.wc.loadURL(userUrl);
        await vi.advanceTimersByTimeAsync(200);
        const oldResult = await old;
        expect(oldResult.ok).toBe(false);
        expect(h.stops).not.toHaveBeenCalled();
        expect(oldResult.message).toMatch(/ERR_ABORTED/);
        h.emitCommitAndFinish(userUrl);
        userLoad.resolve();
        await expect(addressBar).resolves.toBeUndefined();
        h.assertNoLeakedListeners();
      } finally {
        vi.useRealTimers();
      }
    });

    it('keeps treating a navigation without initiator as page navigation when will-navigate confirms it', async () => {
      const h = navHarness();
      const startUrl = 'https://ai.test/start';
      const pageUrl = 'https://page.test/service-worker-target';
      const oldLoad = Promise.withResolvers<void>();
      h.wc.loadURLMock.mockImplementationOnce((u: string) => {
        h.emitStart(u, { objectEvent: true, initiator: undefined });
        return oldLoad.promise;
      });
      const pending = h.backend.call({ action: 'navigate', targetId: 't1', url: startUrl } as never);
      await vi.waitFor(() => expect(h.wc.loadURLMock).toHaveBeenCalledTimes(1));
      h.emitStart(pageUrl, { objectEvent: true, initiator: undefined });
      oldLoad.reject(h.emitFail(-3, 'ERR_ABORTED', startUrl));
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      h.emitter.emit('will-navigate', { url: pageUrl, isMainFrame: true, isSameDocument: false, initiator: null }, pageUrl, false, true);
      h.emitCommitAndFinish(pageUrl);
      const res = await pending;
      expect(res).toMatchObject({ ok: true, data: { tabId: 't1', url: pageUrl } });
      expect(h.stops).not.toHaveBeenCalled();
      h.assertNoLeakedListeners();
    });

    it('does not stop the new page when the old deadline expires while waiting for will-navigate', async () => {
      vi.useFakeTimers();
      try {
        const h = navHarness();
        const aiUrl = 'https://ai.test/start';
        const userUrl = 'https://user.test/slow';
        const userLoad = Promise.withResolvers<void>();
        h.wc.loadURLMock.mockImplementationOnce((u: string) => {
          h.emitStart(u, { objectEvent: true, initiator: undefined });
          return Promise.withResolvers<void>().promise;
        }).mockImplementationOnce((u: string) => {
          h.emitStart(u, { objectEvent: true, initiator: undefined });
          return userLoad.promise;
        });
        let userLoadUrl: Promise<void> | undefined;
        const startUserNavigation = new Promise<void>(resolve => {
          setTimeout(() => {
            userLoadUrl = h.wc.loadURL(userUrl);
            resolve();
          }, 100);
        });
        const old = h.backend.call({ action: 'navigate', targetId: 't1', url: aiUrl, timeoutMs: 100 } as never);
        await vi.advanceTimersByTimeAsync(100);
        await startUserNavigation;
        const oldResult = await old;
        expect(oldResult.ok).toBe(false);
        expect(oldResult.message).toMatch(/timed out after 100ms/);
        expect(h.stops).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        h.emitCommitAndFinish(userUrl);
        userLoad.resolve();
        await expect(userLoadUrl).resolves.toBeUndefined();
        h.assertNoLeakedListeners();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['renderer crash', 'another navigation'])('ends the old call without stopping the new page when %s happens while waiting for will-navigate', async mode => {
      vi.useFakeTimers();
      try {
        const h = navHarness();
        const aiUrl = 'https://ai.test/start';
        const userUrl = 'https://user.test/slow';
        const nextUrl = 'https://user.test/next';
        const userLoad = Promise.withResolvers<void>();
        const nextLoad = Promise.withResolvers<void>();
        h.wc.loadURLMock.mockImplementationOnce((u: string) => {
          h.emitStart(u, { objectEvent: true, initiator: undefined });
          return Promise.withResolvers<void>().promise;
        }).mockImplementationOnce((u: string) => {
          h.emitStart(u, { objectEvent: true, initiator: undefined });
          return userLoad.promise;
        }).mockImplementationOnce((u: string) => {
          h.emitStart(u, { objectEvent: true });
          return nextLoad.promise;
        });
        const old = h.backend.call({ action: 'navigate', targetId: 't1', url: aiUrl, timeoutMs: 100 } as never);
        await vi.advanceTimersByTimeAsync(10);
        const user = h.wc.loadURL(userUrl);
        if (mode === 'renderer crash') h.emitter.emit('render-process-gone');
        else h.wc.loadURL(nextUrl);
        const oldResult = await old;
        expect(oldResult.ok).toBe(false);
        expect(h.stops).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(200);
        expect(h.stops).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        h.emitCommitAndFinish(userUrl);
        userLoad.resolve();
        await expect(user).resolves.toBeUndefined();
        if (mode === 'another navigation') {
          h.emitCommitAndFinish(nextUrl);
          nextLoad.resolve();
        }
        h.assertNoLeakedListeners();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([false, true])('succeeds with final URL when JS redirect finishes before loadURL rejects with ERR_ABORTED (-3) (objectEvent=%s)', async (objectEvent) => {
      const h = navHarness();
      const startUrl = 'http://127.0.0.1/start';
      const finalUrl = 'http://127.0.0.1/final';
      h.wc.loadURLMock.mockImplementation(async (u: string) => {
        h.emitStart(u, { objectEvent });
        h.setUrl(u);
        h.emitter.emit('did-navigate', {}, u, 200, 'OK');
        h.emitStart(finalUrl, { objectEvent });
        const err = h.emitFail(-3, 'ERR_ABORTED', u);
        h.emitCommitAndFinish(finalUrl);
        throw err;
      });

      const res = await h.backend.call({ action: 'navigate', targetId: 't1', url: startUrl } as never);
      expect(res.ok).toBe(true);
      expect(res.data).toEqual({ tabId: 't1', url: finalUrl });
      h.assertNoLeakedListeners();
    });

    it('waits for superseding main-frame redirect that finishes after loadURL rejects with ERR_ABORTED (-3) and ignores pre-commit did-finish-load', async () => {
      const h = navHarness();
      const startUrl = 'http://127.0.0.1/start';
      const finalUrl = 'http://127.0.0.1/final';
      h.wc.loadURLMock.mockImplementation(async (u: string) => {
        h.emitStart(u);
        h.setUrl(u);
        h.emitter.emit('did-navigate', {}, u, 200, 'OK');
        h.emitStart(finalUrl);
        const err = h.emitFail(-3, 'ERR_ABORTED', u);
        throw err;
      });

      let settled = false;
      const pending = h.backend.call({ action: 'navigate', targetId: 't1', url: startUrl } as never);
      void pending.then(() => { settled = true; });
      await vi.waitFor(() => expect(h.emitter.listenerCount('did-stop-loading')).toBe(1));

      h.emitter.emit('did-finish-load');
      await Promise.resolve();
      expect(settled).toBe(false);

      h.emitCommitAndFinish(finalUrl);
      const res = await pending;
      expect(res.ok).toBe(true);
      expect(res.data).toEqual({ tabId: 't1', url: finalUrl });
      h.assertNoLeakedListeners();
    });

    it('does not count the abort of a still-loading previous page against the requested navigation', async () => {
      const h = navHarness();
      const startUrl = 'http://127.0.0.1/start';
      const finalUrl = 'http://127.0.0.1/final';
      h.wc.loadURLMock.mockImplementation(async (u: string) => {
        h.emitStart(u);
        h.emitFail(-3, '', 'http://127.0.0.1/previous');
        h.setUrl(u);
        h.emitter.emit('did-navigate', {}, u, 200, 'OK');
        h.emitStart(finalUrl);
        const err = h.emitFail(-3, '', u);
        queueMicrotask(() => h.emitCommitAndFinish(finalUrl));
        throw err;
      });

      const res = await h.backend.call({ action: 'navigate', targetId: 't1', url: startUrl } as never);
      expect(res.ok).toBe(true);
      expect(res.data).toEqual({ tabId: 't1', url: finalUrl });
      h.assertNoLeakedListeners();
    });

    it('follows chained JS redirects and same-URL reloads after ERR_ABORTED (-3)', async () => {
      const h = navHarness();
      const startUrl = 'http://127.0.0.1/start';
      const hopUrl = 'http://127.0.0.1/hop';
      const finalUrl = 'http://127.0.0.1/final';
      h.wc.loadURLMock.mockImplementationOnce(async (u: string) => {
        h.emitStart(u);
        h.emitStart(hopUrl);
        const err = h.emitFail(-3, 'ERR_ABORTED', u);
        queueMicrotask(() => {
          h.setUrl(hopUrl);
          h.emitter.emit('did-navigate', {}, hopUrl, 200, 'OK');
          h.emitStart(finalUrl);
          h.emitFail(-3, 'ERR_ABORTED', hopUrl);
          h.emitCommitAndFinish(finalUrl);
        });
        throw err;
      });
      const chained = await h.backend.call({ action: 'navigate', targetId: 't1', url: startUrl } as never);
      expect(chained.ok).toBe(true);
      expect(chained.data).toEqual({ tabId: 't1', url: finalUrl });
      h.assertNoLeakedListeners();

      h.wc.loadURLMock.mockImplementationOnce(async (u: string) => {
        h.emitStart(u);
        h.emitStart(u);
        const err = h.emitFail(-3, 'ERR_ABORTED', u);
        queueMicrotask(() => h.emitCommitAndFinish(u));
        throw err;
      });
      const reloaded = await h.backend.call({ action: 'navigate', targetId: 't1', url: startUrl } as never);
      expect(reloaded.ok).toBe(true);
      expect(reloaded.data).toEqual({ tabId: 't1', url: startUrl });
      h.assertNoLeakedListeners();
    });

    it.each([
      ['abort-only', (h: ReturnType<typeof navHarness>, u: string) => { h.emitStart(u); }],
      ['subframe-only', (h: ReturnType<typeof navHarness>, u: string) => { h.emitStart(u); h.emitStart('http://127.0.0.1/frame', { isMainFrame: false }); }],
      ['same-document-only', (h: ReturnType<typeof navHarness>, u: string) => { h.emitStart(u); h.emitStart(`${u}#hash`, { isInPlace: true }); }],
    ])('still fails on ERR_ABORTED (-3) when no superseding main-frame document navigation started (%s)', async (_label, emitBeforeFail) => {
      const h = navHarness();
      const startUrl = 'http://127.0.0.1/start';
      h.wc.loadURLMock.mockImplementation(async (u: string) => {
        emitBeforeFail(h, u);
        throw h.emitFail(-3, 'ERR_ABORTED', u);
      });

      const res = await h.backend.call({ action: 'navigate', targetId: 't1', url: startUrl } as never);
      expect(res.ok).toBe(false);
      expect(res.message).toMatch(/ERR_ABORTED \(-3\)/);
      h.assertNoLeakedListeners();
    });

    it('fails when the superseding redirect fails with a network error or is itself aborted', async () => {
      const h = navHarness();
      const startUrl = 'http://127.0.0.1/start';
      const finalUrl = 'http://127.0.0.1/final';

      h.wc.loadURLMock.mockImplementationOnce(async (u: string) => {
        h.emitStart(u);
        h.emitStart(finalUrl);
        const err = h.emitFail(-3, 'ERR_ABORTED', u);
        queueMicrotask(() => { h.emitFail(-102, 'ERR_CONNECTION_REFUSED', finalUrl); });
        throw err;
      });
      const failedRedirect = await h.backend.call({ action: 'navigate', targetId: 't1', url: startUrl } as never);
      expect(failedRedirect.ok).toBe(false);
      expect(failedRedirect.message).toMatch(/ERR_CONNECTION_REFUSED \(-102\)/);
      h.assertNoLeakedListeners();

      h.wc.loadURLMock.mockImplementationOnce(async (u: string) => {
        h.emitStart(u);
        h.emitStart(finalUrl);
        const err = h.emitFail(-3, 'ERR_ABORTED', u);
        queueMicrotask(() => { h.emitFail(-3, 'ERR_ABORTED', finalUrl); });
        throw err;
      });
      const cancelledRedirect = await h.backend.call({ action: 'navigate', targetId: 't1', url: startUrl } as never);
      expect(cancelledRedirect.ok).toBe(false);
      expect(cancelledRedirect.message).toMatch(/ERR_ABORTED \(-3\)/);
      h.assertNoLeakedListeners();
    });

    it('still fails when neither the requested nor the superseding navigation ever commits', async () => {
      const h = navHarness();
      h.wc.loadURLMock.mockImplementation(async (u: string) => {
        h.emitStart(u);
        h.emitStart('http://127.0.0.1/nocontent');
        queueMicrotask(() => { h.emitter.emit('did-stop-loading'); });
        throw Object.assign(new Error(`ERR_ABORTED (-3) loading ${u}`), { code: 'ERR_ABORTED', errno: -3 });
      });

      const res = await h.backend.call({ action: 'navigate', targetId: 't1', url: 'http://127.0.0.1/start' } as never);
      expect(res.ok).toBe(false);
      expect(res.message).toMatch(/ERR_ABORTED \(-3\)/);
      h.assertNoLeakedListeners();
    });

    it('does not count an earlier page commit that lands before the requested navigation starts', async () => {
      const h = navHarness();
      h.wc.loadURLMock.mockImplementation(async (u: string) => {
        h.emitter.emit('did-navigate', {}, 'http://127.0.0.1/previous');
        h.emitStart(u);
        h.emitStart('http://127.0.0.1/nocontent');
        queueMicrotask(() => { h.emitter.emit('did-stop-loading'); });
        throw Object.assign(new Error(`ERR_ABORTED (-3) loading ${u}`), { code: 'ERR_ABORTED', errno: -3 });
      });

      const res = await h.backend.call({ action: 'navigate', targetId: 't1', url: 'http://127.0.0.1/start' } as never);
      expect(res.ok).toBe(false);
      expect(res.message).toMatch(/ERR_ABORTED \(-3\)/);
      h.assertNoLeakedListeners();
    });

    it('fails on non-abort navigation errors even if another navigation starts', async () => {
      const h = navHarness();
      const startUrl = 'http://127.0.0.1/start';
      h.wc.loadURLMock.mockImplementation(async (u: string) => {
        h.emitStart(u);
        throw h.emitFail(-105, 'ERR_NAME_NOT_RESOLVED', u);
      });

      const res = await h.backend.call({ action: 'navigate', targetId: 't1', url: startUrl } as never);
      expect(res.ok).toBe(false);
      expect(res.message).toMatch(/ERR_NAME_NOT_RESOLVED \(-105\)/);
      h.assertNoLeakedListeners();
    });

    it('enforces timeout, webContents destroyed, and backend dispose while waiting for a superseding redirect', async () => {
      vi.useFakeTimers();
      try {
        const h = navHarness();
        const startUrl = 'http://127.0.0.1/start';
        const finalUrl = 'http://127.0.0.1/final';
        h.wc.loadURLMock.mockImplementationOnce(async (u: string) => {
          h.emitStart(u);
          h.emitStart(finalUrl);
          throw h.emitFail(-3, 'ERR_ABORTED', u);
        });
        const timedOutPending = h.backend.call({ action: 'navigate', targetId: 't1', url: startUrl, timeoutMs: 200 } as never);
        await vi.advanceTimersByTimeAsync(200);
        const timedOut = await timedOutPending;
        expect(timedOut.ok).toBe(false);
        expect(timedOut.message).toMatch(/timed out after 200ms/);
        expect(h.stops).toHaveBeenCalledTimes(1);
        h.assertNoLeakedListeners();
      } finally {
        vi.useRealTimers();
      }

      const hDestroyed = navHarness();
      hDestroyed.wc.loadURLMock.mockImplementationOnce(async (u: string) => {
        hDestroyed.emitStart(u);
        hDestroyed.emitStart('http://127.0.0.1/final');
        throw hDestroyed.emitFail(-3, 'ERR_ABORTED', u);
      });
      const destroyedPending = hDestroyed.backend.call({ action: 'navigate', targetId: 't1', url: 'http://127.0.0.1/start' } as never);
      await vi.waitFor(() => expect(hDestroyed.emitter.listenerCount('destroyed')).toBe(1));
      hDestroyed.emitter.emit('destroyed');
      const destroyedRes = await destroyedPending;
      expect(destroyedRes.ok).toBe(false);
      expect(destroyedRes.message).toMatch(/destroyed/);
      hDestroyed.assertNoLeakedListeners();

      const hDispose = navHarness();
      hDispose.wc.loadURLMock.mockImplementationOnce(async (u: string) => {
        hDispose.emitStart(u);
        hDispose.emitStart('http://127.0.0.1/final');
        throw hDispose.emitFail(-3, 'ERR_ABORTED', u);
      });
      const disposePending = hDispose.backend.call({ action: 'navigate', targetId: 't1', url: 'http://127.0.0.1/start' } as never);
      await vi.waitFor(() => expect(hDispose.emitter.listenerCount('did-stop-loading')).toBe(1));
      await hDispose.backend.dispose();
      const disposeRes = await disposePending;
      expect(disposeRes.ok).toBe(false);
      hDispose.assertNoLeakedListeners();
    });
  });

  it('screenshot returns base64-encoded PNG', async () => {
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({ action: 'screenshot', targetId: 't1' } as never);
    expect(wc.capturePageMock).toHaveBeenCalledTimes(1);
    expect(res.data).toMatchObject({
      mimeType: 'image/png',
      data: Buffer.from('PNGDATA').toString('base64'),
    });
  });

  it('screenshot honors type=jpeg with jpeg MIME and encoding', async () => {
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({
      action: 'screenshot',
      targetId: 't1',
      type: 'jpeg',
    } as never);
    expect(wc.capturePageMock).toHaveBeenCalledTimes(1);
    expect(res.data).toMatchObject({
      mimeType: 'image/jpeg',
      data: Buffer.from('JPEGDATA-85').toString('base64'),
      bytes: Buffer.from('JPEGDATA-85').length,
    });
  });

  it('screenshot rejects fullPage explicitly', async () => {
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({
      action: 'screenshot',
      targetId: 't1',
      fullPage: true,
    } as never);
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/fullPage is not supported/);
    expect(wc.capturePageMock).not.toHaveBeenCalled();
  });

  it('pdf returns base64-encoded PDF', async () => {
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({ action: 'pdf', targetId: 't1' } as never);
    expect(wc.printToPDFMock).toHaveBeenCalledTimes(1);
    expect(res.data).toMatchObject({
      mimeType: 'application/pdf',
      data: Buffer.from('PDFDATA').toString('base64'),
    });
  });

  it.each([
    ['screenshot', 'capturePageMock', 'captureTimeoutMs', 'capturePage timed out'],
    ['pdf', 'printToPDFMock', 'pdfTimeoutMs', 'printToPDF timed out'],
  ] as const)('%s times out cleanly, releases tab pin, and clears activeCalls', async (action, mockKey, timeoutKey, expectedMessage) => {
    vi.useFakeTimers();
    try {
      const wc = fakeWc();
      wc[mockKey].mockImplementation(() => new Promise(() => {}));
      const registry = fakeRegistry(
        [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
        new Map([['t1', wc]]),
      );
      const backend = new RsbWebviewBackend({
        registry,
        getActiveSessionId: () => 's1',
        bridge: { getHostWebContents: () => null, logger: logger() },
        logger: logger(),
        [timeoutKey]: 1000,
      });

      const pending = backend.call({ action, targetId: 't1' } as never);
      await vi.advanceTimersByTimeAsync(100);
      expect(registry.isPinned('t1')).toBe(true);
      expect(backend.canReleaseClient()).toBe(false);

      await vi.advanceTimersByTimeAsync(900);
      const res = await pending;
      expect(res.ok).toBe(false);
      expect(res.message).toContain(expectedMessage);
      expect(registry.isPinned('t1')).toBe(false);
      expect(registry.pinHistory).toEqual([
        { op: 'pin', tabId: 't1' },
        { op: 'unpin', tabId: 't1' },
      ]);
      expect(backend.canReleaseClient()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('screenshot and pdf abort immediately on webContents destroyed or backend dispose and unpin the tab', async () => {
    const events = new EventEmitter();
    const wc = fakeWc();
    wc.capturePageMock.mockImplementation(() => new Promise(() => {}));
    wc.printToPDFMock.mockImplementation(() => new Promise(() => {}));
    Object.assign(wc, {
      on: events.on.bind(events),
      once: events.once.bind(events),
      removeListener: events.removeListener.bind(events),
    });
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
      captureTimeoutMs: 60_000,
      pdfTimeoutMs: 60_000,
    });

    const screenshotPending = backend.call({ action: 'screenshot', targetId: 't1' } as never);
    await vi.waitFor(() => expect(registry.isPinned('t1')).toBe(true));
    expect(events.emit('destroyed')).toBe(true);
    const screenshotRes = await screenshotPending;
    expect(screenshotRes.ok).toBe(false);
    expect(screenshotRes.message).toContain('destroyed');
    expect(events.listenerCount('destroyed')).toBe(0);
    expect(events.listenerCount('render-process-gone')).toBe(0);
    expect(registry.isPinned('t1')).toBe(false);

    const pdfPending = backend.call({ action: 'pdf', targetId: 't1' } as never);
    await vi.waitFor(() => expect(registry.isPinned('t1')).toBe(true));
    await backend.dispose();
    const pdfRes = await pdfPending;
    expect(pdfRes.ok).toBe(false);
    expect(registry.isPinned('t1')).toBe(false);
  });
});

describe('RsbWebviewBackend — act:evaluate', () => {
  function buildEvalEnv(initialReturn: unknown) {
    let attached = false;
    const sendCommand = vi.fn(async (
      method: string,
      params?: Record<string, unknown>,
    ): Promise<unknown> => {
      void params;
      if (method === 'Runtime.evaluate' || method === 'Runtime.callFunctionOn') {
        return { result: { value: initialReturn } };
      }
      return {};
    });
    const wc = {
      getURL: () => '',
      getTitle: () => '',
      isDestroyed: () => false,
      executeJavaScript: vi.fn(async () => initialReturn),
      debugger: {
        isAttached: vi.fn(() => attached),
        attach: vi.fn(() => {
          attached = true;
        }),
        detach: vi.fn(() => {
          attached = false;
        }),
        sendCommand,
      },
    } as unknown as Electron.WebContents & {
      executeJavaScript: ReturnType<typeof vi.fn>;
      debugger: { sendCommand: ReturnType<typeof vi.fn> };
    };
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    return { backend, wc, sendCommand };
  }

  it('runs the fn in the guest and returns its result + as variable name', async () => {
    const { backend, sendCommand } = buildEvalEnv({ posts: [1, 2, 3] });
    const res = await backend.call({
      action: 'act',
      targetId: 't1',
      request: {
        kind: 'evaluate',
        as: 'posts',
        fn: '() => ({ posts: [1, 2, 3] })',
      },
    } as never);
    expect(sendCommand).toHaveBeenCalledWith('Runtime.evaluate', expect.anything());
    const callArg = sendCommand.mock.calls.find(([method]) => method === 'Runtime.evaluate')?.[1]
      ?.expression as string;
    expect(callArg).toContain('eval("(" + "() => ({ posts: [1, 2, 3] })" + ")")');
    expect(callArg).toContain('evaluate source did not produce a function');
    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({
      tabId: 't1',
      kind: 'evaluate',
      as: 'posts',
      result: { posts: [1, 2, 3] },
    });
  });

  it('escapes embedded quotes/backslashes in fn so multi-stmt payload cannot escape IIFE', async () => {
    const { backend, sendCommand } = buildEvalEnv(null);
    const adversarial = '() => {}; window.__pwned = 1; (() => null';
    await backend.call({
      action: 'act',
      targetId: 't1',
      request: { kind: 'evaluate', fn: adversarial },
    } as never);
    const callArg = sendCommand.mock.calls.find(([method]) => method === 'Runtime.evaluate')?.[1]
      ?.expression as string;
    expect(callArg).toContain(JSON.stringify(adversarial));
    expect(callArg.indexOf('window.__pwned')).toBeGreaterThan(callArg.indexOf(JSON.stringify(adversarial).slice(0, 10)));
  });

  it('non-evaluate act kinds route to the CDP automation helper', async () => {
    const { backend, wc } = buildEvalEnv(null);
    wc.executeJavaScript.mockResolvedValue({ ok: true });
    const sendCommand = vi.fn(async () => {
      return {};
    });
    Object.assign(wc, {
      debugger: {
        isAttached: vi.fn(() => true),
        attach: vi.fn(),
        detach: vi.fn(),
        sendCommand,
        on: vi.fn(),
        removeListener: vi.fn(),
      },
    });
    const res = await backend.call({
      action: 'act',
      targetId: 't1',
      request: { kind: 'clickCoords', x: 10, y: 20 },
    } as never);
    expect(res.ok).toBe(true);
    expect(sendCommand).not.toHaveBeenCalledWith(
      'Input.dispatchMouseEvent',
      expect.anything(),
    );
    expect(wc.executeJavaScript).toHaveBeenCalledTimes(2);
    expect(wc.executeJavaScript.mock.calls[0][0]).toContain(
      '"method":"Input.dispatchMouseEvent","params":{"type":"mousePressed","x":10,"y":20',
    );
  });

  it('executeJavaScript throw propagates as actionFailed', async () => {
    const { backend, sendCommand } = buildEvalEnv(null);
    sendCommand.mockResolvedValueOnce({
      exceptionDetails: { exception: { description: 'SyntaxError' } },
    } as never);
    const res = await backend.call({
      action: 'act',
      targetId: 't1',
      request: { kind: 'evaluate', fn: '() => bad syntax' },
    } as never);
    expect(res.ok).toBe(false);
    expect(res.message).toBe('SyntaxError');
  });
});

describe('RsbWebviewBackend — snapshot automation', () => {
  it('returns refs from the active tab and pins for the complete CDP action', async () => {
    const wc = fakeWc();
    let attached = false;
    Object.assign(wc, {
      debugger: {
        isAttached: vi.fn(() => attached),
        attach: vi.fn(() => {
          attached = true;
        }),
        detach: vi.fn(() => {
          attached = false;
        }),
        sendCommand: vi.fn(async (method: string) => {
          if (method === 'Accessibility.enable') return {};
          if (method === 'Accessibility.getFullAXTree') {
            return {
              nodes: [
                {
                  nodeId: 'button',
                  role: { value: 'button' },
                  name: { value: 'Continue' },
                  backendDOMNodeId: 7,
                  childIds: [],
                },
              ],
            };
          }
          throw new Error(`unexpected command: ${method}`);
        }),
      },
    });
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    const res = await backend.call({
      action: 'snapshot',
      targetId: 't1',
      interactive: true,
    });

    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({
      targetId: 't1',
      snapshot: '- button "Continue" [ref=e1]',
      refs: {
        e1: { role: 'button', name: 'Continue', backendDOMNodeId: 7 },
      },
    });
    expect(registry.pinHistory).toEqual([
      { op: 'pin', tabId: 't1' },
      { op: 'unpin', tabId: 't1' },
    ]);
  });
});

describe('RsbWebviewBackend — cross-session isolation (P2-1)', () => {

  it('navigate refuses a tabId that does not belong to the active session', async () => {
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 'A', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 'B',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    const res = await backend.call({
      action: 'navigate',
      targetId: 't1',
      url: 'https://x.test',
    } as never);

    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/not in active session B/);
    expect(wc.loadURLMock).not.toHaveBeenCalled();
  });

  it('screenshot refuses cross-session tab', async () => {
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 'A', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 'B',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    const res = await backend.call({ action: 'screenshot', targetId: 't1' } as never);
    expect(res.ok).toBe(false);
    expect(wc.capturePageMock).not.toHaveBeenCalled();
  });

  it('act:evaluate refuses cross-session tab', async () => {
    const wc = {
      getURL: () => '',
      getTitle: () => '',
      isDestroyed: () => false,
      executeJavaScript: vi.fn(),
    } as unknown as Electron.WebContents;
    const registry = fakeRegistry(
      [{ sessionId: 'A', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 'B',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    const res = await backend.call({
      action: 'act',
      targetId: 't1',
      request: { kind: 'evaluate', fn: '() => 1' },
    } as never);

    expect(res.ok).toBe(false);
    expect(wc.executeJavaScript).not.toHaveBeenCalled();
  });

  it('navigate refuses when no active session at all', async () => {
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 'A', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => null,
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({
      action: 'navigate',
      targetId: 't1',
      url: 'x',
    } as never);
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/no active RSB session/);
  });
});

describe('RsbWebviewBackend — per-action automation pin', () => {

  function buildBackend(wc: WebContents, disposeGraceMs?: number) {
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    return {
      backend: new RsbWebviewBackend({
        registry,
        getActiveSessionId: () => 's1',
        bridge: { getHostWebContents: () => null, logger: logger() },
        logger: logger(),
        ...(disposeGraceMs === undefined ? {} : { disposeGraceMs }),
      }),
      registry,
    };
  }

  it('navigate pins before wc.loadURL and unpins after', async () => {
    const wc = fakeWc();
    const { backend, registry } = buildBackend(wc);
    await backend.call({
      action: 'navigate',
      targetId: 't1',
      url: 'https://x.test',
    } as never);
    expect(registry.pinHistory).toEqual([
      { op: 'pin', tabId: 't1' },
      { op: 'unpin', tabId: 't1' },
    ]);
  });

  it.each([
    { label: 'request timeout', timeoutMs: 25, elapsedMs: 25 },
    { label: 'bounded default', timeoutMs: undefined, elapsedMs: 60_000 },
  ])(
    'navigate uses the $label and stops a stalled load',
    async ({ timeoutMs, elapsedMs }) => {
      vi.useFakeTimers();
      let finishLoad = () => {};
      const wc = fakeWc();
      wc.loadURLMock.mockImplementationOnce(
        () => new Promise<void>((resolve) => {
          finishLoad = resolve;
        }),
      );
      const stop = vi.fn();
      Object.assign(wc, { stop });
      const { backend, registry } = buildBackend(wc);

      try {
        const navigating = backend.call({
          action: 'navigate',
          targetId: 't1',
          url: 'https://stalled.test',
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
        } as never);
        await vi.advanceTimersByTimeAsync(elapsedMs);
        const result = await navigating;
        await backend.dispose();

        expect(result.ok).toBe(false);
        expect(result.message).toBe(`navigation timed out after ${elapsedMs}ms`);
        expect(stop).toHaveBeenCalledTimes(1);
        expect(registry.pinHistory).toEqual([
          { op: 'pin', tabId: 't1' },
          { op: 'unpin', tabId: 't1' },
        ]);
      } finally {
        finishLoad();
        vi.useRealTimers();
      }
    },
  );

  it('bounds disposal of a stalled call and returns an actionable retry error', async () => {
    vi.useFakeTimers();
    let finishLoad = () => {};
    const wc = fakeWc();
    wc.loadURLMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        finishLoad = resolve;
      }),
    );
    const { backend } = buildBackend(wc, 25);

    try {
      const navigating = backend.call({
        action: 'navigate',
        targetId: 't1',
        url: 'https://stalled.test',
      } as never);
      const disposing = backend.dispose();
      const statusWhileDisposing = await backend.call({ action: 'status' });

      await vi.advanceTimersByTimeAsync(25);
      await disposing;

      expect(statusWhileDisposing).toMatchObject({
        ok: false,
        errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
      });
      expect(statusWhileDisposing.message).toMatch(/retry shortly/i);

      finishLoad();
      await navigating;
    } finally {
      finishLoad();
      vi.useRealTimers();
    }
  });

  it('does not let a late old-generation finally release the replacement pin', async () => {
    let finishOld = () => {};
    let finishReplacement = () => {};
    const wc = fakeWc();
    wc.capturePageMock
      .mockImplementationOnce(
        () => new Promise<{ toPNG(): Buffer }>((resolve) => {
          finishOld = () => resolve({ toPNG: () => Buffer.from('OLD') });
        }),
      )
      .mockImplementationOnce(
        () => new Promise<{ toPNG(): Buffer }>((resolve) => {
          finishReplacement = () => resolve({ toPNG: () => Buffer.from('NEW') });
        }),
      );
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const createBackend = () => new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
      disposeGraceMs: 0,
    });
    const oldGeneration = createBackend();
    const replacement = createBackend();

    const oldCall = oldGeneration.call({
      action: 'screenshot',
      targetId: 't1',
    } as never);
    await vi.waitFor(() => expect(registry.activePinLeases.size).toBe(1));
    await oldGeneration.dispose();
    expect(registry.activePinLeases.size).toBe(0);

    const replacementCall = replacement.call({
      action: 'screenshot',
      targetId: 't1',
    } as never);
    await vi.waitFor(() => expect(registry.activePinLeases.size).toBe(1));

    finishOld();
    await oldCall;
    expect(registry.activePinLeases.size).toBe(1);

    finishReplacement();
    await replacementCall;
    expect(registry.activePinLeases.size).toBe(0);
  });

  it('does not start a WebContents action after a delayed host wait outlives disposal', async () => {
    vi.useFakeTimers();
    let finishEnsureHost: (() => void) | undefined;
    const ensureHost = vi.fn(
      () => new Promise<void>((resolve) => {
        finishEnsureHost = resolve;
      }),
    );
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, ensureHost, logger: logger() },
      logger: logger(),
      disposeGraceMs: 0,
    });

    try {
      const navigating = backend.call({
        action: 'navigate',
        targetId: 't1',
        url: 'https://late.test',
      } as never);
      await vi.waitFor(() => expect(ensureHost).toHaveBeenCalledOnce());
      const disposing = backend.dispose();
      await vi.advanceTimersByTimeAsync(0);
      await disposing;

      finishEnsureHost?.();
      await expect(navigating).resolves.toMatchObject({
        ok: false,
        errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
      });
      expect(wc.loadURLMock).not.toHaveBeenCalled();
    } finally {
      finishEnsureHost?.();
      vi.useRealTimers();
    }
  });

  it('unpins even when wc operation throws (action failure path)', async () => {
    const wc = {
      getURL: () => '',
      getTitle: () => '',
      isDestroyed: () => false,
      loadURL: vi.fn().mockRejectedValueOnce(new Error('net::ERR')),
    } as unknown as WebContents;
    const { backend, registry } = buildBackend(wc);
    const res = await backend.call({
      action: 'navigate',
      targetId: 't1',
      url: 'x',
    } as never);
    expect(res.ok).toBe(false);
    expect(registry.pinHistory).toEqual([
      { op: 'pin', tabId: 't1' },
      { op: 'unpin', tabId: 't1' },
    ]);
  });

  it('screenshot / pdf / console / act:evaluate all wrap with pin', async () => {
    const wc = fakeWc();
    (wc as unknown as { executeJavaScript: ReturnType<typeof vi.fn> }).executeJavaScript = vi.fn(
      async () => 'result',
    );

    const { backend, registry } = buildBackend(wc);

    await backend.call({ action: 'screenshot', targetId: 't1' } as never);
    await backend.call({ action: 'pdf', targetId: 't1' } as never);
    await backend.call({ action: 'console', targetId: 't1' } as never);
    await backend.call({
      action: 'act',
      targetId: 't1',
      request: { kind: 'evaluate', fn: '() => 1' },
    } as never);

    expect(registry.pinHistory).toHaveLength(8);
    for (let i = 0; i < registry.pinHistory.length; i += 2) {
      expect(registry.pinHistory[i]).toEqual({ op: 'pin', tabId: 't1' });
      expect(registry.pinHistory[i + 1]).toEqual({ op: 'unpin', tabId: 't1' });
    }
  });

  it('rejects conflicting top-level and nested act targets', async () => {
    const wc = fakeWc();
    const { backend, registry } = buildBackend(wc);

    const result = await backend.call({
      action: 'act',
      targetId: 't1',
      request: {
        kind: 'click',
        targetId: 't2',
        selector: '#submit',
      },
    } as never);

    expect(result).toMatchObject({
      ok: false,
      message: expect.stringContaining('targetId mismatch'),
    });
    expect(registry.pinHistory).toEqual([]);
  });

  it('non-tab-scoped actions (tabs / status / profiles / doctor) do not touch pin', async () => {
    const wc = fakeWc();
    const { backend, registry } = buildBackend(wc);

    await backend.call({ action: 'tabs' } as never);
    await backend.call({ action: 'status' } as never);
    await backend.call({ action: 'profiles' } as never);
    await backend.call({ action: 'doctor' } as never);

    expect(registry.pinHistory).toEqual([]);
  });

  it('cross-session-rejected action does NOT pin (gate fires first)', async () => {
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 'A', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 'B',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({
      action: 'navigate',
      targetId: 't1',
      url: 'x',
    } as never);
    expect(res.ok).toBe(false);
    expect(registry.pinHistory).toEqual([]);
  });
});

describe('RsbWebviewBackend — MCP session id injection', () => {

  it('uses __mcpSessionId from req when present, IGNORES getActiveSessionId', async () => {
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 'agent-A', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 'ui-focus-B',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    const res = await backend.call({
      action: 'navigate',
      targetId: 't1',
      url: 'https://x.test',
      __mcpSessionId: 'agent-A',
    } as never);

    expect(res.ok).toBe(true);
    expect(wc.loadURLMock).toHaveBeenCalled();
  });

  it('falls back to getActiveSessionId only when __mcpSessionId is absent', async () => {
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 'ui-focus', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 'ui-focus',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    const res = await backend.call({
      action: 'navigate',
      targetId: 't1',
      url: 'https://x.test',
    } as never);
    expect(res.ok).toBe(true);
  });

  it('status returns the MCP-injected session id (not UI focus) for diagnostics', async () => {
    const registry = fakeRegistry(
      [{ sessionId: 'agent-A', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', fakeWc()]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 'ui-focus-B',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    const res = await backend.call({
      action: 'status',
      __mcpSessionId: 'agent-A',
    } as never);

    expect(res.data).toMatchObject({
      sessionId: 'agent-A',
      tabCount: 1,
    });
  });

  it('targetless direct actions select a tab from the MCP-injected session', async () => {
    const agentWc = fakeWc();
    const uiWc = fakeWc();
    const registry = fakeRegistry(
      [
        { sessionId: 'agent-A', tabId: 'agent-tab', webContentsId: 101 },
        { sessionId: 'ui-focus-B', tabId: 'ui-tab', webContentsId: 102 },
      ],
      new Map([
        ['agent-tab', agentWc],
        ['ui-tab', uiWc],
      ]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 'ui-focus-B',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    const res = await backend.call({
      action: 'navigate',
      url: 'https://agent.example',
      __mcpSessionId: 'agent-A',
    } as never);

    expect(res.ok).toBe(true);
    expect(agentWc.loadURLMock).toHaveBeenCalledWith('https://agent.example');
    expect(uiWc.loadURLMock).not.toHaveBeenCalled();
  });

  it('empty / non-string __mcpSessionId falls back to getActiveSessionId', async () => {
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 'ui-focus', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 'ui-focus',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    const res1 = await backend.call({
      action: 'navigate',
      targetId: 't1',
      url: 'x',
      __mcpSessionId: '',
    } as never);
    expect(res1.ok).toBe(true);

    const res2 = await backend.call({
      action: 'navigate',
      targetId: 't1',
      url: 'x',
      __mcpSessionId: 42,
    } as never);
    expect(res2.ok).toBe(true);
  });
});

describe('RsbWebviewBackend — uploads and page dialogs', () => {
  function buildPageEnv(options?: {
    uploadRoot?: string;
    resourceUrl?: string;
    humanVerification?: boolean;
    onDialogHandled?: () => void;
    pageEnableError?: Error;
  }) {
    let attached = false;
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const sessionListeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const sendCommand = vi.fn(async (method: string) => {
      if (method === 'Network.enable') return {};
      if (method === 'Page.enable') {
        if (options?.pageEnableError) throw options.pageEnableError;
        return {};
      }
      if (method === 'Accessibility.enable') return {};
      if (method === 'Accessibility.getFullAXTree') return { nodes: [] };
      if (method === 'Runtime.evaluate') {
        if (options?.humanVerification) {
          return {
            result: {
              value: {
                resources: [],
                barrier: {
                  kind: 'human-verification',
                  evidence: ['page contains a verification control'],
                },
              },
            },
          };
        }
        return options?.resourceUrl
          ? {
              result: {
                value: {
                  resources: [{ kind: 'download', url: options.resourceUrl }],
                },
              },
            }
          : { result: { objectId: 'file-input' } };
      }
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 11 } };
      if (method === 'Runtime.callFunctionOn') {
        return { result: { value: { ok: true, multiple: true } } };
      }
      if (method === 'DOM.setFileInputFiles') return {};
      if (method === 'Page.handleJavaScriptDialog') {
        options?.onDialogHandled?.();
        return {};
      }
      throw new Error(`unexpected command: ${method}`);
    });
    const wc = fakeWc();
    const session = {
      on: (event: string, listener: (...args: unknown[]) => void) => {
        const group = sessionListeners.get(event) ?? new Set();
        group.add(listener);
        sessionListeners.set(event, group);
      },
      removeListener: (event: string, listener: (...args: unknown[]) => void) => {
        sessionListeners.get(event)?.delete(listener);
      },
    };
    const downloadURL = vi.fn((url: string, target: WebContents = wc) => {
      let doneListener: ((...args: unknown[]) => void) | undefined;
      const item = {
        getFilename: () => 'page-resource.bin',
        getURL: () => url,
        getMimeType: () => 'application/octet-stream',
        getTotalBytes: () => 4,
        getReceivedBytes: () => 4,
        setSavePath: vi.fn((filePath: string) => writeFileSync(filePath, 'data')),
        cancel: vi.fn(),
        on: vi.fn(),
        once: (event: string, listener: (...args: unknown[]) => void) => {
          if (event === 'done') doneListener = listener;
        },
      };
      const event = { preventDefault: vi.fn() };
      for (const listener of sessionListeners.get('will-download') ?? []) {
        listener(event, item, target);
      }
      setTimeout(() => doneListener?.({}, 'completed'), 0);
      return { event, item };
    });
    Object.assign(wc, {
      id: 101,
      once: vi.fn(),
      session,
      downloadURL,
      debugger: {
        isAttached: () => attached,
        attach: vi.fn(() => {
          attached = true;
        }),
        detach: vi.fn(() => {
          attached = false;
        }),
        sendCommand,
        on: (event: string, listener: (...args: unknown[]) => void) => {
          const group = listeners.get(event) ?? new Set();
          group.add(listener);
          listeners.set(event, group);
        },
        removeListener: (event: string, listener: (...args: unknown[]) => void) => {
          listeners.get(event)?.delete(listener);
        },
      },
    });
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backendLogger = logger();
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      artifactRoot: options?.uploadRoot ? () => options.uploadRoot! : undefined,
      artifactDownloadGraceMs: 0,
      resolveUploadRoots: options?.uploadRoot
        ? async () => [options.uploadRoot!]
        : undefined,
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: backendLogger,
    });
    const emit = (method: string, params: Record<string, unknown>) => {
      for (const listener of listeners.get('message') ?? []) {
        listener({}, method, params);
      }
    };
    return { backend, emit, sendCommand, downloadURL, wc, backendLogger, registry };
  }

  it('validates upload paths before assigning files to the page input', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-browser-backend-upload-'));
    try {
      const file = path.join(root, 'notes.txt');
      await fs.writeFile(file, 'notes');
      const allowed = path.join(root, 'allowed');
      await fs.mkdir(allowed);
      const env = buildPageEnv({ uploadRoot: allowed });
      const denied = await env.backend.call({
        action: 'upload', targetId: 't1', paths: [file], query: { label: 'Attachments' },
      });
      expect(denied).toMatchObject({
        ok: false, errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST', data: { error: 'UPLOAD_PATH_NOT_ALLOWED' },
        message: expect.stringContaining('任务工作目录'),
      });
      expect(JSON.stringify(denied)).not.toContain(file);
      expect(env.sendCommand).not.toHaveBeenCalledWith('DOM.setFileInputFiles', expect.anything());
      const inside = path.join(allowed, 'notes.txt');
      await fs.rename(file, inside);

      const res = await env.backend.call({
        action: 'upload',
        targetId: 't1',
        paths: [inside],
        query: { label: 'Attachments' },
      });

      expect(res.ok).toBe(true);
      expect(res.data).toMatchObject({ tabId: 't1', uploadedFiles: 1 });
      expect(env.sendCommand).toHaveBeenCalledWith('DOM.setFileInputFiles', {
        files: [realpathSync(inside)],
        objectId: 'file-input',
      });
      await env.backend.dispose();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('returns a dialog barrier from snapshot and handles the exact pending dialog', async () => {
    const env = buildPageEnv();
    await env.backend.call({ action: 'snapshot', targetId: 't1' });
    env.emit('Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Delete this item?',
    });

    const snapshot = await env.backend.call({ action: 'snapshot', targetId: 't1' });
    expect(snapshot.ok).toBe(true);
    expect(snapshot.data).toMatchObject({
      targetId: 't1',
      barrier: {
        kind: 'page-dialog',
        dialog: { type: 'confirm', message: 'Delete this item?' },
      },
    });
    const dialogId = (snapshot.data as {
      barrier: { dialog: { id: string } };
    }).barrier.dialog.id;

    const handled = await env.backend.call({
      action: 'dialog',
      targetId: 't1',
      dialogId,
      accept: false,
    });
    expect(handled.ok).toBe(true);
    expect(env.sendCommand).toHaveBeenCalledWith(
      'Page.handleJavaScriptDialog',
      { accept: false },
    );
    await env.backend.dispose();
  });

  it('returns a dialog barrier when a page action is blocked by the dialog', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-browser-dialog-action-'));
    let finishAction = () => {};
    const env = buildPageEnv({
      uploadRoot: root,
      onDialogHandled: () => finishAction(),
    });
    const automation = (env.backend as unknown as {
      automation: {
        act: (
          tabId: string,
          wc: WebContents,
          request: Record<string, unknown>,
        ) => Promise<Record<string, unknown>>;
      };
    }).automation;
    const actionFinished = vi.fn();
    const actSpy = vi.spyOn(automation, 'act').mockImplementation(
      () => new Promise((resolve) => {
        finishAction = () => {
          actionFinished();
          resolve({ tabId: 't1', kind: 'click' });
        };
      }),
    );

    try {
      const action = env.backend.call({
        action: 'act',
        targetId: 't1',
        request: { kind: 'click', targetId: 't1', ref: 'button-1' },
      });
      await vi.waitFor(() => expect(actSpy).toHaveBeenCalledTimes(1));
      env.emit('Page.javascriptDialogOpening', {
        type: 'confirm',
        message: 'Continue?',
      });

      const blocked = await action;
      expect(blocked.ok).toBe(true);
      expect(blocked.data).toMatchObject({
        tabId: 't1',
        kind: 'click',
        barrier: {
          kind: 'page-dialog',
          dialog: { type: 'confirm', message: 'Continue?' },
        },
      });
      const dialogId = (blocked.data as {
        barrier: { dialog: { id: string } };
      }).barrier.dialog.id;

      const handled = await env.backend.call({
        action: 'dialog',
        targetId: 't1',
        dialogId,
        accept: true,
      });
      expect(handled.ok).toBe(true);
      await vi.waitFor(() => expect(actionFinished).toHaveBeenCalledTimes(1));
    } finally {
      await env.backend.dispose();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('blocks direct actions after a human-verification snapshot barrier', async () => {
    const env = buildPageEnv({ humanVerification: true });
    const snapshot = await env.backend.call({ action: 'snapshot', targetId: 't1' });
    expect(snapshot.data).toMatchObject({
      barrier: { kind: 'human-verification' },
    });

    const action = await env.backend.call({
      action: 'act',
      targetId: 't1',
      request: { kind: 'clickCoords', x: 10, y: 10 },
    });
    expect(action.data).toMatchObject({
      barrier: { kind: 'human-verification' },
    });
    expect(env.sendCommand).not.toHaveBeenCalledWith(
      'Input.dispatchMouseEvent',
      expect.anything(),
    );
    await env.backend.dispose();
  });

  it('continues a page action when dialog observation is unavailable', async () => {
    const env = buildPageEnv({
      pageEnableError: new Error('another debugger client owns the page'),
    });
    const automation = (env.backend as unknown as {
      automation: {
        act: (
          tabId: string,
          wc: WebContents,
          request: Record<string, unknown>,
        ) => Promise<Record<string, unknown>>;
      };
    }).automation;
    vi.spyOn(automation, 'act').mockResolvedValue({
      tabId: 't1',
      kind: 'click',
    });

    try {
      const result = await env.backend.call({
        action: 'act',
        targetId: 't1',
        request: { kind: 'click', targetId: 't1', ref: 'button-1' },
      });

      expect(result.ok).toBe(true);
      expect(result.data).toMatchObject({ tabId: 't1', kind: 'click' });
      expect(env.backendLogger.warn).toHaveBeenCalledWith(
        'RSB page dialog observation unavailable',
        expect.objectContaining({ tabId: 't1' }),
      );
    } finally {
      await env.backend.dispose();
    }
  });

  it('keeps the host interactive after an auto-closed dialog and arms a retry', async () => {
    const env = buildPageEnv();
    const automation = (env.backend as unknown as {
      automation: {
        act: (
          tabId: string,
          wc: WebContents,
          request: Record<string, unknown>,
        ) => Promise<Record<string, unknown>>;
      };
    }).automation;
    let releaseAction = () => {};
    const actSpy = vi.spyOn(automation, 'act').mockImplementation(
      () => {
        env.emit('Page.javascriptDialogOpening', {
          type: 'confirm',
          message: 'Continue?',
        });
        env.emit('Page.javascriptDialogClosed', {
          result: false,
          userInput: '',
        });
        return new Promise((resolve) => {
          releaseAction = () => resolve({ tabId: 't1', kind: 'click' });
        });
      },
    );

    try {
      const action = env.backend.call({
        action: 'act',
        targetId: 't1',
        request: { kind: 'click', targetId: 't1', ref: 'button-1' },
      });
      await vi.waitFor(() => expect(actSpy).toHaveBeenCalledTimes(1));
      const blocked = await action;
      expect(blocked.data).toMatchObject({
        barrier: {
          kind: 'page-dialog',
          dialog: { type: 'confirm', message: 'Continue?' },
        },
      });
      expect(env.registry.pinHistory).toEqual([{ op: 'pin', tabId: 't1' }]);
      const dialogId = (blocked.data as {
        barrier: { dialog: { id: string } };
      }).barrier.dialog.id;

      const armed = await env.backend.call({
        action: 'dialog',
        targetId: 't1',
        dialogId,
        accept: true,
      });
      expect(armed.data).toMatchObject({
        tabId: 't1',
        armed: true,
        retryRequired: true,
      });
      releaseAction();
      await vi.waitFor(() => {
        expect(env.registry.pinHistory).toEqual([
          { op: 'pin', tabId: 't1' },
          { op: 'pin', tabId: 't1' },
          { op: 'unpin', tabId: 't1' },
          { op: 'unpin', tabId: 't1' },
        ]);
      });
    } finally {
      releaseAction();
      await env.backend.dispose();
    }
  });

  it('prepares the next confirmation when no previous dialog record remains', async () => {
    const env = buildPageEnv();
    await env.backend.call({ action: 'snapshot', targetId: 't1' });

    const dialogs = (env.backend as unknown as {
      dialogs: {
        respond: (...args: unknown[]) => Promise<never>;
      };
    }).dialogs;
    vi.spyOn(dialogs, 'respond').mockRejectedValueOnce(
      new Error('no page dialog is pending'),
    );

    try {
      const armed = await env.backend.call({
        action: 'dialog',
        targetId: 't1',
        accept: true,
      });
      expect(armed.ok).toBe(true);
      expect(armed.data).toMatchObject({
        tabId: 't1',
        armed: true,
        retryRequired: true,
      });

      env.emit('Page.javascriptDialogOpening', {
        type: 'confirm',
        message: 'Continue?',
      });
      await vi.waitFor(() => {
        expect(env.sendCommand).toHaveBeenCalledWith(
          'Page.handleJavaScriptDialog',
          { accept: true },
        );
      });
    } finally {
      await env.backend.dispose();
    }
  });

  it.each([
    {
      dialogType: 'alert',
      expected: {
        dialogs: [{
          type: 'alert',
          message: 'Notice',
          closedBy: 'auto',
          handled: true,
        }],
      },
    },
    {
      dialogType: 'confirm',
      expected: {
        barrier: {
          kind: 'page-dialog',
          dialog: {
            type: 'confirm',
            message: 'Notice',
            closedBy: 'auto',
          },
        },
      },
    },
  ])(
    'classifies an auto-closed $dialogType even when the action finishes immediately',
    async ({ dialogType, expected }) => {
      const env = buildPageEnv();
      const automation = (env.backend as unknown as {
        automation: {
          act: (
            tabId: string,
            wc: WebContents,
            request: Record<string, unknown>,
          ) => Promise<Record<string, unknown>>;
        };
      }).automation;
      vi.spyOn(automation, 'act').mockImplementation(async () => {
        env.emit('Page.javascriptDialogOpening', {
          type: dialogType,
          message: 'Notice',
        });
        env.emit('Page.javascriptDialogClosed', {
          result: false,
          userInput: '',
        });
        return { tabId: 't1', kind: 'click' };
      });

      try {
        const result = await env.backend.call({
          action: 'act',
          targetId: 't1',
          request: { kind: 'click', targetId: 't1', ref: 'button-1' },
        });
        expect(result.ok).toBe(true);
        expect(result.data).toMatchObject(expected);
      } finally {
        await env.backend.dispose();
      }
    },
  );

  it('saves only a resource listed by the latest page snapshot', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-browser-resource-'));
    try {
      const resourceUrl = 'https://cdn.example.test/archive.bin';
      const env = buildPageEnv({ uploadRoot: root, resourceUrl });
      const snapshot = await env.backend.call({
        action: 'snapshot',
        targetId: 't1',
        urls: true,
      });
      expect(snapshot.data).toMatchObject({
        resources: [{ kind: 'download', url: resourceUrl }],
      });

      const saved = await env.backend.call({
        action: 'act',
        targetId: 't1',
        request: { kind: 'saveResource', url: resourceUrl, timeoutMs: 1000 },
      });

      expect(saved.ok).toBe(true);
      expect(saved.data).toMatchObject({
        kind: 'saveResource',
        downloads: [
          {
            fileName: 'page-resource.bin',
            state: 'completed',
          },
        ],
      });
      expect(env.downloadURL).toHaveBeenCalledWith(resourceUrl);
      const artifactPath = (saved.data as {
        downloads: Array<{ path: string }>;
      }).downloads[0].path;
      await expect(fs.readFile(artifactPath, 'utf8')).resolves.toBe('data');
      await env.backend.dispose();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('captures downloads triggered by submit-enabled typing', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-browser-submit-download-'));
    try {
      const env = buildPageEnv({ uploadRoot: root });
      const automation = (env.backend as unknown as {
        automation: {
          act: (
            tabId: string,
            wc: WebContents,
            request: Record<string, unknown>,
          ) => Promise<Record<string, unknown>>;
        };
      }).automation;
      vi.spyOn(automation, 'act').mockImplementation(async () => {
        env.downloadURL('https://example.test/submit-download');
        return { tabId: 't1', kind: 'type', textLength: 1 };
      });

      const result = await env.backend.call({
        action: 'act',
        targetId: 't1',
        request: {
          kind: 'type',
          targetId: 't1',
          ref: 'input-1',
          text: 'x',
          submit: true,
        },
      } as never);

      expect(result.ok).toBe(true);
      expect(result.data).toMatchObject({
        kind: 'type',
        downloads: [{ state: 'completed' }],
      });
      await env.backend.dispose();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('captures downloads triggered by evaluated page scripts', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-browser-evaluate-download-'));
    try {
      const env = buildPageEnv({ uploadRoot: root });
      const automation = (env.backend as unknown as {
        automation: {
          evaluate: (
            tabId: string,
            wc: WebContents,
            request: Record<string, unknown>,
          ) => Promise<unknown>;
        };
      }).automation;
      vi.spyOn(automation, 'evaluate').mockImplementation(async () => {
        env.downloadURL('https://example.test/evaluate-download');
        return { started: true };
      });

      const result = await env.backend.call({
        action: 'act',
        targetId: 't1',
        request: {
          kind: 'evaluate',
          targetId: 't1',
          fn: 'startDownload()',
        },
      } as never);

      expect(result.ok).toBe(true);
      expect(result.data).toMatchObject({
        kind: 'evaluate',
        result: { started: true },
        downloads: [{ state: 'completed' }],
      });
      await env.backend.dispose();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each(['before', 'after'])('guards tabs registered %s backend startup without a prior capture', async (when) => {
    const session = new EventEmitter();
    const wc = fakeWc();
    Object.assign(wc, { id: 101, once: vi.fn(), removeListener: vi.fn(), session });
    const registry = new TabRegistry({ lookupWebContents: (id) => id === wc.id ? wc : null, logger: logger() });
    const record = { sessionId: 's1', tabId: 't1', webContentsId: wc.id };
    if (when === 'before') registry.report(record);
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      artifactRoot: () => os.tmpdir(),
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const download = (target: WebContents) => {
      const event = { preventDefault: vi.fn() };
      session.emit('will-download', event, {}, target);
      return event.preventDefault;
    };
    try {
      if (when === 'after') registry.report(record);
      expect(download(wc)).toHaveBeenCalledTimes(1);
      registry.report(record);
      expect(session.listenerCount('will-download')).toBe(1);
      expect(download(Object.assign(fakeWc(), { id: 202, session }))).not.toHaveBeenCalled();
      registry.release(record.tabId);
      expect(download(wc)).not.toHaveBeenCalled();
    } finally {
      await backend.dispose();
    }
    registry.report(record);
    expect(session.listenerCount('will-download')).toBe(0);
  });

  it('cancels an uncaptured download only on a tab registered to the agent session (#24615)', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-browser-uncaptured-download-'));
    try {
      const env = buildPageEnv({ uploadRoot: root });
      await env.backend.call({ action: 'act', targetId: 't1', request: { kind: 'evaluate', fn: '1' } } as never);
      const userTab = { ...env.wc, id: 202 } as unknown as WebContents;

      const fromUserTab = env.downloadURL('https://example.test/user-download', userTab);
      const fromAgentTab = env.downloadURL('https://example.test/agent-download');

      expect(fromUserTab.event.preventDefault).not.toHaveBeenCalled();
      expect(fromUserTab.item.setSavePath).not.toHaveBeenCalled();
      expect(fromUserTab.item.cancel).not.toHaveBeenCalled();
      expect(fromAgentTab.event.preventDefault).toHaveBeenCalledTimes(1);
      await env.backend.dispose();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('RsbWebviewBackend — network actions', () => {
  function buildNetworkEnv() {
    let attached = false;
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const sendCommand = vi.fn(async (method: string) => {
      if (method === 'Network.enable') return {};
      if (method === 'Network.getResponseBody') {
        return { body: '{"items":[1,2,3]}', base64Encoded: false };
      }
      throw new Error(`unexpected command: ${method}`);
    });
    const wc = fakeWc();
    Object.assign(wc, {
      once: vi.fn(),
      debugger: {
        isAttached: () => attached,
        attach: vi.fn(() => {
          attached = true;
        }),
        detach: vi.fn(() => {
          attached = false;
        }),
        sendCommand,
        on: (event: string, listener: (...args: unknown[]) => void) => {
          const group = listeners.get(event) ?? new Set();
          group.add(listener);
          listeners.set(event, group);
        },
        removeListener: (event: string, listener: (...args: unknown[]) => void) => {
          listeners.get(event)?.delete(listener);
        },
      },
    });
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const emitNetwork = (method: string, params: Record<string, unknown>) => {
      for (const listener of listeners.get('message') ?? []) {
        listener({}, method, params);
      }
    };
    return { backend, emitNetwork, sendCommand };
  }

  it('dispatches request history through the selected tab', async () => {
    const env = buildNetworkEnv();
    await env.backend.call({ action: 'requests', targetId: 't1' } as never);
    env.emitNetwork('Network.requestWillBeSent', {
      requestId: 'r1',
      type: 'Fetch',
      request: { method: 'GET', url: 'https://example.test/api/items' },
    });
    env.emitNetwork('Network.responseReceived', {
      requestId: 'r1',
      response: { url: 'https://example.test/api/items', status: 200 },
    });
    env.emitNetwork('Network.loadingFinished', { requestId: 'r1' });

    const res = await env.backend.call({
      action: 'requests',
      targetId: 't1',
      filter: '/api/',
    } as never);

    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({
      tabId: 't1',
      requests: [
        {
          id: 'r1',
          method: 'GET',
          url: 'https://example.test/api/items',
          status: 200,
          ok: true,
        },
      ],
    });
  });

  it('returns the body of the next completed matching response', async () => {
    const env = buildNetworkEnv();
    await env.backend.call({ action: 'requests', targetId: 't1' } as never);
    const pending = env.backend.call({
      action: 'responseBody',
      targetId: 't1',
      url: '/api/items',
      maxChars: 8,
    } as never);
    await new Promise((resolve) => setTimeout(resolve, 10));
    env.emitNetwork('Network.requestWillBeSent', {
      requestId: 'r2',
      type: 'XHR',
      request: { method: 'GET', url: 'https://example.test/api/items' },
    });
    env.emitNetwork('Network.responseReceived', {
      requestId: 'r2',
      response: {
        url: 'https://example.test/api/items',
        status: 200,
        headers: { 'content-type': 'application/json' },
      },
    });
    env.emitNetwork('Network.loadingFinished', { requestId: 'r2' });

    const res = await pending;

    expect(res.ok).toBe(true);
    expect(res.data).toMatchObject({
      tabId: 't1',
      response: {
        url: 'https://example.test/api/items',
        body: '{"items"',
        truncated: true,
      },
    });
    expect(env.sendCommand).toHaveBeenCalledWith('Network.getResponseBody', {
      requestId: 'r2',
    });
  });
});

describe('RsbWebviewBackend — unsupported actions', () => {
  it('unknown actions return BROWSER_RUNTIME_ACTION_FAILED with explanation', async () => {
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([], new Map()),
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({ action: 'trace' } as never);
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('BROWSER_RUNTIME_ACTION_FAILED');
    expect(res.message).toMatch(/not yet supported/);
  });

  it('thrown exceptions inside a handler are caught into actionFailed', async () => {
    const wc = {
      getURL: () => '',
      getTitle: () => '',
      isDestroyed: () => false,
      loadURL: vi.fn().mockRejectedValueOnce(new Error('net::ERR_FAIL')),
    } as unknown as WebContents;
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({
      action: 'navigate',
      targetId: 't1',
      url: 'https://broken.test',
    } as never);
    expect(res.ok).toBe(false);
    expect(res.message).toBe('net::ERR_FAIL');
  });
});

describe('RsbWebviewBackend — detached-window ensure/wait for direct actions', () => {

  it('direct action runs ensureHost before resolving (no-op host already up)', async () => {
    const ensureHost = vi.fn(async () => undefined);
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, ensureHost, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({
      action: 'navigate',
      targetId: 't1',
      url: 'https://example.com',
    } as never);
    expect(ensureHost).toHaveBeenCalledTimes(1);
    expect(ensureHost).toHaveBeenCalledWith('s1');
    expect(res.ok).toBe(true);
  });

  it('direct action asks ensureHost for the request session, not the focused one', async () => {
    const ensureHost = vi.fn(async () => undefined);
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's2',
      bridge: { getHostWebContents: () => null, ensureHost, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({
      action: 'navigate',
      targetId: 't1',
      url: 'https://example.com',
      __mcpSessionId: 's1',
    } as never);
    expect(ensureHost).toHaveBeenCalledWith('s1');
    expect(res.ok).toBe(true);
  });

  it('recovers when the tab re-registers during the bounded wait', async () => {
    const rows: TabRecord[] = [];
    const wcMap = new Map<string, WebContents>();
    const registry = fakeRegistry(rows, wcMap);
    const ensureHost = vi.fn(async () => undefined);
    dispatchTabOpSpy.mockResolvedValue({ reqId: 'x', ok: true, tabId: 't1' });
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: {
        getHostWebContents: () => null,
        ensureHost,
        isDetached: () => true,
        logger: logger(),
      },
      logger: logger(),
      reattachWait: { totalMs: 1000, pollMs: 10 },
    });
    const wc = fakeWc();
    setTimeout(() => {
      rows.push({ sessionId: 's1', tabId: 't1', webContentsId: 101 });
      wcMap.set('t1', wc);
    }, 30);
    const res = await backend.call({
      action: 'navigate',
      targetId: 't1',
      url: 'https://example.com',
    } as never);
    expect(res.ok).toBe(true);
    expect(wc.loadURLMock).toHaveBeenCalledWith('https://example.com');
    expect(dispatchTabOpSpy).toHaveBeenCalledWith(
      { op: 'ensure', sessionId: 's1', tabId: 't1' },
      expect.any(Object),
      expect.any(Function),
    );
  });

  it('targetless direct action recovers via targetless ensure (registry pruned)', async () => {
    const rows: TabRecord[] = [];
    const wcMap = new Map<string, WebContents>();
    const registry = fakeRegistry(rows, wcMap);
    const ensureHost = vi.fn(async () => undefined);
    const wc = fakeWc();
    dispatchTabOpSpy.mockImplementation(async () => {
      if (!rows.some((r) => r.tabId === 't-active')) {
        rows.push({ sessionId: 's1', tabId: 't-active', webContentsId: 202 });
        wcMap.set('t-active', wc);
      }
      return { reqId: 'x', ok: true, tabId: 't-active' };
    });
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: {
        getHostWebContents: () => null,
        ensureHost,
        isDetached: () => true,
        logger: logger(),
      },
      logger: logger(),
      reattachWait: { totalMs: 500, pollMs: 10 },
    });
    const res = await backend.call({
      action: 'navigate',
      url: 'https://example.com',
    } as never);
    expect(res.ok).toBe(true);
    expect(dispatchTabOpSpy).toHaveBeenCalledWith(
      { op: 'ensure', sessionId: 's1' },
      expect.any(Object),
      expect.any(Function),
    );
    expect(wc.loadURLMock).toHaveBeenCalledWith('https://example.com');
  });

  it('renderer confirms the tab is gone (ensure ok:false) → fail fast, skip the poll', async () => {
    dispatchTabOpSpy.mockResolvedValue({ reqId: 'x', ok: false, error: 'tab t-ghost not found' });
    const ensureHost = vi.fn(async () => undefined);
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([], new Map()),
      getActiveSessionId: () => 's1',
      bridge: {
        getHostWebContents: () => null,
        ensureHost,
        isDetached: () => true,
        logger: logger(),
      },
      logger: logger(),
      reattachWait: { totalMs: 5000, pollMs: 250 },
    });
    const started = Date.now();
    const res = await backend.call({
      action: 'navigate',
      targetId: 't-ghost',
      url: 'x',
    } as never);
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/t-ghost not in active session s1/);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('fails with the original clear error after the bounded wait expires', async () => {
    dispatchTabOpSpy.mockResolvedValue({ reqId: 'x', ok: true, tabId: 't-ghost' });
    const ensureHost = vi.fn(async () => undefined);
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([], new Map()),
      getActiveSessionId: () => 's1',
      bridge: {
        getHostWebContents: () => null,
        ensureHost,
        isDetached: () => true,
        logger: logger(),
      },
      logger: logger(),
      reattachWait: { totalMs: 60, pollMs: 15 },
    });
    const res = await backend.call({
      action: 'navigate',
      targetId: 't-ghost',
      url: 'x',
    } as never);
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/t-ghost not in active session s1/);
  });

  it('ensureHost rejection fails closed even if a pooled tab still exists', async () => {
    const ensureHost = vi.fn(async () => {
      throw new Error('host context not ready');
    });
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's2',
      bridge: { getHostWebContents: () => null, ensureHost, logger: logger() },
      logger: logger(),
    });
    const res = await backend.call({
      action: 'screenshot',
      targetId: 't1',
      __mcpSessionId: 's1',
    } as never);
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/host context not ready/);
  });

  it('embedded mode (isDetached false) → resolve miss fails fast, no polling', async () => {
    const ensureHost = vi.fn(async () => undefined);
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([], new Map()),
      getActiveSessionId: () => 's1',
      bridge: {
        getHostWebContents: () => null,
        ensureHost,
        isDetached: () => false,
        logger: logger(),
      },
      logger: logger(),
      reattachWait: { totalMs: 5000, pollMs: 250 },
    });
    const started = Date.now();
    const res = await backend.call({
      action: 'navigate',
      targetId: 't-ghost',
      url: 'x',
    } as never);
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/t-ghost not in active session s1/);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(dispatchTabOpSpy).not.toHaveBeenCalled();
  });

  it('no ensureHost in bridge → immediate failure, no polling delay', async () => {
    const backend = new RsbWebviewBackend({
      registry: fakeRegistry([], new Map()),
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
      reattachWait: { totalMs: 5000, pollMs: 250 },
    });
    const started = Date.now();
    const res = await backend.call({
      action: 'navigate',
      targetId: 't-ghost',
      url: 'x',
    } as never);
    expect(res.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('RsbWebviewBackend — early console capture', () => {
  it('captures page load console errors triggered during navigate before the first console call', async () => {
    const wc = fakeWc();
    wc.loadURLMock.mockImplementationOnce(async () => {
      for (const listener of wc.consoleListeners) {
        listener({}, 3, 'ReferenceError: boot failed', 12, 'https://app.test/main.js');
        listener({}, {
          level: 2,
          source: 'javascript',
          message: 'deprecated api warning',
          lineNumber: 44,
          sourceId: 'https://app.test/vendor.js',
        });
      }
    });
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    const nav = await backend.call({
      action: 'navigate',
      targetId: 't1',
      url: 'https://app.test',
    } as never);
    expect(nav.ok).toBe(true);
    expect(wc.consoleListeners).toHaveLength(1);

    const con = await backend.call({ action: 'console', targetId: 't1' } as never);
    expect(con.ok).toBe(true);
    const messages = (con.data as { messages: Array<{ level: number; message: string; line: number; sourceId: string }> }).messages;
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      level: 3,
      message: 'ReferenceError: boot failed',
      line: 12,
      sourceId: 'https://app.test/main.js',
    });
    expect(messages[1]).toMatchObject({
      level: 2,
      message: 'deprecated api warning',
      line: 44,
      sourceId: 'https://app.test/vendor.js',
    });
  });

  it('arms console capture after open so the first console call returns messages emitted right after open', async () => {
    const wc = fakeWc({ url: 'https://opened.test' });
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't-open', webContentsId: 202 }],
      new Map([['t-open', wc]]),
    );
    dispatchTabOpSpy.mockResolvedValueOnce({ reqId: 'open-1', ok: true, tabId: 't-open' });
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    const opened = await backend.call({
      action: 'open',
      url: 'https://opened.test',
    } as never);
    expect(opened.ok).toBe(true);
    await vi.waitFor(() => expect(wc.consoleListeners).toHaveLength(1));

    for (const listener of wc.consoleListeners) {
      listener({}, 3, 'Uncaught TypeError on open', 7, 'https://opened.test/app.js');
    }

    const con = await backend.call({ action: 'console', targetId: 't-open' } as never);
    expect(con.ok).toBe(true);
    const messages = (con.data as { messages: Array<{ level: number; message: string }> }).messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      level: 3,
      message: 'Uncaught TypeError on open',
    });
  });

  it('does not attach duplicate console-message listeners across repeated actions and preserves drain semantics', async () => {
    const wc = fakeWc();
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    await backend.call({ action: 'navigate', targetId: 't1', url: 'https://one.test' } as never);
    await backend.call({ action: 'navigate', targetId: 't1', url: 'https://two.test' } as never);
    await backend.call({ action: 'console', targetId: 't1' } as never);
    await backend.call({ action: 'navigate', targetId: 't1', url: 'https://three.test' } as never);
    expect(wc.consoleListeners).toHaveLength(1);

    wc.consoleListeners[0]({}, 3, 'first error', 1, 'https://three.test/a.js');
    const firstRead = await backend.call({ action: 'console', targetId: 't1' } as never);
    expect((firstRead.data as { messages: unknown[] }).messages).toHaveLength(1);

    const secondRead = await backend.call({ action: 'console', targetId: 't1' } as never);
    expect((secondRead.data as { messages: unknown[] }).messages).toEqual([]);

    wc.consoleListeners[0]({}, 2, 'later warning', 2, 'https://three.test/b.js');
    const thirdRead = await backend.call({ action: 'console', targetId: 't1' } as never);
    const thirdMessages = (thirdRead.data as { messages: Array<{ message: string }> }).messages;
    expect(thirdMessages).toHaveLength(1);
    expect(thirdMessages[0].message).toBe('later warning');
  });

  it('skips attaching console-message listener cleanly when a minimal WebContents mock has no on method', async () => {
    const wc = fakeWc();
    (wc as unknown as { on?: unknown }).on = undefined;
    const registry = fakeRegistry(
      [{ sessionId: 's1', tabId: 't1', webContentsId: 101 }],
      new Map([['t1', wc]]),
    );
    const backend = new RsbWebviewBackend({
      registry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      logger: logger(),
    });

    const nav = await backend.call({ action: 'navigate', targetId: 't1', url: 'https://minimal.test' } as never);
    expect(nav.ok).toBe(true);
    const con = await backend.call({ action: 'console', targetId: 't1' } as never);
    expect(con.ok).toBe(true);
    expect((con.data as { messages: unknown[] }).messages).toEqual([]);
  });
});

describe('RsbWebviewBackend — automation visual feedback lifecycle', () => {
  const withDestroyedLifecycle = (wc: ReturnType<typeof fakeWc>) => {
    let attached = false;
    return Object.assign(wc, {
      on: vi.fn(),
      once: vi.fn(),
      removeListener: vi.fn(),
      executeJavaScript: vi.fn(async () => ({ ok: true })),
      debugger: {
        isAttached: () => attached,
        attach: () => {
          attached = true;
        },
        detach: () => {
          attached = false;
        },
        sendCommand: vi.fn(async () => ({})),
        on: vi.fn(),
        removeListener: vi.fn(),
      },
    });
  };

  it('activates control glow, switches targets cleanly, clears cursor on navigate, and clears on session end or dispose', async () => {
    const wc1 = withDestroyedLifecycle(fakeWc({ url: 'https://one.test' }));
    const wc2 = withDestroyedLifecycle(fakeWc({ url: 'https://two.test' }));
    const wcById = new Map<number, WebContents>([
      [101, wc1 as unknown as WebContents],
      [102, wc2 as unknown as WebContents],
    ]);
    const realRegistry = new TabRegistry({
      lookupWebContents: (id) => wcById.get(id) ?? null,
      logger: logger(),
    });
    realRegistry.report({ sessionId: 's1', tabId: 't1', webContentsId: 101 });
    realRegistry.report({ sessionId: 's1', tabId: 't2', webContentsId: 102 });

    const events: unknown[] = [];
    realRegistry.onAutomationFeedback((event) => events.push(event));

    const backend = new RsbWebviewBackend({
      registry: realRegistry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      controlIdleMs: 5_000,
      logger: logger(),
    });

    await backend.call({
      action: 'act',
      __mcpSessionId: 's1',
      targetId: 't1',
      request: { kind: 'clickCoords', x: 42, y: 84 },
    } as never);

    expect(realRegistry.isAutomationControlled('t1')).toBe(true);
    expect(events).toContainEqual({ kind: 'control-state', tabId: 't1', active: true });
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'cursor',
        tabId: 't1',
        cursor: expect.objectContaining({ x: 42, y: 84, action: 'click', pressed: true }),
      }),
    );

    await backend.call({
      action: 'navigate',
      __mcpSessionId: 's1',
      targetId: 't1',
      url: 'https://next.test',
    } as never);
    expect(events).toContainEqual({ kind: 'cursor-clear', tabId: 't1' });
    expect(realRegistry.isAutomationControlled('t1')).toBe(true);

    await backend.call({
      action: 'navigate',
      __mcpSessionId: 's1',
      targetId: 't2',
      url: 'https://two-next.test',
    } as never);
    expect(realRegistry.isAutomationControlled('t1')).toBe(false);
    expect(realRegistry.isAutomationControlled('t2')).toBe(true);

    backend.clearSessionMarks('s1');
    expect(realRegistry.isAutomationControlled('t2')).toBe(false);

    await backend.call({
      action: 'navigate',
      __mcpSessionId: 's1',
      targetId: 't2',
      url: 'https://two-final.test',
    } as never);
    expect(realRegistry.isAutomationControlled('t2')).toBe(true);

    await backend.dispose();
    expect(realRegistry.isAutomationControlled('t2')).toBe(false);
  });

  it('auto-clears control state after controlIdleMs when no session turn-end arrives', async () => {
    vi.useFakeTimers();
    try {
      const wc = withDestroyedLifecycle(fakeWc({ url: 'https://idle.test' }));
      const realRegistry = new TabRegistry({
        lookupWebContents: (id) => (id === 101 ? (wc as unknown as WebContents) : null),
        logger: logger(),
      });
      realRegistry.report({ sessionId: 's1', tabId: 't1', webContentsId: 101 });

      const backend = new RsbWebviewBackend({
        registry: realRegistry,
        getActiveSessionId: () => 's1',
        bridge: { getHostWebContents: () => null, logger: logger() },
        controlIdleMs: 500,
        logger: logger(),
      });

      await backend.call({
        action: 'navigate',
        __mcpSessionId: 's1',
        targetId: 't1',
        url: 'https://idle-next.test',
      } as never);
      expect(realRegistry.isAutomationControlled('t1')).toBe(true);

      vi.advanceTimersByTime(500);
      expect(realRegistry.isAutomationControlled('t1')).toBe(false);
      await backend.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates lingering control releasers on dispose so replacement backend keeps glow and cursor events', async () => {
    let releaseDelayedClick: (() => void) | null = null;
    const wc = withDestroyedLifecycle(fakeWc({ url: 'https://recovery.test' }));
    let firstClickBlocked = false;
    wc.executeJavaScript = vi.fn(async () => {
      if (!firstClickBlocked) {
        firstClickBlocked = true;
        await new Promise<void>((resolve) => {
          releaseDelayedClick = resolve;
        });
      }
      return { ok: true };
    });
    const realRegistry = new TabRegistry({
      lookupWebContents: (id) => (id === 101 ? (wc as unknown as WebContents) : null),
      logger: logger(),
    });
    realRegistry.report({ sessionId: 's1', tabId: 't1', webContentsId: 101 });

    const firstBackend = new RsbWebviewBackend({
      registry: realRegistry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      disposeGraceMs: 0,
      controlIdleMs: 5_000,
      logger: logger(),
    });

    const pendingCall = firstBackend.call({
      action: 'act',
      __mcpSessionId: 's1',
      targetId: 't1',
      request: { kind: 'clickCoords', x: 50, y: 60 },
    } as never);
    await vi.waitFor(() => expect(releaseDelayedClick).not.toBeNull());

    await firstBackend.dispose();
    expect(realRegistry.isAutomationControlled('t1')).toBe(false);

    const replacementEvents: unknown[] = [];
    realRegistry.onAutomationFeedback((event) => replacementEvents.push(event));

    const replacementBackend = new RsbWebviewBackend({
      registry: realRegistry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      controlIdleMs: 5_000,
      logger: logger(),
    });

    await replacementBackend.call({
      action: 'navigate',
      __mcpSessionId: 's1',
      targetId: 't1',
      url: 'https://replacement.test',
    } as never);
    expect(realRegistry.isAutomationControlled('t1')).toBe(true);

    releaseDelayedClick!();
    await pendingCall;

    expect(realRegistry.isAutomationControlled('t1')).toBe(true);

    await replacementBackend.call({
      action: 'act',
      __mcpSessionId: 's1',
      targetId: 't1',
      request: { kind: 'clickCoords', x: 80, y: 90 },
    } as never);
    expect(replacementEvents).toContainEqual(
      expect.objectContaining({
        kind: 'cursor',
        tabId: 't1',
        cursor: expect.objectContaining({ x: 80, y: 90, action: 'click', pressed: true }),
      }),
    );

    await replacementBackend.dispose();
  });

  it('scales recipe mouse cursor coordinates by guestZoom / ownerZoom including native popup owners', async () => {
    const wc = withDestroyedLifecycle(fakeWc({ url: 'https://recipe.test' }));
    Object.assign(wc, {
      id: 202,
      getZoomFactor: () => 1.5,
    });
    (wc as unknown as { debugger: { sendCommand: ReturnType<typeof vi.fn> } }).debugger.sendCommand = vi.fn(
      async (method: string) => {
        if (method === 'Page.getLayoutMetrics') {
          return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
        }
        return {};
      },
    );
    const ownerWc = {
      id: 1,
      getZoomFactor: () => 1.25,
      isDestroyed: () => false,
    } as unknown as WebContents;

    const realRegistry = new TabRegistry({
      lookupWebContents: (id) => (id === 202 ? (wc as unknown as WebContents) : null),
      logger: logger(),
    });
    realRegistry.report({ sessionId: 's1', tabId: 't-popup', webContentsId: 202 });

    const events: unknown[] = [];
    realRegistry.onAutomationFeedback((event) => events.push(event));

    const backend = new RsbWebviewBackend({
      registry: realRegistry,
      getActiveSessionId: () => 's1',
      getNativePopupOwnerWebContents: (id) => (id === 202 ? ownerWc : null),
      bridge: { getHostWebContents: () => null, logger: logger() },
      controlIdleMs: 5_000,
      logger: logger(),
    });

    const beginRes = await backend.call({
      action: 'recipeCommand',
      __mcpSessionId: 's1',
      targetId: 't-popup',
      recipeCommand: { method: 'Cindy.begin' },
    } as never);
    expect(beginRes.ok).toBe(true);
    const recipeSessionId = (beginRes.data as { sessionId: string }).sessionId;

    const clickRes = await backend.call({
      action: 'recipeCommand',
      __mcpSessionId: 's1',
      targetId: 't-popup',
      recipeCommand: {
        sessionId: recipeSessionId,
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mousePressed', x: 100, y: 200 },
      },
    } as never);
    expect(clickRes.ok).toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'cursor',
        tabId: 't-popup',
        cursor: expect.objectContaining({ x: 120, y: 240, action: 'click', pressed: true }),
      }),
    );

    await backend.dispose();
  });

  it('reacquires automation control lease after registry release and re-report', async () => {
    const wc1 = withDestroyedLifecycle(fakeWc({ url: 'https://first.test' }));
    const wc2 = withDestroyedLifecycle(fakeWc({ url: 'https://reattached.test' }));
    Object.assign(wc1, { id: 301 });
    Object.assign(wc2, { id: 302 });
    const wcById = new Map<number, WebContents>([
      [301, wc1 as unknown as WebContents],
      [302, wc2 as unknown as WebContents],
    ]);
    const realRegistry = new TabRegistry({
      lookupWebContents: (id) => wcById.get(id) ?? null,
      logger: logger(),
    });
    realRegistry.report({ sessionId: 's1', tabId: 't1', webContentsId: 301 });

    const events: unknown[] = [];
    realRegistry.onAutomationFeedback((event) => events.push(event));

    const backend = new RsbWebviewBackend({
      registry: realRegistry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      controlIdleMs: 5_000,
      logger: logger(),
    });

    const firstShot = await backend.call({
      action: 'screenshot',
      __mcpSessionId: 's1',
      targetId: 't1',
    } as never);
    expect(firstShot.ok).toBe(true);
    expect(realRegistry.isAutomationControlled('t1')).toBe(true);

    realRegistry.release('t1');
    expect(realRegistry.isAutomationControlled('t1')).toBe(false);
    realRegistry.report({ sessionId: 's1', tabId: 't1', webContentsId: 302 });

    const secondShot = await backend.call({
      action: 'screenshot',
      __mcpSessionId: 's1',
      targetId: 't1',
    } as never);
    expect(secondShot.ok).toBe(true);
    expect(realRegistry.isAutomationControlled('t1')).toBe(true);

    await backend.call({
      action: 'act',
      __mcpSessionId: 's1',
      targetId: 't1',
      request: { kind: 'clickCoords', x: 32, y: 48 },
    } as never);
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: 'cursor',
        tabId: 't1',
        cursor: expect.objectContaining({ x: 32, y: 48, action: 'click', pressed: true }),
      }),
    );

    await backend.dispose();
  });

  it('preserves pressed drag feedback and clears pressed cursor on recipe mouse dispatch failure', async () => {
    let failPress = false;
    const wc = withDestroyedLifecycle(fakeWc({ url: 'https://recipe-drag.test' }));
    Object.assign(wc, { id: 303 });
    (wc as unknown as { debugger: { sendCommand: ReturnType<typeof vi.fn> } }).debugger.sendCommand = vi.fn(
      async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Page.getLayoutMetrics') {
          return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
        }
        if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed' && failPress) {
          throw new Error('debugger detached during mousePressed');
        }
        return {};
      },
    );
    const realRegistry = new TabRegistry({
      lookupWebContents: (id) => (id === 303 ? (wc as unknown as WebContents) : null),
      logger: logger(),
    });
    realRegistry.report({ sessionId: 's1', tabId: 't-drag', webContentsId: 303 });

    const events: Array<{ kind: string; tabId: string; cursor?: Record<string, unknown> }> = [];
    realRegistry.onAutomationFeedback((event) => {
      events.push(event as { kind: string; tabId: string; cursor?: Record<string, unknown> });
    });

    const backend = new RsbWebviewBackend({
      registry: realRegistry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      controlIdleMs: 5_000,
      logger: logger(),
    });

    const beginRes = await backend.call({
      action: 'recipeCommand',
      __mcpSessionId: 's1',
      targetId: 't-drag',
      recipeCommand: { method: 'Cindy.begin' },
    } as never);
    expect(beginRes.ok).toBe(true);
    const recipeSessionId = (beginRes.data as { sessionId: string }).sessionId;

    await backend.call({
      action: 'recipeCommand',
      __mcpSessionId: 's1',
      targetId: 't-drag',
      recipeCommand: {
        sessionId: recipeSessionId,
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mousePressed', x: 40, y: 50, button: 'left', clickCount: 1 },
      },
    } as never);
    await backend.call({
      action: 'recipeCommand',
      __mcpSessionId: 's1',
      targetId: 't-drag',
      recipeCommand: {
        sessionId: recipeSessionId,
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseMoved', x: 140, y: 150, button: 'left', buttons: 1 },
      },
    } as never);
    await backend.call({
      action: 'recipeCommand',
      __mcpSessionId: 's1',
      targetId: 't-drag',
      recipeCommand: {
        sessionId: recipeSessionId,
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseReleased', x: 140, y: 150, button: 'left', clickCount: 1 },
      },
    } as never);

    const dragCursors = events
      .filter((event) => event.kind === 'cursor')
      .map((event) => ({
        x: event.cursor?.x,
        y: event.cursor?.y,
        action: event.cursor?.action,
        pressed: event.cursor?.pressed,
      }));
    expect(dragCursors).toEqual([
      { x: 40, y: 50, action: 'click', pressed: true },
      { x: 140, y: 150, action: 'drag', pressed: true },
      { x: 140, y: 150, action: 'drag', pressed: false },
    ]);

    events.length = 0;
    failPress = true;
    const failedRes = await backend.call({
      action: 'recipeCommand',
      __mcpSessionId: 's1',
      targetId: 't-drag',
      recipeCommand: {
        sessionId: recipeSessionId,
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mousePressed', x: 60, y: 70, button: 'left', clickCount: 1 },
      },
    } as never);
    expect(failedRes.ok).toBe(false);
    expect(events).toEqual([
      expect.objectContaining({
        kind: 'cursor',
        tabId: 't-drag',
        cursor: expect.objectContaining({ x: 60, y: 70, action: 'click', pressed: true }),
      }),
      { kind: 'cursor-clear', tabId: 't-drag' },
    ]);

    await backend.dispose();
  });

  it('invalidates pending open and focus control claims when clearSessionMarks runs mid-flight', async () => {
    const wc = withDestroyedLifecycle(fakeWc({ url: 'https://pending-claim.test' }));
    Object.assign(wc, { id: 304 });
    const realRegistry = new TabRegistry({
      lookupWebContents: (id) => (id === 304 ? (wc as unknown as WebContents) : null),
      logger: logger(),
    });
    realRegistry.report({ sessionId: 's1', tabId: 't-pending', webContentsId: 304 });

    let resolveFocus!: (value: { reqId: string; ok: true; tabId: string }) => void;
    dispatchTabOpSpy.mockImplementationOnce(
      () => new Promise((resolve) => { resolveFocus = resolve; }),
    );

    const backend = new RsbWebviewBackend({
      registry: realRegistry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      controlIdleMs: 5_000,
      logger: logger(),
    });

    const pendingFocus = backend.call({
      action: 'focus',
      __mcpSessionId: 's1',
      targetId: 't-pending',
    } as never);

    backend.clearSessionMarks('s1');
    resolveFocus({ reqId: 'req-1', ok: true, tabId: 't-pending' });

    const focusRes = await pendingFocus;
    expect(focusRes.ok).toBe(true);
    expect(realRegistry.isAutomationControlled('t-pending')).toBe(false);

    dispatchTabOpSpy.mockResolvedValueOnce({ reqId: 'req-2', ok: true, tabId: 't-pending' });
    const nextFocus = await backend.call({
      action: 'focus',
      __mcpSessionId: 's1',
      targetId: 't-pending',
    } as never);
    expect(nextFocus.ok).toBe(true);
    expect(realRegistry.isAutomationControlled('t-pending')).toBe(true);

    await backend.dispose();
  });

  it('retires already-claimed in-flight navigation control immediately on clearSessionMarks while preserving newer claims', async () => {
    let markLoadStarted!: () => void;
    const loadStarted = new Promise<void>((resolve) => { markLoadStarted = resolve; });
    let resolveLoad!: () => void;
    const wc = withDestroyedLifecycle(fakeWc({ url: 'https://before.test' }));
    Object.assign(wc, {
      id: 305,
      loadURL: vi.fn(() => {
        markLoadStarted();
        return new Promise<void>((resolve) => { resolveLoad = resolve; });
      }),
    });
    const realRegistry = new TabRegistry({
      lookupWebContents: (id) => (id === 305 ? (wc as unknown as WebContents) : null),
      logger: logger(),
    });
    realRegistry.report({ sessionId: 's1', tabId: 't-slow', webContentsId: 305 });

    const backend = new RsbWebviewBackend({
      registry: realRegistry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      controlIdleMs: 5_000,
      logger: logger(),
    });

    const pendingNav = backend.call({
      action: 'navigate',
      __mcpSessionId: 's1',
      targetId: 't-slow',
      url: 'https://slow.test',
    } as never);
    await loadStarted;

    expect(realRegistry.isAutomationControlled('t-slow')).toBe(true);

    backend.clearSessionMarks('s1');
    expect(realRegistry.isAutomationControlled('t-slow')).toBe(false);

    const newTurnShot = await backend.call({
      action: 'screenshot',
      __mcpSessionId: 's1',
      targetId: 't-slow',
    } as never);
    expect(newTurnShot.ok).toBe(true);
    expect(realRegistry.isAutomationControlled('t-slow')).toBe(true);

    resolveLoad();
    const navRes = await pendingNav;
    expect(navRes.ok).toBe(true);
    expect(realRegistry.isAutomationControlled('t-slow')).toBe(true);

    await backend.dispose();
  });

  it('retains feedback claim across deferred dialog barrier so pressed release is delivered', async () => {
    let attached = false;
    const dbgListeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const wc = withDestroyedLifecycle(fakeWc({ url: 'https://dialog-cursor.test' }));
    Object.assign(wc, {
      id: 306,
      debugger: {
        isAttached: () => attached,
        attach: vi.fn(() => { attached = true; }),
        detach: vi.fn(() => { attached = false; }),
        sendCommand: vi.fn(async () => ({})),
        on: (event: string, listener: (...args: unknown[]) => void) => {
          const group = dbgListeners.get(event) ?? new Set();
          group.add(listener);
          dbgListeners.set(event, group);
        },
        removeListener: (event: string, listener: (...args: unknown[]) => void) => {
          dbgListeners.get(event)?.delete(listener);
        },
      },
    });
    const emitDebuggerMessage = (method: string, params: Record<string, unknown>) => {
      for (const listener of dbgListeners.get('message') ?? []) {
        listener({}, method, params);
      }
    };
    const realRegistry = new TabRegistry({
      lookupWebContents: (id) => (id === 306 ? (wc as unknown as WebContents) : null),
      logger: logger(),
    });
    realRegistry.report({ sessionId: 's1', tabId: 't-dialog', webContentsId: 306 });

    const events: Array<{ kind: string; tabId: string; cursor?: Record<string, unknown> }> = [];
    realRegistry.onAutomationFeedback((event) => {
      events.push(event as { kind: string; tabId: string; cursor?: Record<string, unknown> });
    });

    const backend = new RsbWebviewBackend({
      registry: realRegistry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      controlIdleMs: 5_000,
      logger: logger(),
    });

    const automation = (backend as unknown as {
      automation: {
        act: (
          tabId: string,
          targetWc: WebContents,
          request: Record<string, unknown>,
          options?: { onCursor?: (signal: { x: number; y: number; action: string; pressed?: boolean }) => void },
        ) => Promise<Record<string, unknown>>;
      };
    }).automation;

    let markActStarted!: () => void;
    const actStarted = new Promise<void>((resolve) => { markActStarted = resolve; });
    let finishAct!: () => void;
    vi.spyOn(automation, 'act').mockImplementation(
      (_tabId, _wc, _req, options) => {
        options?.onCursor?.({ x: 88, y: 99, action: 'click', pressed: true });
        markActStarted();
        return new Promise((resolve) => {
          finishAct = () => {
            options?.onCursor?.({ x: 88, y: 99, action: 'click', pressed: false });
            resolve({ tabId: 't-dialog', kind: 'click' });
          };
        });
      },
    );

    const pendingAct = backend.call({
      action: 'act',
      __mcpSessionId: 's1',
      targetId: 't-dialog',
      request: { kind: 'click', ref: 'e1' },
    } as never);
    await actStarted;

    emitDebuggerMessage('Page.javascriptDialogOpening', {
      type: 'confirm',
      message: 'Proceed?',
    });
    const barrierRes = await pendingAct;
    expect(barrierRes.ok).toBe(true);
    expect(barrierRes.data).toMatchObject({
      tabId: 't-dialog',
      barrier: { kind: 'page-dialog', dialog: { type: 'confirm', message: 'Proceed?' } },
    });

    finishAct();
    await Promise.resolve();

    const cursors = events
      .filter((event) => event.kind === 'cursor')
      .map((event) => ({
        x: event.cursor?.x,
        y: event.cursor?.y,
        action: event.cursor?.action,
        pressed: event.cursor?.pressed,
      }));
    expect(cursors).toEqual([
      { x: 88, y: 99, action: 'click', pressed: true },
      { x: 88, y: 99, action: 'click', pressed: false },
    ]);

    await backend.dispose();
  });

  it('does not release another session tab control when a foreign session calls close', async () => {
    let markLoadStarted!: () => void;
    const loadStarted = new Promise<void>((resolve) => { markLoadStarted = resolve; });
    let resolveLoad!: () => void;
    const wc = withDestroyedLifecycle(fakeWc({ url: 'https://owner.test' }));
    Object.assign(wc, {
      id: 307,
      loadURL: vi.fn(() => {
        markLoadStarted();
        return new Promise<void>((resolve) => { resolveLoad = resolve; });
      }),
    });
    const realRegistry = new TabRegistry({
      lookupWebContents: (id) => (id === 307 ? (wc as unknown as WebContents) : null),
      logger: logger(),
    });
    realRegistry.report({ sessionId: 's1', tabId: 't-owned', webContentsId: 307 });

    const backend = new RsbWebviewBackend({
      registry: realRegistry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      controlIdleMs: 5_000,
      logger: logger(),
    });

    const pendingNav = backend.call({
      action: 'navigate',
      __mcpSessionId: 's1',
      targetId: 't-owned',
      url: 'https://owner-next.test',
    } as never);
    await loadStarted;
    expect(realRegistry.isAutomationControlled('t-owned')).toBe(true);

    dispatchTabOpSpy.mockResolvedValueOnce({ reqId: 'foreign-close', ok: true, tabId: 't-owned' });
    await backend.call({
      action: 'close',
      __mcpSessionId: 's2',
      targetId: 't-owned',
    } as never);
    expect(realRegistry.isAutomationControlled('t-owned')).toBe(true);

    resolveLoad();
    const navRes = await pendingNav;
    expect(navRes.ok).toBe(true);
    expect(realRegistry.isAutomationControlled('t-owned')).toBe(true);

    dispatchTabOpSpy.mockResolvedValueOnce({ reqId: 'owner-close', ok: true, tabId: 't-owned' });
    await backend.call({
      action: 'close',
      __mcpSessionId: 's1',
      targetId: 't-owned',
    } as never);
    expect(realRegistry.isAutomationControlled('t-owned')).toBe(false);

    await backend.dispose();
  });

  it('binds recipe feedback guards to each in-flight command when overlapping commands finish out of order', async () => {
    let markDocStarted!: () => void;
    const docStarted = new Promise<void>((resolve) => { markDocStarted = resolve; });
    let markViewportStarted!: () => void;
    const viewportStarted = new Promise<void>((resolve) => { markViewportStarted = resolve; });
    let resolveViewport!: (value: { cssVisualViewport: { clientWidth: number; clientHeight: number } }) => void;
    let resolveDoc!: (value: { root: { nodeId: number } }) => void;

    const wc = withDestroyedLifecycle(fakeWc({ url: 'https://recipe-overlap.test' }));
    Object.assign(wc, { id: 308 });
    (wc as unknown as { debugger: { sendCommand: ReturnType<typeof vi.fn> } }).debugger.sendCommand = vi.fn(
      async (method: string) => {
        if (method === 'DOM.getDocument') {
          markDocStarted();
          return new Promise((resolve) => { resolveDoc = resolve; });
        }
        if (method === 'Page.getLayoutMetrics') {
          markViewportStarted();
          return new Promise((resolve) => { resolveViewport = resolve; });
        }
        return {};
      },
    );

    const realRegistry = new TabRegistry({
      lookupWebContents: (id) => (id === 308 ? (wc as unknown as WebContents) : null),
      logger: logger(),
    });
    realRegistry.report({ sessionId: 's1', tabId: 't-overlap', webContentsId: 308 });

    const events: Array<{ kind: string; tabId: string; cursor?: Record<string, unknown> }> = [];
    realRegistry.onAutomationFeedback((event) => {
      events.push(event as { kind: string; tabId: string; cursor?: Record<string, unknown> });
    });

    const backend = new RsbWebviewBackend({
      registry: realRegistry,
      getActiveSessionId: () => 's1',
      bridge: { getHostWebContents: () => null, logger: logger() },
      controlIdleMs: 5_000,
      logger: logger(),
    });

    const beginRes = await backend.call({
      action: 'recipeCommand',
      __mcpSessionId: 's1',
      targetId: 't-overlap',
      recipeCommand: { method: 'Cindy.begin' },
    } as never);
    expect(beginRes.ok).toBe(true);
    const recipeSessionId = (beginRes.data as { sessionId: string }).sessionId;

    const pendingDoc = backend.call({
      action: 'recipeCommand',
      __mcpSessionId: 's1',
      targetId: 't-overlap',
      recipeCommand: { sessionId: recipeSessionId, method: 'DOM.getDocument' },
    } as never);
    const pendingPress = backend.call({
      action: 'recipeCommand',
      __mcpSessionId: 's1',
      targetId: 't-overlap',
      recipeCommand: {
        sessionId: recipeSessionId,
        method: 'Input.dispatchMouseEvent',
        params: { type: 'mousePressed', x: 75, y: 85, button: 'left', clickCount: 1 },
      },
    } as never);
    await Promise.all([docStarted, viewportStarted]);

    resolveDoc({ root: { nodeId: 1 } });
    expect((await pendingDoc).ok).toBe(true);

    backend.clearSessionMarks('s1');
    expect(realRegistry.isAutomationControlled('t-overlap')).toBe(false);

    const newTurnShot = await backend.call({
      action: 'screenshot',
      __mcpSessionId: 's1',
      targetId: 't-overlap',
    } as never);
    expect(newTurnShot.ok).toBe(true);

    events.length = 0;
    resolveViewport({ cssVisualViewport: { clientWidth: 800, clientHeight: 600 } });
    expect((await pendingPress).ok).toBe(true);

    expect(events.filter((event) => event.kind === 'cursor')).toEqual([]);

    await backend.dispose();
  });
});
