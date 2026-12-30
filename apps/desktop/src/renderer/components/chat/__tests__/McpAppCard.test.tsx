// @vitest-environment jsdom
import { act, createRef, StrictMode, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { webcrypto } from 'node:crypto';
import type { Editor } from '@tiptap/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
const state = vi.hoisted(() => ({
  realController: false,
  beforeRealControllerInvoke: undefined as ((op: unknown) => void) | undefined,
  deviceId: undefined as string | undefined,
  openError: undefined as Error | undefined,
  openDeferred: undefined as Promise<{ viewId: string; prefersBorder: boolean }> | undefined,
  originListeners: new Set<() => void>(),
  controllers: [] as Array<{
    open: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    suspend: ReturnType<typeof vi.fn>;
    resume: ReturnType<typeof vi.fn>;
    context: ReturnType<typeof vi.fn>;
    displayMode: ReturnType<typeof vi.fn>;
    message: (message: { method: string; params?: Record<string, unknown> }) => void;
    fail: (error: unknown) => void;
    invoke: (session: string, input: Record<string, unknown>) => Promise<unknown>;
  }>,
  intersections: new Map<Element, (entries: Array<{ isIntersecting: boolean }>) => void>(),
  windowHiddenListeners: new Set<(hidden: boolean) => void>(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, values?: { title: string }) => key === 'mcpApps.cardTitle' ? values?.title : key,
  i18n: { language: 'en' },
}) }));
vi.mock('@/features/device-link/stickySessionOrigin', () => ({ getStickySessionDeviceId: () => state.deviceId }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({ remoteProjectsStore: {
  subscribe: (listener: () => void) => {
    state.originListeners.add(listener);
    return () => { state.originListeners.delete(listener); };
  },
} }));
vi.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: React.ComponentProps<'button'>) => (
    <button {...props}>{children}</button>
  ),
}));
vi.mock('../McpAppPermissionPrompt', () => ({ McpAppPermissionPrompt: () => null }));
vi.mock('@/components/ui/spinner', () => ({ Spinner: () => <span data-testid="spinner" /> }));
vi.mock('@cindy/maker-shared/mcp-app-controller', async importOriginal => {
  const actual = await importOriginal<typeof import('@cindy/maker-shared/mcp-app-controller')>();
  class StubController {
    document?: { viewId: string; prefersBorder: boolean };
    open = vi.fn(async () => {
      if (state.openError) throw state.openError;
      if (state.openDeferred) return state.openDeferred;
      return this.document = { viewId: `view-${state.controllers.length}`, prefersBorder: true };
    });
    close = vi.fn(async () => {});
    suspend = vi.fn(async () => {});
    resume = vi.fn(async () => {});
    context = vi.fn(async () => {});
    prepareNativeClose = vi.fn();
    receive = vi.fn();
    displayMode = vi.fn(async (displayMode: string) => {
      this.message({ method: 'ui/notifications/host-context-changed', params: { displayMode } });
    });
    constructor(
      readonly invoke: (session: string, input: Record<string, unknown>) => Promise<unknown>,
      _session: string,
      _client: string,
      _post: unknown,
      readonly message: (message: { method: string; params?: Record<string, unknown> }) => void,
      readonly fail: (error: unknown) => void,
    ) { state.controllers.push(this); }
  }
  return {
    ...actual,
    McpAppController: function (...args: ConstructorParameters<typeof actual.McpAppController>) {
      if (!state.realController) return Reflect.construct(StubController, args);
      const [invoke, ...rest] = args;
      const beforeInvoke = state.beforeRealControllerInvoke;
      if (!beforeInvoke) return new actual.McpAppController(...args);
      return new actual.McpAppController((sessionId, input) => {
        beforeInvoke(input.op);
        return invoke(sessionId, input);
      }, ...rest);
    },
  };
});
import { McpAppCard } from '../McpAppCard';
import {
  decideMcpAppRetention, finishMcpAppRetention, type McpAppRetentionEntry,
} from '../../../../shared/mcpAppRetention';
import {
  RetainedSessionMessageStreams, type RetainedStreamMetadata,
} from '@/features/cc-agent/RetainedSessionMessageStreams';
import { GhostWebviewBody } from '@/cindy-brain/ghostPanelBody';
import { GhostPanelGuestRegistry } from '../../../../main/cindy-brain/ghostPanelGuestRegistry';
import { validateGhostManifest } from '../../../../shared/ghost';
import releasedMixedManifest from '../../../../main/cindy-brain/__tests__/fixtures/view-baseline-v0.1.135/ghost.json';
import { desktopMcpAppHeights } from '@/lib/mcpAppMeasuredHeights';
import { clearDraft, getDraft } from '@/lib/composerDraftStore';
import { useProportionalWidth } from '@/hooks/useProportionalWidth';
import * as dataOwnerGeneration from '@/contexts/dataOwnerGeneration';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { applyPluginUiRegions } from '@/cindy-brain/pluginUiVisibility';
import {
  assertPluginUiComposerActionStarted, registerPluginUiComposerAction,
  registerPluginUiDraftEditor, startPluginUiComposerAction,
} from '@/cindy-brain/pluginUiContext';
const allPluginUiRegions = {
  workspace: true, sidebar: true, header: true, messages: true,
  composer: true, tools: true, windowControls: true,
};
const digest = webcrypto.subtle.digest.bind(webcrypto.subtle);
const pendingDigests: Promise<ArrayBuffer>[] = [];
it('subscribes only for a live View and coalesces context without reopening it', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  let changed = () => {};
  let revision = 1;
  const unsubscribe = vi.fn();
  const contextSource = { read: vi.fn(() => ({ draft: { revision } })),
    subscribe: vi.fn((callback: () => void) => { changed = callback; return unsubscribe; }) };
  const container = document.createElement('div'); document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="task" clientId="workspace" title="App" contextSource={contextSource} />));
    expect(contextSource.subscribe).not.toHaveBeenCalled();
    expect(contextSource.read).not.toHaveBeenCalled();
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    expect(contextSource.subscribe).toHaveBeenCalledOnce();
    const controller = state.controllers[0]; controller.context.mockClear(); contextSource.read.mockClear();
    await act(async () => { for (let i = 0; i < 100; i++) { revision++; changed(); } });
    expect(controller.context).toHaveBeenCalledOnce();
    expect(controller.context).toHaveBeenLastCalledWith(expect.objectContaining({ cindy: { draft: { revision: 101 } } }));
    expect(contextSource.read).toHaveBeenCalledOnce();
    expect(state.controllers).toHaveLength(1);
    await act(async () => root.unmount());
    expect(unsubscribe).toHaveBeenCalledOnce();
    changed(); await Promise.resolve();
    expect(controller.context).toHaveBeenCalledOnce();
  } finally { if (container.hasChildNodes()) await act(async () => root.unmount()); container.remove(); }
});

it('releases an inline composer action on a second handshake and keeps the editor unobscured', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const unavailable = vi.fn();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<div aria-hidden="true" inert><McpAppCard title="Plugin" chrome="panel"
      sessionId="composer-task" clientId="plugin:action" onUnavailable={unavailable}
      source={{ instanceId: 'plugin', viewId: 'action', composerAction: { id: 'click', contributionId: 'action' } }} /></div>));
    const controller = state.controllers[0];
    expect(controller.open).toHaveBeenCalledTimes(1);
    expect(container.querySelector('iframe')?.closest('[inert]')).not.toBeNull();
    await act(async () => controller.message({ method: 'ui/notifications/sandbox-handshake-started' }));
    await act(async () => controller.message({ method: 'ui/notifications/host-context-changed', params: { displayMode: 'fullscreen' } }));
    expect(container.querySelector('[aria-modal="true"]')).toBeNull();
    await act(async () => controller.message({ method: 'ui/notifications/sandbox-handshake-started' }));
    expect(unavailable).toHaveBeenCalledTimes(1);
    expect(controller.close).toHaveBeenCalledTimes(1);
    expect(container.querySelector('iframe')).toBeNull();
    expect(state.controllers).toHaveLength(1);
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it('releases a started composer action after navigation loss and opens the next queued action', async () => {
  state.realController = true;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const sessionId = 'composer-navigation';
  const instanceId = 'plugin';
  const editor = { isDestroyed: false, isEditable: true } as Editor;
  const unregisterEditor = registerPluginUiDraftEditor(sessionId, editor, () => false);
  const actions = ['first', 'next'].map(contributionId => ({
    contributionId,
    ...registerPluginUiComposerAction(sessionId, editor, { instanceId, contributionId }, vi.fn())!,
  }));
  const [first, next] = actions;
  const invoke = vi.fn(async (_session: string, input: Record<string, unknown>) => {
    if (input.op === 'open-resource') return { viewId: input.clientId, transport: 'sandbox', prefersBorder: true };
    return {};
  });
  vi.stubGlobal('electronAPI', { maker: { mcpApps: invoke } });
  const onUnavailable = vi.fn();
  function QueuedActions() {
    const [action, setAction] = useState(first);
    return <div aria-hidden="true" inert><McpAppCard key={action.id} title="Plugin" chrome="panel"
      sessionId={sessionId} clientId={action.contributionId}
      source={{ instanceId, viewId: action.contributionId, composerAction: { id: action.id, contributionId: action.contributionId } }}
      onUnavailable={() => { onUnavailable(); action.release(); setAction(next); }} /></div>;
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<QueuedActions />));
    const binding = { id: first.id, instanceId, contributionId: first.contributionId, openId: invoke.mock.calls[0][1].openId };
    startPluginUiComposerAction(sessionId, binding);
    expect(assertPluginUiComposerActionStarted(sessionId, binding)).toBe(editor);
    const frame = container.querySelector('iframe')!;
    await act(async () => window.dispatchEvent(new MessageEvent('message', {
      source: frame.contentWindow, origin: 'cindy-mcp-app://first', data: {
        jsonrpc: '2.0', method: 'ui/notifications/sandbox-failed', params: { code: 'MCP_APP_RESOURCE_NAVIGATION_FAILED' },
      },
    })));
    expect(invoke.mock.calls.map(([, input]) => [input.op, input.clientId ?? input.viewId])).toEqual([
      ['open-resource', 'first'], ['teardown', 'first'], ['open-resource', 'next'],
    ]);
    expect(onUnavailable).toHaveBeenCalledOnce();
    expect(() => assertPluginUiComposerActionStarted(sessionId, binding)).toThrow('MCP_APP_ACTION_UNAVAILABLE');
    expect(() => startPluginUiComposerAction(sessionId, {
      id: next.id, instanceId, contributionId: next.contributionId, openId: invoke.mock.calls[2][1].openId,
    })).not.toThrow();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    for (const action of actions) action.release();
    unregisterEditor();
  }
});

it('paints the iframe backdrop from the nearest card background without recomputing on context updates', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div');
  container.style.backgroundColor = 'rgb(18, 18, 18)';
  document.body.appendChild(container);
  const root = createRoot(container);
  const changed = { current: () => {} };
  const contextSource = {
    read: vi.fn(() => ({ revision: 1 })),
    subscribe: vi.fn((callback: () => void) => { changed.current = callback; return () => {}; }),
  };
  const previousScheme = document.documentElement.style.colorScheme;
  document.documentElement.style.colorScheme = 'dark';
  const computedStyle = vi.spyOn(window, 'getComputedStyle');
  try {
    await act(async () => root.render(<McpAppCard sessionId="backdrop-task" clientId="backdrop-card" title="App" contextSource={contextSource} />));
    container.querySelector('dialog')!.style.backgroundColor = 'transparent';
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const frame = container.querySelector('iframe')!;
    expect(frame.style.backgroundColor).toBe('rgb(18, 18, 18)');
    expect(new URL(frame.src).searchParams.get('scheme')).toBe('dark');
    const setSrc = vi.spyOn(HTMLIFrameElement.prototype, 'src', 'set');
    const post = vi.spyOn(frame.contentWindow!, 'postMessage');

    container.style.backgroundColor = 'rgb(245, 245, 245)';
    await act(async () => {
      document.documentElement.style.colorScheme = 'light';
      await Promise.resolve();
    });
    expect(frame.style.backgroundColor).toBe('rgb(245, 245, 245)');
    expect(post).toHaveBeenCalledWith({ type: 'cindy:sandbox-color-scheme', scheme: 'light' }, 'cindy-mcp-app://view-1');
    expect(container.querySelector('iframe')).toBe(frame);
    expect(setSrc).not.toHaveBeenCalled();

    container.style.backgroundColor = 'rgb(240, 236, 228)';
    await act(async () => {
      document.documentElement.dataset.theme = 'warm-light';
      await Promise.resolve();
    });
    expect(frame.style.backgroundColor).toBe('rgb(240, 236, 228)');

    container.style.backgroundColor = 'rgb(220, 220, 220)';
    await act(async () => applyPluginUiRegions({ ...allPluginUiRegions, sidebar: false }));
    expect(frame.style.backgroundColor).toBe('rgb(220, 220, 220)');
    await act(async () => applyPluginUiRegions(allPluginUiRegions));

    const readsBefore = computedStyle.mock.calls.filter(([element]) => element === container).length;
    await act(async () => changed.current());
    const readsAfter = computedStyle.mock.calls.filter(([element]) => element === container).length;
    expect(readsAfter).toBe(readsBefore);
  } finally {
    document.documentElement.style.colorScheme = previousScheme;
    delete document.documentElement.dataset.theme;
    await act(async () => root.unmount());
    container.remove();
  }
});

it('keeps the iframe transparent over wallpaper, translucent and image backgrounds', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div');
  document.body.appendChild(container);
  document.body.style.backgroundColor = 'rgb(250, 250, 250)';
  document.documentElement.dataset.wallpaperActive = 'true';
  const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="backdrop-wallpaper" clientId="backdrop-card" title="App" />));
    container.querySelector('dialog')!.style.backgroundColor = 'transparent';
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const frame = container.querySelector('iframe')!;
    expect(frame.style.backgroundColor).toBe('transparent');

    await act(async () => {
      delete document.documentElement.dataset.wallpaperActive;
      await Promise.resolve();
    });
    expect(frame.style.backgroundColor).toBe('rgb(250, 250, 250)');

    container.style.backgroundColor = 'rgba(0, 0, 0, 0.5)';
    await act(async () => { document.documentElement.dataset.theme = 'translucent'; await Promise.resolve(); });
    expect(frame.style.backgroundColor).toBe('transparent');

    container.style.backgroundColor = 'transparent';
    container.style.backgroundImage = 'url(wallpaper.png)';
    await act(async () => { document.documentElement.dataset.theme = 'image'; await Promise.resolve(); });
    expect(frame.style.backgroundColor).toBe('transparent');
  } finally {
    delete document.documentElement.dataset.wallpaperActive;
    delete document.documentElement.dataset.theme;
    document.body.style.backgroundColor = '';
    await act(async () => root.unmount());
    container.remove();
  }
});

it('does not walk backdrop ancestors for unrelated DOM changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  let dialog: Element | undefined;
  let dialogParentReads = 0;
  const parentPrototype = Object.getOwnPropertyDescriptor(Element.prototype, 'parentElement')?.get
    ? Element.prototype : Node.prototype;
  const parentGetter = Object.getOwnPropertyDescriptor(parentPrototype, 'parentElement')!.get!;
  Object.defineProperty(parentPrototype, 'parentElement', {
    configurable: true,
    get() {
      if (this === dialog) dialogParentReads++;
      return parentGetter.call(this);
    },
  });
  try {
    await act(async () => root.render(<McpAppCard sessionId="backdrop-unrelated" clientId="backdrop-card" title="App" />));
    dialog = container.querySelector('dialog')!;
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    dialogParentReads = 0;
    const unrelated = document.createElement('div');
    document.body.appendChild(unrelated);
    await act(async () => { await Promise.resolve(); });
    expect(dialogParentReads).toBe(0);
    unrelated.remove();
  } finally {
    Object.defineProperty(parentPrototype, 'parentElement', { configurable: true, get: parentGetter });
    await act(async () => root.unmount());
    container.remove();
  }
});

let previousTestOwner: ReturnType<typeof getDataOwnerGeneration>;
beforeEach(() => {
  previousTestOwner = getDataOwnerGeneration();
  vi.stubGlobal('crypto', webcrypto);
  vi.spyOn(webcrypto.subtle, 'digest').mockImplementation((...args) => {
    const pending = digest(...args);
    pendingDigests.push(pending);
    return pending;
  });
});
afterEach(async () => {
  await Promise.all(pendingDigests);
  pendingDigests.length = 0;
  setDataOwnerGeneration(previousTestOwner.dataOwnerId, previousTestOwner.generation);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  state.realController = false;
  state.beforeRealControllerInvoke = undefined;
  state.controllers = [];
  state.intersections.clear();
  state.deviceId = undefined;
  state.openError = undefined;
  state.openDeferred = undefined;
  state.originListeners.clear();
  state.windowHiddenListeners.clear();
  delete (window as Window & { __xdtHiddenAnimationGateLastHidden?: boolean }).__xdtHiddenAnimationGateLastHidden;
});

it('treats a hidden main window as offscreen for local and remote cards, then rebuilds on restore', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('electronAPI', {
    onWindowHiddenChange: (callback: (hidden: boolean) => void) => {
      state.windowHiddenListeners.add(callback);
      return () => state.windowHiddenListeners.delete(callback);
    },
  });
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {} observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const hiddenWindow = window as Window & { __xdtHiddenAnimationGateLastHidden?: boolean };
  hiddenWindow.__xdtHiddenAnimationGateLastHidden = true;
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  state.deviceId = 'remote-device';
  try {
    await act(async () => root.render(<><McpAppCard sessionId={null} clientId="local-card" title="Local" />
      <McpAppCard sessionId="hidden-task" clientId="remote-card" title="Remote" /></>));
    const callbacks = [...state.intersections.values()];
    await act(async () => callbacks.forEach(callback => callback([{ isIntersecting: true }])));
    expect(state.controllers).toHaveLength(0);
    await act(async () => state.windowHiddenListeners.forEach(callback => callback(false)));
    expect(state.controllers).toHaveLength(2);
    const firstControllers = [...state.controllers];
    await act(async () => state.windowHiddenListeners.forEach(callback => callback(true)));
    expect(firstControllers.every(controller => controller.close.mock.calls.length === 1)).toBe(true);
    expect(container.querySelectorAll('iframe')).toHaveLength(0);
    await act(async () => state.windowHiddenListeners.forEach(callback => callback(false)));
    expect(state.controllers).toHaveLength(4);
    expect(container.querySelectorAll('iframe')).toHaveLength(2);
  } finally { hiddenWindow.__xdtHiddenAnimationGateLastHidden = undefined; await act(async () => root.unmount()); container.remove(); }
});

it.each([false, true].flatMap(retentionV2 => ([
  { surface: 'card', evicted: false },
  { surface: 'resource', evicted: false },
  { surface: 'resource', evicted: true },
  { surface: 'session', evicted: false },
] as const).map(test => ({ ...test, retentionV2 }))))('mounts on first show and closes only for the hidden-view budget (v2=$retentionV2, surface=$surface, evicted=$evicted)', async ({ retentionV2, surface, evicted }) => {
  vi.useFakeTimers(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  const releases: Array<(release: boolean) => void> = [];
  const mcpApps = vi.fn((_session: string, input: { op: string }) => input.op === 'wait-for-retention-release'
    ? new Promise<boolean>(resolve => releases.push(resolve)) : Promise.resolve({}));
  vi.stubGlobal('electronAPI', {
    mcpAppRetentionV2: retentionV2,
    maker: { mcpApps },
    onWindowHiddenChange: (callback: (hidden: boolean) => void) => {
      state.windowHiddenListeners.add(callback);
      return () => state.windowHiddenListeners.delete(callback);
    },
  });
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {} observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  const setHidden = (hidden: boolean) => act(async () => state.windowHiddenListeners.forEach(callback => callback(hidden)));
  const hiddenWindow = window as Window & { __xdtHiddenAnimationGateLastHidden?: boolean };
  hiddenWindow.__xdtHiddenAnimationGateLastHidden = true;
  try {
    const source = surface === 'session' ? 'session' : surface === 'resource' ? { instanceId: 'plugin', viewId: 'named' } : undefined;
    await act(async () => root.render(<McpAppCard title="Plugin" sessionId="task" clientId="card"
      plugin={{ name: 'Plugin' }} source={source} />));
    const observe = [...state.intersections.values()][0];
    await act(async () => observe([{ isIntersecting: true }]));
    expect(state.controllers).toHaveLength(0);
    await setHidden(false);
    expect(state.controllers).toHaveLength(1);
    const controller = state.controllers[0];
    await act(async () => {
      controller.message({ method: 'ui/notifications/initialized' });
      controller.message({ method: 'ui/notifications/sandbox-result-delivered' });
      controller.message({ method: 'ui/notifications/size-changed', params: { height: 420 } });
    });
    const frame = container.querySelector('iframe')!;
    const post = vi.spyOn(frame.contentWindow!, 'postMessage');
    controller.close.mockImplementationOnce(() => controller.invoke('task', {
      op: 'teardown', viewId: 'view-1', alreadyNotified: false,
    }));
    expect(frame.style.opacity).toBe('1');
    const interaction = (origin: string) => window.dispatchEvent(new MessageEvent('message', {
      origin, source: frame.contentWindow, data: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-interaction' },
    }));
    const interactedAt = Date.now();
    await act(async () => { interaction('cindy-mcp-app://view-1'); });
    await act(() => vi.advanceTimersByTimeAsync(1));
    await act(async () => { interaction('cindy-mcp-app://view-1-view'); });
    await setHidden(true);
    expect(controller.suspend).toHaveBeenCalledExactlyOnceWith(true);
    expect(mcpApps).toHaveBeenCalledWith('task', {
      op: 'wait-for-retention-release', viewId: 'view-1', offscreenSince: interactedAt + 1,
      lastInteractionAt: interactedAt, windowHidden: true,
    });
    await act(async () => observe([{ isIntersecting: false }]));
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    await setHidden(false);
    expect(container.querySelector('iframe')).toBe(frame);
    expect(controller.close).not.toHaveBeenCalled();
    await setHidden(true);
    const timeout = surface === 'card' ? 30_000 : 60_000;
    if (evicted) {
      await act(async () => releases.at(-1)!(true));
    } else {
      await act(() => vi.advanceTimersByTimeAsync(timeout - 1));
      expect(controller.close).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalledWith({ type: 'cindy:sandbox-close-retained' }, expect.any(String));
      await act(() => vi.advanceTimersByTimeAsync(1));
    }
    expect(controller.close).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledWith({ type: 'cindy:sandbox-close-retained' }, 'cindy-mcp-app://view-1');
    expect(mcpApps).toHaveBeenCalledWith('task', {
      op: 'teardown', viewId: 'view-1', alreadyNotified: false, retentionRelease: true,
    });
    await setHidden(false);
    expect(state.controllers).toHaveLength(2);
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it('keeps a reconnecting iframe inert until initialization, result, and size are ready', async () => {
  vi.useFakeTimers(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {} observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="reveal-task" clientId="reveal-card" title="App" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const controller = state.controllers[0]; const frame = container.querySelector('iframe')!;
    expect(container.querySelector('[data-testid="spinner"]')).toBeNull();
    expect(frame.style.opacity).toBe('0'); expect(frame.style.pointerEvents).toBe('none');
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    await act(async () => controller.message({ method: 'ui/notifications/initialized' }));
    await act(async () => controller.message({ method: 'ui/notifications/sandbox-result-delivered' }));
    await act(() => vi.advanceTimersByTimeAsync(149));
    expect(frame.style.opacity).toBe('0');
    await act(async () => controller.message({ method: 'ui/notifications/size-changed', params: { height: 420 } }));
    expect(frame.style.opacity).toBe('1'); expect(frame.style.pointerEvents).toBe('auto');
    expect(container.querySelector('[data-testid="spinner"]')).toBeNull();
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it('shows delayed loading feedback for a slow open without flashing on a fast one', async () => {
  vi.useFakeTimers(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {} observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  let resolveOpen!: (document: { viewId: string; prefersBorder: boolean }) => void;
  state.openDeferred = new Promise(resolve => { resolveOpen = resolve; });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="loading-task" clientId="loading-card" title="App" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    await act(() => vi.advanceTimersByTimeAsync(399));
    expect(container.querySelector('[data-testid="spinner"]')).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(container.querySelector('[data-testid="spinner"]')).not.toBeNull();
    resolveOpen({ viewId: 'delayed-view', prefersBorder: true });
    await act(async () => { await Promise.resolve(); });
    const controller = state.controllers[0];
    await act(async () => controller.message({ method: 'ui/notifications/initialized' }));
    await act(async () => controller.message({ method: 'ui/notifications/sandbox-result-delivered' }));
    await act(async () => controller.message({ method: 'ui/notifications/size-changed', params: { height: 400 } }));
    expect(container.querySelector('[data-testid="spinner"]')).toBeNull();
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it('removes delayed loading feedback when the open fails', async () => {
  vi.useFakeTimers(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {} observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="error-loading-task" clientId="error-loading-card" title="App" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(container.querySelector('[data-testid="spinner"]')).not.toBeNull();
    await act(async () => state.controllers[0].fail(new Error('MCP_APP_FAILED')));
    expect(container.querySelector('[data-testid="spinner"]')).toBeNull();
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it('waits for a size change after result delivery instead of revealing on an earlier size', async () => {
  vi.useFakeTimers(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {} observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="ordered-task" clientId="ordered-card" title="App" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const controller = state.controllers[0]; const frame = container.querySelector('iframe')!;
    await act(async () => controller.message({ method: 'ui/notifications/initialized' }));
    await act(async () => controller.message({ method: 'ui/notifications/size-changed', params: { height: 360 } }));
    await act(async () => controller.message({ method: 'ui/notifications/sandbox-result-delivered' }));
    expect(frame.style.opacity).toBe('0'); expect(frame.style.pointerEvents).toBe('none');
    await act(async () => controller.message({ method: 'ui/notifications/size-changed', params: { height: 380 } }));
    expect(frame.style.opacity).toBe('1'); expect(frame.style.pointerEvents).toBe('auto');
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it('reveals static pages quickly and enforces the total reveal deadline', async () => {
  vi.useFakeTimers(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {} observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="static-task" clientId="static-card" title="Static" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const frame = container.querySelector('iframe')!;
    await act(async () => frame.dispatchEvent(new Event('load')));
    await act(() => vi.advanceTimersByTimeAsync(150));
    expect(frame.style.opacity).toBe('1');
    await act(async () => root.render(<McpAppCard sessionId="deadline-task" clientId="deadline-card" title="Deadline" />));
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(container.querySelector('iframe')!.style.opacity).toBe('1');
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it.each([
  { scenario: 'reopens silently after the first loss', outcome: 'reopened', fullscreen: false },
  { scenario: 'notifies once when a second loss stops recovery', outcome: 'second-loss', fullscreen: false },
  { scenario: 'notifies once when release cannot be confirmed', outcome: 'release-failed', fullscreen: false },
  { scenario: 'keeps fullscreen and its exit control after the first reopen', outcome: 'reopened', fullscreen: true },
  { scenario: 'leaves fullscreen and restores focus when recovery stops', outcome: 'second-loss', fullscreen: true },
])('$scenario', async ({ outcome, fullscreen }) => {
  state.realController = true;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  let finishRelease!: () => void;
  const releasing = new Promise<void>(resolve => { finishRelease = resolve; });
  let opened = 0;
  const invoke = vi.fn(async (_session: string, input: { op: string; viewId?: string }) => {
    if (input.op === 'open') return { viewId: `resource-${++opened}`, transport: 'sandbox', prefersBorder: true };
    if (input.op === 'teardown' && input.viewId === 'resource-1') {
      await releasing;
      if (outcome === 'release-failed') throw new Error('Connection lost');
    }
    return {};
  });
  vi.stubGlobal('electronAPI', { maker: { mcpApps: invoke } });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const onUnavailable = vi.fn();
  const show = (isIntersecting: boolean) => [...state.intersections.values()][0]([{ isIntersecting }]);
  const loss = (source: MessageEventSource | null, origin: string) => window.dispatchEvent(new MessageEvent('message', {
    source, origin, data: {
      jsonrpc: '2.0', method: 'ui/notifications/sandbox-failed', params: { code: 'MCP_APP_RESOURCE_NAVIGATION_FAILED' },
    },
  }));
  try {
    await act(async () => root.render(<><button>Opener</button>
      <McpAppCard sessionId="task" clientId="card" title="Page" onUnavailable={onUnavailable} /></>));
    await act(async () => show(true));
    const firstFrame = container.querySelector('iframe')!;
    const oldSource = firstFrame.contentWindow;
    const dialog = container.querySelector('dialog')!;
    const opener = container.querySelector('button')!;
    const close = vi.fn(() => dialog.removeAttribute('open'));
    if (fullscreen) {
      opener.focus();
      Object.defineProperties(dialog, { close: { value: close }, showModal: { value: () => dialog.setAttribute('open', '') } });
      await act(async () => window.dispatchEvent(new MessageEvent('message', {
        source: oldSource, origin: 'cindy-mcp-app://resource-1', data: {
          jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { displayMode: 'fullscreen' },
        },
      })));
      expect(dialog.getAttribute('aria-modal')).toBe('true');
    }
    await act(async () => loss(oldSource, 'null'));
    expect(invoke.mock.calls.map(([, input]) => input.op)).toEqual(['open']);
    await act(async () => loss(oldSource, 'cindy-mcp-app://resource-1'));
    expect(invoke.mock.calls.map(([, input]) => input.op)).toEqual(['open', 'teardown']);
    expect(invoke).toHaveBeenLastCalledWith('task', { op: 'teardown', viewId: 'resource-1', alreadyNotified: true });
    expect(opened).toBe(1);
    expect(onUnavailable).not.toHaveBeenCalled();
    await act(async () => finishRelease());
    if (outcome === 'release-failed') {
      expect(opened).toBe(1);
      expect(container.querySelector('iframe')).toBeNull();
      expect(onUnavailable).toHaveBeenCalledOnce();
      return;
    }
    const nextFrame = container.querySelector('iframe')!;
    expect(nextFrame).not.toBe(firstFrame);
    expect(opened).toBe(2);
    expect(onUnavailable).not.toHaveBeenCalled();
    if (outcome === 'reopened') {
      if (fullscreen) {
        expect(dialog.getAttribute('aria-modal')).toBe('true');
        expect(invoke).toHaveBeenCalledWith('task', { op: 'display-mode', viewId: 'resource-2', mode: 'fullscreen' });
        const exit = dialog.querySelector<HTMLButtonElement>('[data-exit-fullscreen]');
        expect(exit?.disabled).toBe(false);
        await act(async () => exit!.click());
        expect(dialog.getAttribute('role')).toBe('region');
        expect(document.activeElement).toBe(opener);
      }
      return;
    }
    if (fullscreen) {
      await act(async () => window.dispatchEvent(new MessageEvent('message', {
        source: nextFrame.contentWindow, origin: 'cindy-mcp-app://resource-2', data: {
          jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { displayMode: 'fullscreen' },
        },
      })));
      expect(dialog.getAttribute('aria-modal')).toBe('true');
      expect(dialog.querySelector<HTMLButtonElement>('[data-exit-fullscreen]')?.disabled).toBe(false);
      close.mockClear();
    }
    await act(async () => loss(oldSource, 'cindy-mcp-app://resource-1'));
    expect(container.querySelector('iframe')).toBe(nextFrame);
    await act(async () => loss(nextFrame.contentWindow, 'cindy-mcp-app://resource-2'));
    expect(invoke).toHaveBeenLastCalledWith('task', { op: 'teardown', viewId: 'resource-2', alreadyNotified: true });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('mcpApps.loadFailed');
    expect(container.querySelector('iframe')).toBeNull();
    expect(onUnavailable).toHaveBeenCalledOnce();
    if (fullscreen) {
      expect(dialog.getAttribute('role')).toBe('region');
      expect(dialog.hasAttribute('aria-modal')).toBe(false);
      expect(close).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(opener);
    }
    await act(async () => show(false));
    await act(async () => show(true));
    expect(opened).toBe(2);
    const retry = [...container.querySelectorAll('button')].find(button => button.textContent === 'mcpApps.retry')!;
    await act(async () => retry.click());
    expect(opened).toBe(3);
    expect(onUnavailable).toHaveBeenCalledOnce();
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it.each([undefined, 'document-load'] as const)('uses the bound Session readiness mode %s', async (readyWhen) => {
  vi.useFakeTimers();
  state.realController = true;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('electronAPI', { maker: { mcpApps: vi.fn(async (_id, input) =>
    input.op === 'open-session' ? { viewId: 'session-view', transport: 'sandbox', prefersBorder: true, readyWhen } : {}) } });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const onPageReady = vi.fn();
  try {
    await act(async () => root.render(<McpAppCard sessionId="page-task" source="session"
      clientId="session-page" title="Page" onPageReady={onPageReady} />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const frame = container.querySelector('iframe')!;
    expect(frame).toBeTruthy();
    const send = (method: string) => window.dispatchEvent(new MessageEvent('message', {
      source: frame.contentWindow, origin: 'cindy-mcp-app://session-view', data: { jsonrpc: '2.0', method },
    }));
    await act(async () => {
      frame.dispatchEvent(new Event('load'));
      send('ui/notifications/sandbox-resource-loaded');
    });
    if (readyWhen) {
      expect(onPageReady).toHaveBeenLastCalledWith(true);
      expect(frame.style.opacity).toBe('1');
    } else {
      await act(() => vi.advanceTimersByTimeAsync(370));
      expect(frame.style.opacity).toBe('1');
      await act(async () => {
        send('ui/notifications/sandbox-handshake-started');
        send('ui/notifications/sandbox-failed');
      });
      expect(container.textContent).toContain('mcpApps.loadFailed');
      expect(onPageReady).not.toHaveBeenCalledWith(true);
    }
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it.each(['Disabled', 'Uninstalled'])('offers plugin management only when the page provider is %s', async (reason) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  state.openError = new Error('MCP_APP_PLUGIN_' + reason.toUpperCase());
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const onManagePlugin = vi.fn();
  const onPageReady = vi.fn();
  try {
    await act(async () => root.render(<McpAppCard sessionId="page-task" source="session" chrome="panel"
      clientId="session-page" title="Page" onPageReady={onPageReady} onManagePlugin={onManagePlugin} />));
    expect(container.textContent).not.toContain('mcpApps.sessionPluginDetails');
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('mcpApps.session' + reason);
    expect(container.querySelector('iframe')).toBeNull();
    expect(onPageReady).not.toHaveBeenCalledWith(true);
    const manage = [...container.querySelectorAll('button')].find(button => button.textContent === 'mcpApps.sessionPluginDetails');
    expect(manage).toBeDefined();
    await act(async () => manage!.click());
    expect(onManagePlugin).toHaveBeenCalledOnce();
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it('restores remembered heights and evicts the oldest cards at the cache limit', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
  vi.useFakeTimers(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {} observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  try {
    for (let index = 0; index <= 100; index++) {
      await act(async () => root.render(<McpAppCard sessionId="height-task" clientId={`height-${index}`} title="App" />));
      await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
      const controller = state.controllers.at(-1)!;
      await act(async () => controller.message({ method: 'ui/notifications/initialized' }));
      await act(async () => controller.message({ method: 'ui/notifications/sandbox-result-delivered' }));
      await act(async () => controller.message({ method: 'ui/notifications/size-changed', params: { height: 400 + index } }));
    }
    await act(async () => root.render(<McpAppCard sessionId="height-task" clientId="height-100" title="App" />));
    expect(container.querySelector('iframe')?.parentElement?.style.height).toBe('500px');
    await act(async () => root.render(<McpAppCard sessionId="height-task" clientId="height-0" title="App" />));
    expect(container.querySelector('iframe')?.parentElement?.style.height).toBe('320px');
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it('reopens the same sidebar section at its measured height in memory', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const height = () => container.querySelector<HTMLElement>('dialog > div:last-child')?.style.height;
  const section = (placement: string) => (
    <McpAppCard sessionId={null} clientId="demo:sidebar" title="Sidebar"
      chrome="panel" sizing="sidebar-section" composerPlacement={placement}
      source={{ instanceId: 'demo', viewId: 'sidebar' }} />
  );
  setDataOwnerGeneration('sidebar-owner');
  const persist = vi.spyOn(Storage.prototype, 'setItem');
  try {
    await act(async () => root.render(section('first')));
    expect(height()).toBe('48px');
    const dialog = container.querySelector('dialog')!;
    await act(async () => state.intersections.get(dialog)!([{ isIntersecting: true }]));
    const controller = state.controllers.at(-1)!;
    await act(async () => {
      controller.message({ method: 'ui/notifications/initialized' });
      controller.message({ method: 'ui/notifications/size-changed', params: { height: 132 } });
    });
    expect(height()).toBe('132px');
    await act(async () => root.render(null));
    await act(async () => root.render(section('first')));
    expect(height()).toBe('132px');
    await act(async () => root.render(section('other')));
    expect(height()).toBe('48px');
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(persist).not.toHaveBeenCalled();
    await act(async () => root.render(null));
    setDataOwnerGeneration('another-sidebar-owner');
    await act(async () => root.render(section('first')));
    expect(height()).toBe('48px');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    setDataOwnerGeneration(null);
  }
});

it.each([false, true].flatMap(retentionV2 => [false, true].map(reportInManualMode => ({ retentionV2, reportInManualMode }))))(
  'starts a fresh automatic sidebar measurement after a manual override (v2=$retentionV2, reports=$reportInManualMode)',
  async ({ retentionV2, reportInManualMode }) => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('electronAPI', { mcpAppRetentionV2: retentionV2, maker: { mcpApps: vi.fn(async () => ({})) } });
  setDataOwnerGeneration('sidebar-resize-owner', 1);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(360);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(360);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const viewport = createRef<HTMLDivElement>();
  const renderSidebar = (sidebarHeight?: number) => act(async () => {
    root.render(<McpAppCard sessionId={null} clientId="plugin:resizing" title="Sidebar"
      chrome="panel" sizing="sidebar-section" sidebarHeight={sidebarHeight} sidebarViewportRef={viewport}
      source={{ instanceId: 'plugin', viewId: 'resizing' }} />);
  });
  try {
    await renderSidebar();
    await act(async () => state.intersections.get(container.querySelector('dialog')!)!([{ isIntersecting: true }]));
    const controller = state.controllers.at(-1)!;
    const report = (height: number) => controller.message({ method: 'ui/notifications/size-changed', params: { height } });
    await act(async () => {
      controller.message({ method: 'ui/notifications/initialized' });
      for (const height of [210, 320, 215, 325, 220, 330, 225, 335]) report(height);
    });
    expect(viewport.current?.style.height).toBe('210px');

    for (const height of [280, 360, 280, 360, 280, 360, 280, 360]) {
      await renderSidebar(height);
      if (reportInManualMode) await act(async () => report(height));
      expect(viewport.current?.style.height).toBe(height + 'px');
    }

    await renderSidebar();
    expect(viewport.current?.style.height).toBe(reportInManualMode ? '360px' : '210px');
    await act(async () => report(192));
    expect(viewport.current?.style.height).toBe('192px');
    expect(state.controllers).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('stages plugin height reports during a sidebar preview, discards them on cancel, and keeps them on commit', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('electronAPI', { mcpAppRetentionV2: false, maker: { mcpApps: vi.fn(async () => ({})) } });
  setDataOwnerGeneration('sidebar-preview-owner', 1);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(360);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const viewport = createRef<HTMLDivElement>();
  const renderSidebar = (sidebarHeight?: number, preview = false, commitVersion = 0) => act(async () => {
    root.render(<McpAppCard sessionId={null} clientId="plugin:preview" title="Sidebar"
      chrome="panel" sizing="sidebar-section" sidebarHeight={sidebarHeight} sidebarHeightPreview={preview}
      sidebarHeightCommitVersion={commitVersion}
      sidebarViewportRef={viewport} source={{ instanceId: 'plugin', viewId: 'preview' }} />);
  });
  try {
    await renderSidebar();
    await act(async () => state.intersections.get(container.querySelector('dialog')!)!([{ isIntersecting: true }]));
    const controller = state.controllers.at(-1)!;
    const report = (height: number) => controller.message({ method: 'ui/notifications/size-changed', params: { height } });
    await act(async () => {
      controller.message({ method: 'ui/notifications/initialized' });
      controller.message({ method: 'ui/notifications/sandbox-result-delivered' });
      report(132);
    });
    expect(viewport.current?.style.height).toBe('132px');
    await renderSidebar(232, true);
    expect(viewport.current?.style.height).toBe('232px');
    await act(async () => report(232));
    await renderSidebar(undefined, false, 0);
    expect(viewport.current?.style.height).toBe('132px');
    await renderSidebar(232, true, 0);
    await act(async () => report(232));
    await renderSidebar(232, false, 1);
    expect(viewport.current?.style.height).toBe('232px');
    await renderSidebar(undefined, false, 1);
    expect(viewport.current?.style.height).toBe('232px');
    await act(async () => root.render(null));
    await renderSidebar(undefined, false, 1);
    expect(viewport.current?.style.height).toBe('232px');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    setDataOwnerGeneration(null);
    vi.useRealTimers();
  }
});

it('keeps a saved manual sidebar height and restores the plugin’s one-time measurement on reset', async () => {
  vi.useFakeTimers();
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(360);
  const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(280);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const viewportRef = createRef<HTMLDivElement>();
  const section = (sidebarHeight?: number) => (
    <McpAppCard sessionId={null} clientId="plugin:sidebar" title="Sidebar"
      chrome="panel" sizing="sidebar-section" composerPlacement="panel"
      sidebarHeight={sidebarHeight} sidebarViewportRef={viewportRef} source={{ instanceId: 'plugin', viewId: 'sidebar' }} />
  );
  const wrapper = () => container.querySelector<HTMLElement>('dialog > div:last-child')!;
  const dialog = () => container.querySelector<HTMLDialogElement>('dialog')!;
  try {
    await act(async () => root.render(section(280)));
    expect(viewportRef.current).toBe(wrapper());
    await act(async () => state.intersections.get(dialog())!([{ isIntersecting: true }]));
    const controller = state.controllers.at(-1)!;
    expect(controller.open).toHaveBeenCalledWith(expect.objectContaining({ containerDimensions: { width: 360, height: 280 } }), expect.any(Function));
    await act(async () => {
      controller.message({ method: 'ui/notifications/initialized' });
      controller.message({ method: 'ui/notifications/size-changed', params: { height: 132 } });
    });
    expect(wrapper().style.height).toBe('280px');
    expect(dialog().classList).toContain('h-full');
    expect(dialog().classList).toContain('flex-1');
    clientHeight.mockReturnValue(360);
    await act(async () => root.render(section(360)));
    expect(wrapper().style.height).toBe('360px');
    expect(controller.context).toHaveBeenLastCalledWith(expect.objectContaining({ containerDimensions: { width: 360, height: 360 } }));
    Object.defineProperties(dialog(), { close: { value: () => dialog().removeAttribute('open') }, showModal: { value: () => dialog().setAttribute('open', '') } });
    await act(async () => controller.message({ method: 'ui/notifications/host-context-changed', params: { displayMode: 'fullscreen' } }));
    expect(wrapper().classList).toContain('min-h-0');
    expect(wrapper().style.height).toBe('');
    expect(viewportRef.current).toBeNull();
    await act(async () => controller.message({ method: 'ui/notifications/host-context-changed', params: { displayMode: 'inline' } }));
    expect(viewportRef.current).toBe(wrapper());
    expect(wrapper().style.height).toBe('360px');
    await act(async () => root.render(section()));
    expect(wrapper().style.height).toBe('132px');
    expect(controller.context).toHaveBeenLastCalledWith(expect.objectContaining({ containerDimensions: { width: 360, maxHeight: 5000 } }));
    await act(async () => controller.message({ method: 'ui/notifications/size-changed', params: { height: 170 } }));
    expect(wrapper().style.height).toBe('170px');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  }
});

it('restores the measured height before opening a historical card in a fresh renderer at a matching width', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let width = 400;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width);
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container);
  const root = createRoot(container);
  const props = { sessionId: 'history', clientId: 'height', title: 'Page' };
  try {
    setDataOwnerGeneration('layout-account');
    await act(async () => root.render(<McpAppCard {...props} />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const page = state.controllers.at(-1)!;
    setDataOwnerGeneration('layout-account');
    await act(async () => {
      page.message({ method: 'ui/notifications/initialized' });
      page.message({ method: 'ui/notifications/sandbox-result-delivered' });
      page.message({ method: 'ui/notifications/size-changed', params: { height: 481 } });
      await vi.advanceTimersByTimeAsync(500);
    });
    await act(async () => root.render(null));
    // reset-modules: emulate a renderer restart while retaining the persisted profile cache.
    vi.resetModules();
    const { McpAppCard: FreshCard } = await import('../McpAppCard');
    const { setDataOwnerGeneration: signIn } = await import('@/contexts/dataOwnerGeneration');
    signIn('layout-account');
    width += 16;
    await act(async () => root.render(<FreshCard {...props} />));
    expect(container.querySelector('[style*="height: 481px"]')).not.toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
    await act(async () => root.render(null));
    width++;
    await act(async () => root.render(<FreshCard {...props} />));
    expect(container.querySelector('[style*="height: 320px"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount()); container.remove(); setDataOwnerGeneration(null);
  }
});

it('restores a page of historical cards at the settled message width before writing their heights', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 920, 800));
  const heightsDuringSecondRead: string[] = [];
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    const session = this.closest<HTMLElement>('[data-session]');
    if (this.parentElement?.getAttribute('aria-label') === 'B') {
      const first = session?.querySelector<HTMLElement>('dialog[aria-label="A"] > div:last-child');
      if (first) heightsDuringSecondRead.push(first.style.height);
    }
    const width = session?.style.getPropertyValue('--cindy-message-width');
    return width ? parseFloat(width) - 2 : 906;
  });
  function Session() {
    const { containerRef, messageWidth } = useProportionalWidth(914);
    return <div ref={containerRef} data-session=""><div style={{ maxWidth: messageWidth }}>
      <McpAppCard sessionId="task" clientId="a" title="A" />
      <McpAppCard sessionId="task" clientId="b" title="B" />
    </div></div>;
  }
  const account = 'width-on-reopen';
  const key = 'cindy.mcpAppHeights.v1.' + account;
  localStorage.setItem(key, JSON.stringify([
    [JSON.stringify([null, 'task', 'a']), 818, 446],
    [JSON.stringify([null, 'task', 'b']), 912, 476],
  ]));
  setDataOwnerGeneration(account);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Session />));
    expect(heightsDuringSecondRead).toContain('320px');
    expect(heightsDuringSecondRead).not.toContain('446px');
    const mounts = [...container.querySelectorAll<HTMLElement>('dialog > div:last-child')];
    expect(mounts.map(mount => mount.style.height)).toEqual(['446px', '320px']);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    setDataOwnerGeneration(null);
    localStorage.removeItem(key);
  }
});

it.each([false, true])('keeps a tall restored card through a slow initial render (repeated report: %s)', async repeated => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(914);
  vi.useFakeTimers(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {} observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="height-reconnect-task" clientId="height-reconnect-card" title="App" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const first = state.controllers[0];
    await act(async () => first.message({ method: 'ui/notifications/initialized' }));
    await act(async () => first.message({ method: 'ui/notifications/sandbox-result-delivered' }));
    await act(async () => first.message({ method: 'ui/notifications/size-changed', params: { height: 1015 } }));
    expect(container.querySelector('iframe')?.parentElement?.style.height).toBe('1015px');
    await act(async () => root.render(null));
    state.intersections.clear();
    await act(async () => root.render(<McpAppCard sessionId="height-reconnect-task" clientId="height-reconnect-card" title="App" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const second = state.controllers[1];
    const frameRoot = container.querySelector('iframe')!.parentElement!;
    expect(frameRoot.style.height).toBe('1015px');
    await act(async () => second.message({ method: 'ui/notifications/initialized' }));
    await act(async () => second.message({ method: 'ui/notifications/size-changed', params: { height: 55 } }));
    expect(frameRoot.style.height).toBe('1015px');
    await act(async () => second.message({ method: 'ui/notifications/sandbox-result-delivered' }));
    await act(() => vi.advanceTimersByTimeAsync(150));
    expect(frameRoot.style.height).toBe('1015px');
    if (repeated) await act(async () => second.message({ method: 'ui/notifications/size-changed', params: { height: 55 } }));
    await act(() => vi.advanceTimersByTimeAsync(1_400));
    expect(frameRoot.style.height).toBe('1015px');
    expect(desktopMcpAppHeights.get(JSON.stringify([null, 'height-reconnect-task', 'height-reconnect-card']), 914)).toBe(1015);
    await act(async () => second.message({ method: 'ui/notifications/size-changed', params: { height: 1015 } }));
    expect(frameRoot.style.height).toBe('1015px');
    await act(async () => second.message({ method: 'ui/notifications/size-changed', params: { height: 280 } }));
    expect(frameRoot.style.height).toBe('280px');
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it.each(['unchanged', 'short', 'silent', 'unmount', 'hung'])('waits for a slow initial tool then settles the %s page', async outcome => {
  let width = 912;
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => width);
  vi.useFakeTimers(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {} observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  const key = JSON.stringify([null, 'slow-task', outcome]);
  desktopMcpAppHeights.remember(key, 914, 1041);
  try {
    await act(async () => root.render(<McpAppCard sessionId="slow-task" clientId={outcome} title="App" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const page = state.controllers[0], frame = container.querySelector('iframe')!, mount = frame.parentElement!;
    const size = (height: number) => page.message({ method: 'ui/notifications/size-changed', params: { height } });
    const activity = (active: boolean, origin = 'cindy-mcp-app://view-1') => window.dispatchEvent(new MessageEvent('message', {
      source: frame.contentWindow, origin,
      data: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-initial-tool-active', params: { active } },
    }));
    width = 914;
    await act(async () => {
      page.message({ method: 'ui/notifications/initialized' });
      size(2);
      page.message({ method: 'ui/notifications/sandbox-result-delivered' });
      activity(true);
      activity(false, 'cindy-mcp-app://view-1-view');
    });
    await act(() => vi.advanceTimersByTimeAsync(2_100));
    if (outcome === 'short') await act(async () => size(55));
    await act(() => vi.advanceTimersByTimeAsync(1_700));
    expect(mount.style.height).toBe('1041px');
    expect(desktopMcpAppHeights.get(key, width)).toBe(1041);
    if (outcome === 'unmount') {
      await act(async () => root.render(null));
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(desktopMcpAppHeights.get(key, width)).toBe(1041);
      return;
    }
    if (outcome === 'hung') {
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(mount.style.height).toBe('80px');
      return;
    }
    await act(async () => activity(false));
    expect(mount.style.height).toBe('1041px');
    const expected = outcome === 'unchanged' ? 1041 : outcome === 'short' ? 195 : 80;
    if (outcome !== 'silent') await act(async () => size(expected));
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(mount.style.height).toBe(expected + 'px');
    expect(desktopMcpAppHeights.get(key, width)).toBe(expected);
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it('applies a pending height after reveal when no post-result size arrives', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
  vi.useFakeTimers(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {} observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="height-first-render-task" clientId="height-first-render-card" title="App" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const controller = state.controllers[0];
    const frame = container.querySelector('iframe')!;
    const frameRoot = frame.parentElement!;
    await act(async () => controller.message({ method: 'ui/notifications/initialized' }));
    await act(async () => controller.message({ method: 'ui/notifications/size-changed', params: { height: 420 } }));
    expect(frameRoot.style.height).toBe('320px');
    await act(async () => controller.message({ method: 'ui/notifications/sandbox-result-delivered' }));
    await act(() => vi.advanceTimersByTimeAsync(150));
    expect(frameRoot.style.height).toBe('320px');
    await act(() => vi.advanceTimersByTimeAsync(499));
    expect(frameRoot.style.height).toBe('320px');
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(frameRoot.style.height).toBe('420px');
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it('accepts a shorter initial page by a fixed deadline and restores it on reopening', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
  vi.useFakeTimers(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {} observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="height-post-result-task" clientId="height-post-result-card" title="App" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const first = state.controllers[0];
    await act(async () => first.message({ method: 'ui/notifications/initialized' }));
    await act(async () => first.message({ method: 'ui/notifications/sandbox-result-delivered' }));
    await act(async () => first.message({ method: 'ui/notifications/size-changed', params: { height: 331 } }));
    await act(async () => root.render(null));
    state.intersections.clear();
    await act(async () => root.render(<McpAppCard sessionId="height-post-result-task" clientId="height-post-result-card" title="App" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const second = state.controllers[1]; const frameRoot = container.querySelector('iframe')!.parentElement!;
    await act(async () => second.message({ method: 'ui/notifications/initialized' }));
    await act(async () => second.message({ method: 'ui/notifications/size-changed', params: { height: 320 } }));
    expect(frameRoot.style.height).toBe('331px');
    await act(async () => second.message({ method: 'ui/notifications/sandbox-result-delivered' }));
    await act(async () => second.message({ method: 'ui/notifications/size-changed', params: { height: 280 } }));
    expect(frameRoot.style.height).toBe('331px');
    await act(() => vi.advanceTimersByTimeAsync(1_900));
    await act(async () => second.message({ method: 'ui/notifications/size-changed', params: { height: 280 } }));
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(frameRoot.style.height).toBe('280px');
    await act(async () => root.render(null));
    await act(async () => root.render(<McpAppCard sessionId="height-post-result-task" clientId="height-post-result-card" title="App" />));
    expect(container.querySelector('[style*="height: 280px"]')).not.toBeNull();
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it('applies initialized sizes immediately when no result is required', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {} observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId={null} clientId="height-no-result-card" title="App" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const controller = state.controllers[0]; const frameRoot = container.querySelector('iframe')!.parentElement!;
    await act(async () => controller.message({ method: 'ui/notifications/initialized' }));
    await act(async () => controller.message({ method: 'ui/notifications/size-changed', params: { height: 410 } }));
    expect(frameRoot.style.height).toBe('410px');
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it.each(['unmount', 'failure-retry', 'disconnected', 'rejected-move', 'no-move-api'])(
  'finishes bounded View cleanup after %s', async (scenario) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
      observe(element: Element) { state.intersections.set(element, this.callback); }
      disconnect() {}
    });
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');
    const move = vi.fn((node: Node, child: Node | null) => {
      if (!node.isConnected || scenario === 'rejected-move')
        throw new DOMException('Atomic move requires a connected node', 'HierarchyRequestError');
      document.body.insertBefore(node, child);
    });
    Object.defineProperty(document.body, 'moveBefore', {
      configurable: true, value: scenario === 'no-move-api' ? undefined : move,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let finish!: () => void;
    const closed = new Promise<void>((resolve) => { finish = resolve; });
    try {
      await act(async () => root.render(<article><div>
        <McpAppCard sessionId="task" clientId="card" title="App" fallbackText="Saved result" />
      </div></article>));
      await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
      const controller = state.controllers[0];
      controller.close.mockReturnValue(closed);
      const receive = added.mock.calls.find(([type]) => type === 'message')![1];
      const frame = container.querySelector('iframe')!;
      if (scenario === 'unmount') {
        await act(async () => {
          controller.message({ method: 'ui/notifications/initialized' });
          controller.message({ method: 'ui/notifications/sandbox-result-delivered' });
          controller.message({ method: 'ui/notifications/size-changed', params: { height: 294 } });
        });
        expect(frame.style.opacity).toBe('1');
        vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(32, 64, 640, 294));
      }
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin allow-forms');
      if (scenario === 'disconnected') frame.remove();
      if (scenario === 'failure-retry') {
        await act(async () => controller.fail(new Error('MCP_APP_FAILED')));
        expect(container.querySelector('[role="alert"]')).not.toBeNull();
        expect(container.textContent).toContain('Saved result');
        expect(frame.isConnected).toBe(true);
        await act(async () => container.querySelector('button')!.click());
        expect(state.controllers).toHaveLength(2);
        expect(container.querySelector('iframe')).not.toBe(frame);
        expect(container.querySelector('[role="alert"]')).toBeNull();
      } else {
        await act(async () => root.render(null));
      }
      expect(controller.close).toHaveBeenCalledOnce();
      expect(removed).not.toHaveBeenCalledWith('message', receive);
      if (scenario === 'unmount' || scenario === 'failure-retry') {
        expect(frame.parentElement).toBe(document.body);
        expect(frame.isConnected).toBe(true);
      }
      if (scenario === 'unmount') {
        const style = getComputedStyle(frame);
        expect([style.width, style.height]).toEqual(['640px', '294px']);
        expect(style.opacity).toBe('0');
        expect(frame.inert).toBe(true);
      }
      if (scenario === 'disconnected') expect(move).not.toHaveBeenCalled();
      await act(async () => { finish(); await closed; });
      expect(frame.isConnected).toBe(false);
      expect(removed).toHaveBeenCalledWith('message', receive);
      if (scenario === 'failure-retry') {
        expect(container.querySelector('iframe')?.isConnected).toBe(true);
        expect(state.controllers[1].close).not.toHaveBeenCalled();
      }
    } finally {
      finish();
      await act(async () => root.unmount());
      container.remove();
      Reflect.deleteProperty(document.body, 'moveBefore');
    }
  },
);

function realRetentionCard(
  retentionV2: boolean,
  deliverVisibility: (input: { op: string }) => Promise<unknown> = async () => ({}),
  teardown: () => Promise<unknown> = async () => ({}),
  strict = false,
) {
  state.realController = true;
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    private element: Element | undefined;
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { this.element = element; state.intersections.set(element, this.callback); }
    disconnect() { if (this.element) state.intersections.delete(this.element); }
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  let openCount = 0;
  const mcpApps = vi.fn((_session: string, input: { op: string; viewId?: string; retentionRelease?: boolean }) => {
    if (input.op === 'open') return Promise.resolve({ viewId: `retention-view-${++openCount}`, transport: 'sandbox', prefersBorder: true });
    if (input.op === 'wait-for-retention-release') return new Promise(() => {});
    if (input.op === 'suspend' || input.op === 'resume') return deliverVisibility(input);
    if (input.op === 'teardown') return teardown();
    return Promise.resolve({});
  });
  vi.stubGlobal('electronAPI', {
    mcpAppRetentionV2: retentionV2, maker: { mcpApps },
    onWindowHiddenChange: (listener: (hidden: boolean) => void) => {
      state.windowHiddenListeners.add(listener);
      return () => state.windowHiddenListeners.delete(listener);
    },
  });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const intersect = (isIntersecting: boolean) => act(async () => {
    [...state.intersections.values()].at(-1)?.([{ isIntersecting }]);
  });
  const send = (frame: HTMLIFrameElement, method: string, params: Record<string, unknown>) => {
    const origin = `cindy-mcp-app://${new URL(frame.src).host}`;
    window.dispatchEvent(new MessageEvent('message', {
      origin, source: frame.contentWindow,
      data: { jsonrpc: '2.0', method: `ui/notifications/${method}`, params },
    }));
  };
  const ready = async (view: number) => {
    const frame = container.querySelector('iframe');
    expect(frame).not.toBeNull();
    expect(new URL(frame!.src)).toMatchObject({
      protocol: 'cindy-mcp-app:', host: `retention-view-${view}`, pathname: '/sandbox',
    });
    await act(async () => {
      for (const method of ['initialized', 'sandbox-result-delivered', 'size-changed']) send(frame!, method, { height: 420 });
    });
    expect(frame!.style.opacity).toBe('1');
    return frame!;
  };
  const render = (title = 'Form', { sessionId = 'retention-task', key = 'card' } = {}) => act(async () => {
    const card = <McpAppCard key={key} sessionId={sessionId} clientId="form" title={title} plugin={{ name: 'Form' }} />;
    root.render(strict ? <StrictMode>{card}</StrictMode> : card);
  });
  return {
    container,
    render,
    renderNode: (node: ReactNode) => act(async () => root.render(node)),
    async open() {
      await render();
      await intersect(true);
      return ready(1);
    },
    intersect,
    ready,
    loseNavigation: (frame: HTMLIFrameElement) => act(async () => {
      send(frame, 'sandbox-failed', { code: 'MCP_APP_RESOURCE_NAVIGATION_FAILED' });
    }),
    opened: () => openCount,
    teardowns: () => mcpApps.mock.calls.flatMap(([, input]) => input.op === 'teardown' ? [input] : []),
    closed: () => mcpApps.mock.calls.flatMap(([, input]) => input.op === 'teardown' ? [input.viewId] : []),
    windowVisibility: (...hidden: boolean[]) => act(async () => {
      for (const value of hidden) state.windowHiddenListeners.forEach(listener => listener(value));
    }),
    operations: () => mcpApps.mock.calls.map(([, input]) => input.op),
    unmount: () => root.unmount(),
    remove: () => act(async () => root.render(null)),
    async dispose() { await act(async () => root.unmount()); container.remove(); },
  };
}

it.each([false, true])('does not send visibility changes for hide and restore in one commit (v2=%s)', async retentionV2 => {
  const card = realRetentionCard(retentionV2);
  try {
    const frame = await card.open();
    const post = vi.spyOn(frame.contentWindow!, 'postMessage');
    await card.windowVisibility(true, false);
    expect(card.operations()).not.toContain('suspend');
    expect(card.operations()).not.toContain('resume');
    expect(card.operations()).not.toContain('wait-for-retention-release');
    expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'cindy:sandbox-window-paused' }), expect.any(String));
    expect(card.container.querySelector('iframe')).toBe(frame);
  } finally { await card.dispose(); }
});

it.each([false, true].flatMap(retentionV2 => (['suspend', 'resume'] as const).map(op => ({ retentionV2, op }))))(
  'sends $op before teardown when the card unmounts in the next microtask (v2=$retentionV2)',
  async ({ retentionV2, op }) => {
    const card = realRetentionCard(retentionV2);
    state.beforeRealControllerInvoke = sent => {
      if (sent === op) queueMicrotask(card.unmount);
    };
    try {
      await card.open();
      if (op === 'resume') await card.windowVisibility(true);
      const before = card.operations().length;
      await card.windowVisibility(op === 'suspend');
      expect(card.operations().slice(before).filter(sent => sent === 'suspend' || sent === 'resume' || sent === 'teardown'))
        .toEqual([op, 'teardown']);
      expect(card.container.querySelector('iframe')).toBeNull();
    } finally { await card.dispose(); }
  },
);

it.each([false, true].flatMap(retentionV2 =>
  (['ordinary cleanup', 'new mount', 'owner generation', 'navigation loss', 'navigation loss after cleanup', 'resume failed', 'close finished', 'hidden activity'] as const)
    .map(ending => ({ retentionV2, ending })),
))('limits the late resume close handshake to the old shell ($ending, v2=$retentionV2)', async ({ retentionV2, ending }) => {
  const previousOwner = getDataOwnerGeneration();
  setDataOwnerGeneration('same-owner', 1);
  const resume = Promise.withResolvers<void>();
  const teardown = Promise.withResolvers<void>();
  const card = realRetentionCard(retentionV2, async ({ op }) => {
    if (op === 'resume') await resume.promise;
  }, () => teardown.promise);
  const moveBefore = vi.fn((node: Node, child: Node | null) => document.body.insertBefore(node, child));
  Object.defineProperty(document.body, 'moveBefore', { configurable: true, value: moveBefore });
  const close = { type: 'cindy:sandbox-close-retained' };
  const unpause = { type: 'cindy:sandbox-window-paused', paused: false };
  const origin = 'cindy-mcp-app://retention-view-1';
  try {
    const frame = await card.open();
    const oldWindow = frame.contentWindow!;
    vi.spyOn(frame, 'contentWindow', 'get').mockReturnValue(oldWindow);
    const post = vi.spyOn(oldWindow, 'postMessage');
    await card.windowVisibility(true);
    expect(post).toHaveBeenCalledWith({ ...unpause, paused: true }, origin);
    if (ending === 'hidden activity') {
      await act(async () => window.dispatchEvent(new MessageEvent('message', {
        origin, source: oldWindow,
        data: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-hidden-activity' },
      })));
      expect(card.operations()).not.toContain('resume');
    } else {
      await card.windowVisibility(false);
      expect(card.operations().filter(op => op === 'resume')).toHaveLength(1);
    }
    if (ending === 'navigation loss') await card.loseNavigation(frame);
    if (ending === 'owner generation') await act(async () => setDataOwnerGeneration('same-owner', 2));
    await card.remove();
    if (ending === 'new mount') {
      await card.render('Reopened view', { key: 'next-card' });
      await card.intersect(true);
    }
    if (ending === 'navigation loss after cleanup') await card.loseNavigation(frame);
    expect(card.closed()).toEqual(['retention-view-1']);
    expect(card.teardowns()[0]).not.toHaveProperty('retentionRelease');
    expect(frame.parentElement).toBe(document.body);
    expect(post).not.toHaveBeenCalledWith(close, origin);
    expect(post).not.toHaveBeenCalledWith(unpause, origin);
    const newFrame = ending === 'new mount' ? await card.ready(2) : undefined;
    const newPost = newFrame && vi.spyOn(newFrame.contentWindow!, 'postMessage');
    if (ending === 'close finished') {
      await act(async () => teardown.resolve());
      expect(frame.isConnected).toBe(false);
    }
    await act(async () => {
      if (ending === 'resume failed') resume.reject(new Error('IPC_TIMEOUT'));
      else resume.resolve();
    });
    const closeMessages = post.mock.calls.filter(([message]) => message?.type === close.type);
    expect(closeMessages).toEqual(ending === 'ordinary cleanup' || ending === 'new mount' ? [[close, origin]] : []);
    expect(post).not.toHaveBeenCalledWith(unpause, origin);
    if (newFrame) {
      expect(newFrame).not.toBe(frame);
      expect(card.container.querySelector('iframe')).toBe(newFrame);
      expect(newPost).not.toHaveBeenCalledWith(close, expect.any(String));
      expect(newPost).not.toHaveBeenCalledWith(unpause, expect.any(String));
    }
    await act(async () => teardown.resolve());
    expect(frame.isConnected).toBe(false);
  } finally {
    resume.resolve();
    teardown.resolve();
    await card.dispose();
    Reflect.deleteProperty(document.body, 'moveBefore');
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it.each([false, true].flatMap(retentionV2 =>
  (['microtask cleanup', 'hidden region', 'new suspension'] as const).map(order => ({ retentionV2, order })),
))('handles an acknowledged paused resume before $order (v2=$retentionV2)', async ({ retentionV2, order }) => {
  const resume = Promise.withResolvers<void>();
  const teardown = Promise.withResolvers<void>();
  const card = realRetentionCard(retentionV2, ({ op }) => op === 'resume' ? resume.promise : Promise.resolve(), () => teardown.promise);
  Object.defineProperty(document.body, 'moveBefore', { configurable: true, value: (node: Node) => document.body.appendChild(node) });
  const close = { type: 'cindy:sandbox-close-retained' };
  const unpause = { type: 'cindy:sandbox-window-paused', paused: false };
  const origin = 'cindy-mcp-app://retention-view-1';
  try {
    const frame = await card.open();
    const oldWindow = frame.contentWindow!;
    vi.spyOn(frame, 'contentWindow', 'get').mockReturnValue(oldWindow);
    const post = vi.spyOn(oldWindow, 'postMessage');
    await card.windowVisibility(true);
    expect(post).toHaveBeenCalledWith({ ...unpause, paused: true }, origin);
    await card.windowVisibility(false);
    expect(card.operations().filter(op => op === 'resume')).toEqual(['resume']);
    if (order === 'microtask cleanup') {
      await act(async () => {
        resume.resolve();
        queueMicrotask(card.unmount);
        await new Promise<void>(queueMicrotask);
      });
    } else if (order === 'hidden region') {
      await act(async () => {
        applyPluginUiRegions({ ...allPluginUiRegions, workspace: false });
        resume.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(card.closed()).toEqual([]);
        expect(post).not.toHaveBeenCalledWith(unpause, origin);
      });
    } else {
      await act(async () => resume.resolve());
      expect(post).toHaveBeenCalledWith(unpause, origin);
      post.mockClear();
      await card.windowVisibility(true);
      expect(card.operations().filter(op => op === 'suspend' || op === 'resume')).toEqual(['suspend', 'resume', 'suspend']);
      await card.remove();
    }
    expect(frame.parentElement).toBe(document.body);
    expect(card.closed()).toEqual(['retention-view-1']);
    expect(card.teardowns()[0]).not.toHaveProperty('retentionRelease');
    expect(post.mock.calls.filter(([message]) => message?.type === close.type))
      .toEqual(order === 'new suspension' ? [] : [[close, origin]]);
    expect(post).not.toHaveBeenCalledWith(unpause, origin);
    await act(async () => teardown.resolve());
    expect(frame.isConnected).toBe(false);
  } finally {
    resume.resolve();
    teardown.resolve();
    await card.dispose();
    applyPluginUiRegions(allPluginUiRegions);
    Reflect.deleteProperty(document.body, 'moveBefore');
  }
});

it.each(['resolve', 'reject'])('keeps the rebuilt legacy card visible when its previous resume receives %s', async outcome => {
  const resume = Promise.withResolvers<void>();
  const card = realRetentionCard(false, ({ op }) => op === 'resume' ? resume.promise : Promise.resolve());
  try {
    const oldFrame = await card.open();
    await card.windowVisibility(true);
    await card.windowVisibility(false);
    expect(card.operations().filter(op => op === 'resume')).toEqual(['resume']);
    await card.render('Updated title');
    const frame = await card.ready(2);
    expect(frame).not.toBe(oldFrame);
    expect(card.closed()).toEqual(['retention-view-1']);
    const post = vi.spyOn(frame.contentWindow!, 'postMessage');
    await act(async () => {
      if (outcome === 'resolve') resume.resolve();
      else resume.reject(new Error('IPC_TIMEOUT'));
    });
    expect(post).not.toHaveBeenCalledWith({ type: 'cindy:sandbox-window-paused', paused: false }, expect.any(String));
    expect(card.container.querySelector('iframe')).toBe(frame);
    expect(frame.style.opacity).toBe('1');
    expect(card.closed()).toEqual(['retention-view-1']);
  } finally {
    resume.resolve();
    await card.dispose();
  }
});

it.each(([false, true] as const).flatMap(afterReopen => (['rejects', 'resolves'] as const).map(outcome => ({ afterReopen, outcome }))))(
  'ignores an old resume that $outcome after navigation loss (after reopen=$afterReopen)', async ({ afterReopen, outcome }) => {
    const resume = Promise.withResolvers<void>();
    const teardown = Promise.withResolvers<void>();
    const card = realRetentionCard(true, async ({ op }) => {
      if (op === 'resume') await resume.promise;
    }, () => teardown.promise);
    const settleResume = () => act(async () => {
      if (outcome === 'rejects') resume.reject(new Error('IPC_TIMEOUT'));
      else resume.resolve();
    });
    const unpause = { type: 'cindy:sandbox-window-paused', paused: false };
    try {
      const frame = await card.open();
      const post = vi.spyOn(frame.contentWindow!, 'postMessage');
      await card.windowVisibility(true);
      await card.windowVisibility(false);
      expect(card.operations()).toContain('resume');
      await card.loseNavigation(frame);
      expect(card.closed()).toEqual(['retention-view-1']);
      if (!afterReopen) await settleResume();
      expect(card.container.querySelector('iframe')).toBe(frame);
      expect(card.opened()).toBe(1);
      expect(post).not.toHaveBeenCalledWith(unpause, expect.any(String));
      await act(async () => teardown.resolve());
      expect(card.opened()).toBe(2);
      const newFrame = await card.ready(2);
      expect(newFrame).not.toBe(frame);
      const newPost = vi.spyOn(newFrame.contentWindow!, 'postMessage');
      if (afterReopen) await settleResume();
      expect(card.container.querySelector('iframe')).toBe(newFrame);
      expect(newFrame.style.opacity).toBe('1');
      expect(card.closed()).toEqual(['retention-view-1']);
      expect(post).not.toHaveBeenCalledWith(unpause, expect.any(String));
      expect(newPost).not.toHaveBeenCalledWith(unpause, expect.any(String));
    } finally {
      teardown.resolve();
      await card.dispose();
    }
  },
);

it.each(['scroll', 'window', 'title change', 'still hidden', 'release failed', 'second loss'] as const)(
  'settles a pending navigation close before opening again (%s)', async scenario => {
    const teardown = Promise.withResolvers<void>();
    let closeCount = 0;
    const card = realRetentionCard(true, undefined, () => {
      if (scenario === 'second loss' && closeCount++ === 0) return Promise.resolve();
      return teardown.promise;
    });
    const show = (visible: boolean) => scenario === 'scroll' ? card.intersect(visible) : card.windowVisibility(!visible);
    try {
      let frame = await card.open();
      if (scenario === 'second loss') {
        await card.loseNavigation(frame);
        expect(card.opened()).toBe(2);
        frame = await card.ready(2);
      }
      const oldView = scenario === 'second loss' ? 2 : 1;
      const closes = Array.from({ length: oldView }, (_, index) => `retention-view-${index + 1}`);
      await card.loseNavigation(frame);
      await card.loseNavigation(frame);
      expect(card.closed()).toEqual(closes);
      if (scenario === 'title change') {
        await card.render('Updated title');
      } else {
        await show(false);
        if (scenario !== 'still hidden') await show(true);
      }
      expect(card.opened()).toBe(oldView);
      await act(async () => {
        if (scenario === 'release failed') teardown.reject(new Error('IPC_TIMEOUT'));
        else teardown.resolve();
      });
      if (scenario === 'release failed' || scenario === 'second loss') {
        expect(card.container.querySelector('[role="alert"]')?.textContent).toContain('mcpApps.loadFailed');
        expect(card.container.querySelector('iframe')).toBeNull();
        await show(false);
        await show(true);
        expect(card.opened()).toBe(oldView);
        expect(card.container.querySelector('[role="alert"]')?.textContent).toContain('mcpApps.loadFailed');
      } else {
        if (scenario === 'still hidden') {
          expect(card.opened()).toBe(oldView);
          await show(true);
        }
        expect(card.opened()).toBe(oldView + 1);
        expect(await card.ready(oldView + 1)).not.toBe(frame);
      }
      expect(card.closed()).toEqual(closes);
    } finally {
      teardown.resolve();
      await card.dispose();
    }
  },
);

it.each([false, true])('settles the second retention from its own suspend after a stale resume times out (second suspend fails=%s)', async fails => {
  const resume = Promise.withResolvers<void>();
  let suspends = 0;
  const card = realRetentionCard(true, async ({ op }) => {
    if (op === 'resume') return resume.promise;
    if (++suspends === 2 && fails) throw new Error('Current suspend failed');
  });
  try {
    const frame = await card.open();
    const post = vi.spyOn(frame.contentWindow!, 'postMessage');
    const visibilityCalls = () => card.operations().filter(op => op === 'suspend' || op === 'resume');
    await card.windowVisibility(true);
    await card.windowVisibility(false);
    await card.windowVisibility(true);
    expect(visibilityCalls()).toEqual(['suspend', 'resume']);
    await act(async () => resume.reject(new Error('IPC_TIMEOUT')));
    expect(visibilityCalls()).toEqual(['suspend', 'resume', 'suspend']);
    expect(card.operations().filter(op => op === 'wait-for-retention-release')).toHaveLength(fails ? 1 : 2);
    expect(card.operations().filter(op => op === 'teardown')).toHaveLength(fails ? 1 : 0);
    expect(card.container.querySelector('iframe')).toBe(fails ? null : frame);
    expect(post).not.toHaveBeenCalledWith({ type: 'cindy:sandbox-window-paused', paused: false }, expect.any(String));
    expect(post).not.toHaveBeenCalledWith({ type: 'cindy:sandbox-close-retained' }, expect.any(String));
  } finally { await card.dispose(); }
});

it.each(['legacy first', 'View first', 'legacy crash', 'hide and restore', 'window close', 'plugin revocation', 'account switch'])('isolates a mixed plugin’s surfaces when closing %s', async ending => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const parsed = validateGhostManifest(releasedMixedManifest);
  if (!parsed.ok) throw new Error(parsed.reason);
  const manifest = parsed.manifest;
  const registry = new GhostPanelGuestRegistry();
  const panelScope = 'task:panel-task';
  const release = vi.fn((id: string, token: string, scope: string) =>
    Promise.resolve({ released: registry.release(id, token, 1, scope) }));
  let deliver!: (payload: unknown) => void;
  let finishClose!: () => void;
  const closeFinished = new Promise<void>(resolve => { finishClose = resolve; });
  const changeWindowHidden = (hidden: boolean) => act(async () => {
    state.windowHiddenListeners.forEach(listener => listener(hidden));
  });
  vi.stubGlobal('electronAPI', {
    maker: { mcpApps: vi.fn(async () => ({})),
      onMcpAppComposerAttachment: (callback: typeof deliver) => { deliver = callback; return () => {}; },
    },
    onWindowHiddenChange: (listener: (hidden: boolean) => void) => {
      state.windowHiddenListeners.add(listener);
      return () => state.windowHiddenListeners.delete(listener);
    },
    ghosts: {
      acquirePanelSlot: (id: string, requestId: string, scope: string) => registry.acquire(id, { requestId, ownerId: 1, scope }),
      releasePanelSlot: release,
    },
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const ghost = { manifest, dir: '/released-plugin', approval: { state: 'approved' as const, revision: '00000000-0000-4000-8000-000000000135' } };
  const render = (panel: boolean, card: boolean) => act(async () => root.render(<>
    {panel && <GhostWebviewBody ghost={ghost} html={manifest.settingsHtml} query="session=panel-task" />}
    {card && <McpAppCard sessionId="mixed-view-task" clientId="released" title={manifest.name} plugin={{ name: manifest.name }} />}
  </>));
  setDataOwnerGeneration('mixed-original');
  try {
    await render(true, true);
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const frame = container.querySelector('iframe');
    const webview = container.querySelector('webview');
    const token = registry.activeToken(manifest.id, panelScope);
    expect(frame).not.toBeNull();
    expect(webview?.getAttribute('src')).toContain('session=panel-task');
    expect(token).not.toBeNull();

    const controller = state.controllers[0];
    const delivery = (name: string) => act(async () => deliver({ sessionId: 'mixed-view-task', viewId: 'view-1', attachment: {
      id: name, mcpAppResourceKey: name, name, path: '/staged/' + name,
      ext: '.txt', size: 1, category: 'text', mimeType: 'text/plain',
    } }));
    if (ending === 'hide and restore') {
      await act(async () => {
        controller.message({ method: 'ui/notifications/initialized' });
        controller.message({ method: 'ui/notifications/sandbox-result-delivered' });
        controller.message({ method: 'ui/notifications/size-changed', params: { height: 400 } });
      });
      await changeWindowHidden(true);
      expect(controller.suspend).toHaveBeenCalledExactlyOnceWith(true);
      expect(container.querySelector('iframe')).toBe(frame);
      expect(container.querySelector('webview')).toBe(webview);
      expect(registry.activeToken(manifest.id, panelScope)).toBe(token);
      await changeWindowHidden(false);
      expect(state.controllers).toHaveLength(1);
      expect(controller.open).toHaveBeenCalledOnce();
      expect(controller.close).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
    } else if (ending === 'window close') {
      registry.releaseOwner(1);
      await render(false, false);
      expect(container.querySelector('webview, iframe')).toBeNull();
      expect(controller.close).toHaveBeenCalledOnce();
    } else if (ending === 'plugin revocation') {
      await act(async () => controller.fail(new Error('MCP_PLUGIN_UNAVAILABLE')));
      expect(container.textContent).toContain('mcpApps.pluginRevoked');
      expect(container.querySelector('iframe')).toBeNull();
      expect(container.querySelector('webview')).toBe(webview);
      await render(false, false);
      expect(registry.activeToken(manifest.id, panelScope)).toBeNull();
    } else if (ending === 'account switch') {
      controller.close.mockReturnValueOnce(closeFinished);
      await render(false, false);
      setDataOwnerGeneration('mixed-next');
      await delivery('stale.txt');
      expect(getDraft('mixed-view-task')?.attachments ?? []).toEqual([]);
      expect(getDraft('panel-task')?.attachments ?? []).toEqual([]);
      expect(registry.activeToken(manifest.id, panelScope)).toBeNull();
      await act(async () => { finishClose(); await closeFinished; });
    } else if (ending === 'View first') {
      await render(true, false);
      expect(container.querySelector('iframe')).toBeNull();
      expect(container.querySelector('webview')).toBe(webview);
      expect(registry.activeToken(manifest.id, panelScope)).toBe(token);
      expect(release).not.toHaveBeenCalled();
      expect(controller.close).toHaveBeenCalledOnce();
    } else {
      if (ending === 'legacy crash') await act(async () => webview!.dispatchEvent(new Event('render-process-gone')));
      else await render(false, true);
      expect(container.querySelector('webview')).toBeNull();
      expect(container.querySelector('iframe')).toBe(frame);
      expect(release).toHaveBeenCalledExactlyOnceWith(manifest.id, token, panelScope);
      expect(registry.activeToken(manifest.id, panelScope)).toBeNull();
      expect(controller.open).toHaveBeenCalledOnce();
      expect(controller.close).not.toHaveBeenCalled();
      await delivery('view.txt');
      expect(getDraft('mixed-view-task')?.attachments.map(file => file.name)).toEqual(['view.txt']);
      expect(getDraft('panel-task')?.attachments ?? []).toEqual([]);
    }
    await render(false, false);
    expect(release).toHaveBeenCalledExactlyOnceWith(manifest.id, token, panelScope);
    expect(controller.close).toHaveBeenCalledOnce();
    expect(registry.hasActiveHolderForInstance(manifest.id)).toBe(false);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    registry.dispose();
    finishClose();
    clearDraft('mixed-view-task');
    setDataOwnerGeneration(null);
  }
});

it('keeps a composer delivery that crosses card teardown', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  let deliver!: (payload: unknown) => void;
  const stop = vi.fn();
  vi.stubGlobal('electronAPI', { maker: { mcpApps: vi.fn(async () => ({})),
    onMcpAppComposerAttachment: (callback: typeof deliver) => { deliver = callback; return stop; } } });
  const container = document.createElement('div'); document.body.appendChild(container);
  const root = createRoot(container);
  let finish!: () => void;
  const closed = new Promise<void>((resolve) => { finish = resolve; });
  try {
    await act(async () => root.render(<McpAppCard sessionId="teardown-task" clientId="card" title="App" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const controller = state.controllers[0];
    const viewId = (controller as unknown as { document: { viewId: string } }).document.viewId;
    controller.close.mockReturnValue(closed);
    await act(async () => root.render(null));
    expect(stop).not.toHaveBeenCalled();
    deliver({ sessionId: 'teardown-task', viewId, attachment: { id: 'late', mcpAppResourceKey: 'resource', name: 'late.txt',
      path: '/staged/late.txt', ext: '.txt', size: 1, category: 'text', mimeType: 'text/plain' } });
    expect(getDraft('teardown-task')?.attachments.map(file => file.name)).toEqual(['late.txt']);
    await act(async () => { finish(); await closed; });
    expect(stop).toHaveBeenCalledOnce();
  } finally {
    finish();
    clearDraft('teardown-task');
    await act(async () => root.unmount());
    container.remove();
  }
});

it('drops a composer delivery that arrives after an account switch', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  let deliver!: (payload: unknown) => void;
  const mcpApps = vi.fn(async () => ({}));
  vi.stubGlobal('electronAPI', { maker: { mcpApps,
    onMcpAppComposerAttachment: (callback: typeof deliver) => { deliver = callback; return () => {}; } } });
  setDataOwnerGeneration('owner-a');
  const container = document.createElement('div'); document.body.appendChild(container);
  const root = createRoot(container);
  let finish!: () => void;
  const closed = new Promise<void>((resolve) => { finish = resolve; });
  try {
    await act(async () => root.render(<McpAppCard sessionId="shared-task" clientId="card" title="App" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const controller = state.controllers[0];
    const viewId = (controller as unknown as { document: { viewId: string } }).document.viewId;
    controller.close.mockReturnValue(closed);
    await act(async () => root.render(null));
    setDataOwnerGeneration('owner-b');
    deliver({ sessionId: 'shared-task', viewId, attachment: { id: 'stale', mcpAppResourceKey: 'resource', name: 'stale.txt',
      path: '/owner-a/stale.txt', ext: '.txt', size: 1, category: 'text', mimeType: 'text/plain' } });
    expect(getDraft('shared-task')?.attachments ?? []).toEqual([]);
    deliver({ sessionId: 'shared-task', viewId, requestId: 'contains', resourceKey: 'resource' });
    expect(mcpApps).toHaveBeenLastCalledWith('shared-task', { op: 'host-result', requestId: 'contains', result: false });
  } finally {
    finish();
    clearDraft('shared-task');
    setDataOwnerGeneration(null);
    await act(async () => root.unmount());
    container.remove();
  }
});

it('reopens when device ownership is restored but ignores unchanged ownership', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const invoke = vi.fn(async () => ({}));
  vi.stubGlobal('electronAPI', { maker: { mcpApps: invoke } });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="task" clientId="card" title="App" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const original = state.controllers[0];
    await act(async () => original.fail(new Error('MCP_APP_CARD_UNAVAILABLE')));
    await act(async () => {
      state.deviceId = 'restored-device';
      state.originListeners.forEach((listener) => listener());
    });
    expect(original.close).toHaveBeenCalledOnce();
    expect(state.controllers).toHaveLength(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await state.controllers[1].invoke('task', { op: 'open', clientId: 'card' });
    expect(invoke).toHaveBeenLastCalledWith('task', { op: 'open', clientId: 'card', deviceId: 'restored-device' });
    await act(async () => state.originListeners.forEach((listener) => listener()));
    expect(state.controllers).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
it('keeps a local iframe through a short offscreen interval and resumes it without reopening', async () => {
  vi.useFakeTimers(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {} observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  try {
    let changed = () => {};
    let version = 1;
    const contextSource = { read: vi.fn(() => ({ version })), subscribe: (callback: () => void) => { changed = callback; return () => {}; } };
    await act(async () => root.render(<McpAppCard sessionId="keep-task" clientId="keep-card" title="App" contextSource={contextSource} />));
    const callback = [...state.intersections.values()][0];
    await act(async () => callback([{ isIntersecting: true }]));
    const controller = state.controllers[0]; const frame = container.querySelector('iframe');
    controller.resume.mockClear();
    await act(async () => callback([{ isIntersecting: false }]));
    expect(controller.close).not.toHaveBeenCalled();
    expect(controller.suspend).toHaveBeenCalledOnce();
    contextSource.read.mockClear(); controller.context.mockClear();
    await act(async () => { version++; changed(); changed(); });
    expect(contextSource.read).not.toHaveBeenCalled();
    expect(controller.context).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(4_999));
    await act(async () => callback([{ isIntersecting: true }]));
    expect(state.controllers).toHaveLength(1);
    expect(container.querySelector('iframe')).toBe(frame);
    expect(controller.resume).toHaveBeenCalledOnce();
    expect(contextSource.read).toHaveBeenCalledOnce();
    expect(controller.context).toHaveBeenLastCalledWith(expect.objectContaining({ cindy: { version: 2 } }));
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(controller.close).not.toHaveBeenCalled();
    expect(container.querySelector('iframe')).toBe(frame);
    await act(async () => callback([{ isIntersecting: false }]));
    await act(() => vi.advanceTimersByTimeAsync(4_999));
    expect(controller.close).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it('ignores an eviction from the previous offscreen interval and closes the current one normally', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const evictions: Array<(release: boolean) => void> = [];
  const mcpApps = vi.fn(() => new Promise<boolean>(resolve => evictions.push(resolve)));
  vi.stubGlobal('electronAPI', { maker: { mcpApps } });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="task" clientId="card" title="Form" plugin={{ name: 'Form' }} />));
    const intersect = [...state.intersections.values()][0];
    for (const isIntersecting of [true, false, true, false]) await act(async () => intersect([{ isIntersecting }]));
    expect(mcpApps).toHaveBeenCalledTimes(2);
    const controller = state.controllers[0];
    await act(async () => evictions[0](true));
    expect(controller.close).not.toHaveBeenCalled();
    await act(async () => evictions[1](true));
    expect(controller.close).toHaveBeenCalledOnce();
    expect(container.querySelector('iframe')).toBeNull();
    await act(async () => intersect([{ isIntersecting: true }]));
    expect(state.controllers).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('closes a local iframe after five seconds offscreen and rebuilds after return', async () => {
  vi.useFakeTimers(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {} observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="expire-task" clientId="expire-card" title="App" />));
    const callback = [...state.intersections.values()][0];
    await act(async () => callback([{ isIntersecting: true }]));
    const controller = state.controllers[0];
    await act(async () => callback([{ isIntersecting: false }]));
    await act(() => vi.advanceTimersByTimeAsync(4_999));
    expect(controller.close).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(controller.close).toHaveBeenCalledOnce();
    await act(async () => callback([{ isIntersecting: true }]));
    expect(state.controllers).toHaveLength(2);
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it.each([false, true])('shares two offscreen slots between plugin and custom MCP cards and evicts the oldest first (v2=%s)', async retentionV2 => {
  vi.useFakeTimers(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {} observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('electronAPI', { mcpAppRetentionV2: retentionV2, maker: { mcpApps: vi.fn(() => new Promise(() => {})) } });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  try {
    await act(async () => root.render(<>{[0, 1, 2].map(index => <McpAppCard key={index} sessionId="evict-task" clientId={`evict-${index}`} title="App"
        {...(index === 1 ? { plugin: { name: 'Plugin' } } : { customMcp: { name: 'Reports' } })} />)}</>));
    const callbacks = [...state.intersections.values()];
    await act(async () => callbacks.forEach(callback => callback([{ isIntersecting: true }])));
    const controllers = [...state.controllers];
    let pool: readonly McpAppRetentionEntry[] = [];
    const evictions: string[] = [];
    for (const [index, callback] of callbacks.entries()) {
      const view = { viewId: `view-${index + 1}`, caller: 'renderer:1', owner: 'owner', generation: 1, lastInteractionAt: 0 };
      const planned = decideMcpAppRetention(pool, view, { layer: 'window',
        now: Date.now(), windowVisible: true, regionVisible: true, intersecting: false,
        wasVisible: true, revealed: false, localPlugin: index === 1, eligible: true, resource: false,
      });
      pool = planned.retained;
      evictions.push(...planned.evicted.map(entry => entry.viewId));
      await act(async () => callback([{ isIntersecting: false }]));
    }
    expect(evictions).toEqual(['view-1']);
    expect(controllers.flatMap((controller, index) => controller.close.mock.calls.map(() => `view-${index + 1}`))).toEqual(evictions);
    expect(pool.map(entry => entry.viewId)).toEqual(['view-2', 'view-3']);
    expect(controllers[0].close).toHaveBeenCalledOnce();
    expect(controllers[1].close).not.toHaveBeenCalled();
    expect(controllers[2].close).not.toHaveBeenCalled();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(controllers.every(controller => controller.close.mock.calls.length === 1)).toBe(true);
    expect(container.querySelector('iframe')).toBeNull();
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it.each(['owner-device'])('releases remote offscreen history immediately on %s', async (deviceId) => {
  state.deviceId = deviceId;
  const invoke = vi.fn(async () => ({}));
  const generalInvoke = vi.fn();
  vi.stubGlobal('electronAPI', { maker: { mcpApps: invoke }, deviceLink: { invoke: generalInvoke } });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<>{Array.from({ length: 17 }, (_, i) =>
      <McpAppCard key={i} sessionId="task" clientId={`card-${i}`} title={`App ${i}`} />)}</>));
    expect(state.controllers).toHaveLength(0);
    const callbacks = [...state.intersections.values()];
    for (let i = 0; i < callbacks.length; i++) {
      await act(async () => {
        if (i) callbacks[i - 1]([{ isIntersecting: false }]);
        callbacks[i]([{ isIntersecting: true }]);
      });
      expect(state.controllers).toHaveLength(i + 1);
      expect(state.controllers.filter((controller) => controller.close.mock.calls.length === 0)).toHaveLength(1);
      expect(container.querySelectorAll('iframe')).toHaveLength(1);
      await state.controllers[i].invoke('task', { op: 'open', clientId: `card-${i}` });
      expect(invoke).toHaveBeenLastCalledWith('task', deviceId
        ? { op: 'open', clientId: `card-${i}`, deviceId } : { op: 'open', clientId: `card-${i}` });
      expect(generalInvoke).not.toHaveBeenCalled();
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
  expect(state.controllers.every((controller) => controller.close.mock.calls.length === 1)).toBe(true);
});

it.each(['light', 'dark'])('shows saved text without mounting an interactive guest View in %s mode', async (mode) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.documentElement.classList.toggle('dark', mode === 'dark');
  state.deviceId = sharedTaskHostPeer('shared-task', 'host-device');
  const invoke = vi.fn();
  vi.stubGlobal('electronAPI', { maker: { mcpApps: invoke }, deviceLink: { invoke } });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="task" clientId="card" title="Saved form"
      fallbackText="Saved result <script>window.attack=true</script>" />));
    expect(container.textContent).toContain('Saved form');
    expect(container.textContent).toContain('Saved result <script>window.attack=true</script>');
    expect(container.textContent).toContain('mcpApps.sharedTaskReadOnly');
    expect(container.textContent).not.toContain('mcpApps.loadFailed');
    expect(container.querySelector('iframe, button, script')).toBeNull();
    expect(state.controllers).toHaveLength(0);
    expect(state.intersections.size).toBe(0);
    expect(invoke).not.toHaveBeenCalled();
    await act(async () => root.render(<McpAppCard sessionId="task" clientId="pending" title="Pending form" />));
    expect(container.textContent).toContain('Pending form');
    expect(container.textContent).toContain('mcpApps.sharedTaskReadOnly');
  } finally {
    await act(async () => root.unmount());
    document.documentElement.classList.remove('dark');
  }
});

it.each(['light', 'dark'])('keeps saved text readable after App failures and retry in %s mode', async (mode) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.documentElement.classList.toggle('dark', mode === 'dark');
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  state.openError = new Error('MCP_APP_SERVER_CHANGED');
  const saved = 'Saved result\n<script>window.attack=true</script>';
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <McpAppCard sessionId="task" clientId="card" title="Saved form" fallbackText={saved} />,
    ));
    const [observed, intersect] = [...state.intersections.entries()][0];
    await act(async () => intersect([{ isIntersecting: true }]));
    expect(container.textContent).toContain(saved);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('mcpApps.loadFailed');
    expect(container.querySelector('iframe, script')).toBeNull();
    expect(observed).toBe(container.querySelector('dialog'));
    state.openError = undefined;
    await act(async () => container.querySelector('button')!.click());
    expect(container.textContent).not.toContain(saved);
    expect(container.querySelector('iframe')).not.toBeNull();
    expect(state.controllers).toHaveLength(2);
    await act(async () => state.controllers[1].fail(new Error('offline')));
    expect(container.textContent).toContain(saved);
    expect(container.querySelector('iframe, script')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    document.documentElement.classList.remove('dark');
  }
});

it.each(['light', 'dark'])('keeps the live App mounted while entering and leaving the native fullscreen modal in %s mode', async (mode) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.documentElement.classList.toggle('dark', mode === 'dark');
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<><button>Opener</button>
      <McpAppCard sessionId="task" clientId="card" title="Live form" /></>));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const opener = container.querySelector('button')!;
    opener.focus();
    const dialog = container.querySelector('dialog')!;
    const frame = dialog.querySelector('iframe')!;
    const appWindow = frame.contentWindow;
    const close = vi.fn(() => dialog.removeAttribute('open'));
    const showModal = vi.fn(() => dialog.setAttribute('open', ''));
    Object.defineProperties(dialog, { close: { value: close }, showModal: { value: showModal } });
    await act(async () => state.controllers[0].message({
      method: 'ui/notifications/host-context-changed', params: { displayMode: 'fullscreen' },
    }));
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-label')).toBe('Live form');
    expect(showModal).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(dialog.querySelector('[data-exit-fullscreen]'));
    expect(dialog.querySelector('[data-exit-fullscreen]')?.textContent).toBe('mcpApps.exitFullscreen');
    const logToMain = vi.fn();
    vi.stubGlobal('electronAPI', { logToMain });
    state.controllers[0].displayMode.mockImplementationOnce(async () => { throw new Error('IPC_TIMEOUT'); });
    const cancel = new Event('cancel', { cancelable: true });
    await act(async () => { dialog.dispatchEvent(cancel); });
    expect(cancel.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(logToMain).toHaveBeenCalledOnce());
    expect(logToMain.mock.calls[0][2]).toContain('"stage":"exit-fullscreen"');
    expect(state.controllers[0].displayMode).toHaveBeenCalledWith('inline');
    expect(dialog.getAttribute('role')).toBe('region');
    expect(dialog.hasAttribute('aria-modal')).toBe(false);
    expect(document.activeElement).toBe(opener);
    expect(dialog.querySelector('iframe')).toBe(frame);
    expect(frame.contentWindow).toBe(appWindow);
    expect(state.controllers).toHaveLength(1);
    expect(state.controllers[0].close).not.toHaveBeenCalled();
    await act(async () => state.controllers[0].message({
      method: 'ui/notifications/host-context-changed', params: { displayMode: 'fullscreen' },
    }));
    await act(async () => state.controllers[0].message({ method: 'ui/notifications/sandbox-escape' }));
    expect(dialog.getAttribute('role')).toBe('region');
    await act(async () => state.controllers[0].message({
      method: 'ui/notifications/host-context-changed', params: { displayMode: 'fullscreen' },
    }));
    await act(async () => state.controllers[0].fail(new Error('offline')));
    expect(document.activeElement).toBe(opener);
    expect(dialog.getAttribute('aria-modal')).toBeNull();
    expect(dialog.querySelector('iframe')).toBeNull();
    expect(close).toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    document.documentElement.classList.remove('dark');
  }
});

it.each(['rising', 'oscillating'])('follows %s sizes without echoing height-only context or closing the View', async pattern => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  let resize!: () => void;
  let options: IntersectionObserverInit | undefined;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void, init?: IntersectionObserverInit) { options = init; }
    observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { resize = callback; } observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="task" clientId="card" title="App" />));
    expect(options?.rootMargin).toBe('80px 0px');
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const controller = state.controllers[0];
    expect(controller.open).toHaveBeenCalledWith(expect.objectContaining({ containerDimensions: { width: 0, maxHeight: 5000 } }), expect.any(Function));
    await act(async () => controller.message({ method: 'ui/notifications/initialized' }));
    await act(async () => controller.message({ method: 'ui/notifications/sandbox-result-delivered' }));
    for (let i = 0; i < 10; i++) await act(async () => {
      controller.message({ method: 'ui/notifications/size-changed', params: { height: pattern === 'rising' ? 400 + i * 30 : 400 + (i % 2) * 30 } }); resize();
    });
    expect(controller.context).not.toHaveBeenCalled();
    expect(container.querySelector('iframe')?.parentElement?.style.height).toBe(pattern === 'rising' ? '670px' : '400px');
    if (pattern === 'rising') {
      await act(async () => controller.message({ method: 'ui/notifications/size-changed', params: { height: 350 } }));
      expect(container.querySelector('iframe')?.parentElement?.style.height).toBe('350px');
    }
    expect(controller.close).not.toHaveBeenCalled();
    const frameRoot = container.querySelector('iframe')!.parentElement!;
    Object.defineProperty(frameRoot, 'clientWidth', { configurable: true, value: 500 });
    await act(async () => resize());
    expect(controller.context).toHaveBeenCalledTimes(1);
    await act(async () => controller.message({ method: 'ui/notifications/size-changed', params: { height: 7000 } }));
    expect(frameRoot.style.height).toBe('5000px');
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it.each([
  ['light', 'MCP_APP_FILES_LOCAL_ONLY', 'mcpApps.filesOnExecutionComputer'],
  ['dark', 'MCP_APP_FILES_LOCAL_ONLY', 'mcpApps.filesOnExecutionComputer'],
  ['light', 'MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY', 'mcpApps.openOnPluginComputer'],
  ['light', 'MCP_APP_REMOTE_DEVICE_UNSUPPORTED', 'mcpApps.remoteDeviceUnsupported'],
])('shows the remote placeholder in %s mode for %s', async (mode, reason, key) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  document.documentElement.classList.toggle('dark', mode === 'dark');
  state.deviceId = 'execution-computer';
  state.openError = new Error(`Error invoking remote method 'maker:mcp-apps:v1': Error: [PRECONDITION_FAILED] ${reason}`);
  const container = document.createElement('div'); document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="task" clientId="files" title="Report" fallbackText="Saved report" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    expect(container.textContent).toContain(key);
    expect(container.textContent).toContain('Saved report');
    expect(container.textContent).not.toContain('mcpApps.loadFailed');
    expect(container.querySelector('iframe')).toBeNull();
  } finally { await act(async () => root.unmount()); container.remove(); document.documentElement.classList.remove('dark'); }
});

it.each([
  ['HTTP 401 unauthorized', 'mcpApps.unauthorized'],
  ['HTTP 404 http_client_error', 'mcpApps.httpClientError'],
  ['HTTP 502 http_server_error', 'mcpApps.httpServerError'],
  ['network_error', 'mcpApps.networkError'],
])('shows a localized MCP server failure for initialize diagnostic %s', async (classification, key) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  state.openError = new Error(`Error invoking remote method 'maker:mcp-apps:v1': Error: [INTERNAL] MCP_APP_INITIALIZE_FAILED: ${classification}`);
  const container = document.createElement('div'); document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="task" clientId="initialize-diagnostic" title="Report" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain(key));
    expect(container.textContent).not.toContain('mcpApps.loadFailed');
    expect(container.querySelector('iframe')).toBeNull();
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it.each([
  ['open', 'MCP_APP_FILES_LOCAL_ONLY', 'mcpApps.filesOnExecutionComputer'],
  ['open', 'MCP_APP_INVALID_CSP_DOMAIN', 'mcpApps.invalidCspDomain'],
  ['open', 'MCP_APP_REMOTE_DEVICE_UNSUPPORTED', 'mcpApps.remoteDeviceUnsupported'],
  ['open', 'MCP_PLUGIN_CSP_DOMAIN_NOT_DECLARED', 'mcpApps.pluginCspRejected'],
  ['sandbox', 'MCP_APP_SANDBOX_FAILED', 'mcpApps.loadFailed'],
  ['initialize', 'MCP_APP_INITIALIZATION_FAILED', 'mcpApps.loadFailed'],
  ['timeout', 'MCP_APP_INITIALIZATION_TIMEOUT', 'mcpApps.loadFailed'],
  ['open', 'UNKNOWN', 'mcpApps.loadFailed'],
] as const)('logs a content-free %s failure (%s) through the renderer logger', async (stage, code, messageKey) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const logToMain = vi.fn();
  vi.stubGlobal('electronAPI', { logToMain });
  const error = new Error(`[PRECONDITION_FAILED] ${code === 'UNKNOWN' ? 'MCP_APP_PRIVATE_PAYLOAD' : code} <html>PRIVATE_HTML</html> args=PRIVATE_INPUT result=PRIVATE_RESULT https://private.invalid/?token=PRIVATE_TOKEN`);
  if (stage === 'open') state.openError = error;
  const container = document.createElement('div'); document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="PRIVATE_SESSION" clientId="PRIVATE_CARD" title="PRIVATE_TITLE" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    if (stage !== 'open') await act(async () => {
      if (stage === 'initialize') container.querySelector('iframe')!.dispatchEvent(new Event('load'));
      state.controllers[0].fail(error);
      state.controllers[0].fail(error);
    });
    await vi.waitFor(() => expect(logToMain).toHaveBeenCalledOnce());
    const [level, scope, text] = logToMain.mock.calls[0];
    expect([level, scope]).toEqual(['warn', 'mcp-apps']);
    expect(text).toContain('App View failed');
    expect(text).toContain(`"code":"${code}"`);
    expect(text).toContain(`"stage":"${stage}"`);
    expect(text).toMatch(/"card":"[a-f0-9]{12}"/);
    expect(text).not.toMatch(/PRIVATE|https:|<html>|args=|result=|Error:|stack/i);
    expect(container.textContent).toContain(messageKey);
  } finally {
    await act(async () => root.unmount()); container.remove();
  }
});

it('fills a panel with nonzero dimensions and ignores App automatic heights without reopening', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  let resize!: () => void;
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {} observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { constructor(callback: () => void) { resize = callback; } observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="panel" clientId="fill" title="Page" chrome="panel" sizing="fill" />));
    const frameRoot = container.querySelector('[aria-busy]') ?? container.querySelector('dialog > div:last-child')!;
    let width = 600, height = 450;
    Object.defineProperty(frameRoot, 'clientWidth', { configurable: true, get: () => width });
    Object.defineProperty(frameRoot, 'clientHeight', { configurable: true, get: () => height });
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const controller = state.controllers[0];
    expect(controller.open).toHaveBeenCalledWith(expect.objectContaining({ containerDimensions: { width: 600, height: 450 } }), expect.any(Function));
    expect(container.textContent).not.toContain('Page');
    for (let i = 0; i < 10; i++) await act(async () => controller.message({ method: 'ui/notifications/size-changed', params: { height: 800 + i * 100 } }));
    expect((frameRoot as HTMLElement).style.height).toBe('');
    height = 700;
    await act(async () => resize());
    expect(controller.context).toHaveBeenLastCalledWith(expect.objectContaining({ containerDimensions: { width: 600, height: 700 } }));
    const sent = controller.context.mock.calls.length;
    width = 0; height = 0;
    await act(async () => resize());
    expect(controller.context).toHaveBeenCalledTimes(sent);
    expect(controller.close).not.toHaveBeenCalled();
    expect(state.controllers).toHaveLength(1);
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it.each([undefined, false, true])('offers fullscreen only after the Host explicitly permits its button (%s)', async allowed => {
  vi.useFakeTimers(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class { constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {} observe(element: Element) { state.intersections.set(element, this.callback); } disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="full" clientId="button" title="Planner" />));
    const dialog = container.querySelector('dialog')!; dialog.showModal = vi.fn(); dialog.close = vi.fn();
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const controller = state.controllers[0];
    await act(async () => { controller.message({ method: 'ui/notifications/initialized' }); controller.message({ method: 'ui/notifications/sandbox-result-delivered' });
      controller.message({ method: 'ui/notifications/host-context-changed', params: allowed === undefined ? {} : { 'cindy/host-controls': { fullscreenButton: allowed } } }); });
    await act(() => vi.advanceTimersByTimeAsync(150));
    const button = container.querySelector<HTMLButtonElement>('[aria-label="mcpApps.fullscreen"]');
    expect(Boolean(button)).toBe(allowed === true);
    if (button) { await act(async () => button.click()); expect(controller.displayMode).toHaveBeenCalledExactlyOnceWith('fullscreen'); }
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it.each([
  [undefined, undefined], [{ kind: 'market' }, undefined], [{ kind: 'organization' }, undefined],
  [{ kind: 'local' }, 'mcpApps.source.local'], [{ kind: 'new-source' }, 'mcpApps.source.unknown'],
])('renders source exceptions from the public card snapshot (%j)', async (source, warning) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="task" clientId="source" title="Planner · legacy title" plugin={{ name: 'Planner', ...(source ? { source } : {}) }} />));
    expect(container.textContent).toBe('Planner' + (warning ?? ''));
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it.each([true, {}, { name: 42 }, { name: 'Team reports' }])('renders configured custom MCP names with a legacy fallback (%j)', async customMcp => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div'); document.body.appendChild(container); const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="task" clientId="custom" title="Tool title" customMcp={customMcp} />));
    expect(container.textContent).toBe((typeof customMcp === 'object' && customMcp.name === 'Team reports' ? 'Team reports' : 'Tool title') + 'mcpApps.customMcp');
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it('computes initial iframe backdrop before appending the iframe to the DOM', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const container = document.createElement('div');
  container.style.backgroundColor = 'rgb(24, 24, 24)';
  document.body.appendChild(container);
  const root = createRoot(container);
  const events: string[] = [];
  const origAppendChild = Element.prototype.appendChild;
  const origGetComputedStyle = window.getComputedStyle;
  vi.spyOn(Element.prototype, 'appendChild').mockImplementation(function (this: Element, child: Node) {
    if (child instanceof HTMLIFrameElement) events.push('append-iframe');
    return origAppendChild.call(this, child);
  });
  vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
    if (el === container) events.push('read-backdrop');
    return origGetComputedStyle.call(window, el, pseudo);
  });
  try {
    await act(async () => root.render(<McpAppCard sessionId="order-task" clientId="order-card" title="App" />));
    container.querySelector('dialog')!.style.backgroundColor = 'transparent';
    events.length = 0;
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const frame = container.querySelector('iframe')!;
    expect(frame.style.backgroundColor).toBe('rgb(24, 24, 24)');
    const appendIdx = events.indexOf('append-iframe');
    const lastBackdropReadIdx = events.lastIndexOf('read-backdrop');
    expect(appendIdx).toBeGreaterThan(-1);
    expect(lastBackdropReadIdx).toBeGreaterThan(-1);
    expect(lastBackdropReadIdx).toBeLessThan(appendIdx);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('binds the pet surface after handshake and only trusts movement from its own sandbox', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  const container = document.createElement('div'); document.body.appendChild(container);
  const root = createRoot(container);
  const disconnect = vi.fn();
  const petSurface = { connect: vi.fn(() => disconnect), position: vi.fn(), visibility: vi.fn() };
  try {
    await act(async () => root.render(<McpAppCard title="Pet" sessionId={null} clientId="plugin:pet" chrome="panel"
      source={{ instanceId: 'plugin', viewId: 'pet' }} sizing="fill" petSurface={petSurface} />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const controller = state.controllers[0];
    expect(controller.open.mock.calls[0][0].cindy).toEqual({ composerPet: true });
    expect(petSurface.connect).not.toHaveBeenCalled();
    await act(async () => {
      controller.message({ method: 'ui/notifications/initialized' });
      controller.message({ method: 'ui/notifications/sandbox-result-delivered' });
    });
    expect(petSurface.connect).toHaveBeenCalledOnce();
    await act(async () => {
      controller.message({ method: 'ui/notifications/size-changed', params: { height: 1200 } });
    });
    expect(petSurface.connect).toHaveBeenCalledOnce();
    const frame = container.querySelector('iframe')!;
    expect(frame.style.pointerEvents).toBe('none');
    expect(frame.style.backgroundColor).toBe('transparent');
    const data = { type: 'cindy:pet-position', left: 20, lift: 15 };
    const source = frame.contentWindow;
    const origin = 'cindy-mcp-app://view-1';
    window.dispatchEvent(new MessageEvent('message', { data, source, origin: 'null' }));
    window.dispatchEvent(new MessageEvent('message', { data, origin }));
    expect(petSurface.position).not.toHaveBeenCalled();
    window.dispatchEvent(new MessageEvent('message', { data, source, origin }));
    expect(petSurface.position).toHaveBeenCalledWith(20, 15, false);
    window.dispatchEvent(new MessageEvent('message', { data: { ...data, settled: true }, source, origin }));
    expect(petSurface.position).toHaveBeenLastCalledWith(20, 15, true);
    const hide = { type: 'cindy:pet-visibility', visible: false };
    window.dispatchEvent(new MessageEvent('message', { data: hide, source, origin: 'null' }));
    window.dispatchEvent(new MessageEvent('message', { data: hide, origin }));
    window.dispatchEvent(new MessageEvent('message', { data: { ...hide, visible: 'false' }, source, origin }));
    expect(petSurface.visibility).not.toHaveBeenCalled();
    window.dispatchEvent(new MessageEvent('message', { data: hide, source, origin }));
    expect(petSurface.visibility).toHaveBeenCalledWith(false);
  } finally { await act(async () => root.unmount()); container.remove(); }
  expect(disconnect).toHaveBeenCalledOnce();
});

it.each([false, true])('keeps the first offscreen deadline when a plugin card scrolls away before its window minimizes (v2=%s)', async retentionV2 => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const mcpApps = vi.fn(() => new Promise(() => {}));
  vi.stubGlobal('electronAPI', {
    mcpAppRetentionV2: retentionV2,
    maker: { mcpApps },
    onWindowHiddenChange: (listener: (hidden: boolean) => void) => {
      state.windowHiddenListeners.add(listener);
      return () => { state.windowHiddenListeners.delete(listener); };
    },
  });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard sessionId="task" clientId="card" title="Form" plugin={{ name: 'Form' }} />));
    const intersect = [...state.intersections.values()][0];
    await act(async () => intersect([{ isIntersecting: true }]));
    const controller = state.controllers[0];
    await act(async () => {
      controller.message({ method: 'ui/notifications/initialized' });
      controller.message({ method: 'ui/notifications/sandbox-result-delivered' });
      controller.message({ method: 'ui/notifications/size-changed', params: { height: 400 } });
    });
    const frame = container.querySelector('iframe')!;
    const post = vi.spyOn(frame.contentWindow!, 'postMessage');
    await act(async () => intersect([{ isIntersecting: false }]));
    await act(async () => state.windowHiddenListeners.forEach(listener => listener(true)));
    expect(controller.suspend.mock.calls).toEqual([[false]]);
    expect(post).not.toHaveBeenCalledWith({ type: 'cindy:sandbox-window-paused', paused: true }, expect.any(String));
    await act(() => vi.advanceTimersByTimeAsync(4_999));
    expect(controller.close).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(controller.close).toHaveBeenCalledOnce();
    expect(post).not.toHaveBeenCalledWith({ type: 'cindy:sandbox-close-retained' }, expect.any(String));
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('accepts the legacy proxy handshake only from the mounted frame and sends resource data before queued RPC', async () => {
  vi.useFakeTimers();
  state.realController = true;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const html = '<p>Legacy proxy</p>';
  const queued = { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [] } };
  let firstPoll = true;
  const mcpApps = vi.fn(async (_session: string, input: { op: string }) => {
    if (input.op === 'open') return { viewId: 'legacy', prefersBorder: true, html };
    if (input.op === 'poll') {
      if (!firstPoll) return new Promise(() => {});
      firstPoll = false;
      return [{ seq: 1, message: queued }];
    }
    return {};
  });
  vi.stubGlobal('electronAPI', { maker: { mcpApps } });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<McpAppCard title="Form" sessionId="task" clientId="legacy" />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    const guest = container.querySelector('iframe')!.contentWindow!;
    const post = vi.spyOn(guest, 'postMessage').mockImplementation(() => {});
    const ready = (source: Window) => window.dispatchEvent(new MessageEvent('message', {
      source, origin: 'null', data: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready', params: {} },
    }));
    await act(async () => { ready(window); });
    expect(post).not.toHaveBeenCalled();
    await act(async () => { ready(guest); ready(guest); });
    expect(post.mock.calls).toEqual([
      [{ jsonrpc: '2.0', method: 'ui/notifications/sandbox-resource-ready', params: {
        html, resourceUrl: 'cindy-mcp-app://legacy-view/resource',
      } }, '*'],
      [queued, '*'],
    ]);
  } finally {
    await act(async () => root.unmount());
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    container.remove();
  }
});

it.each(([
  { kind: 'card', ending: 'hidden-activity' },
  { kind: 'resource', ending: 'hidden-activity' },
  { kind: 'resource', ending: 'host-unavailable' },
] as const).flatMap(trace => [false, true].map(retentionV2 => ({ ...trace, retentionV2 }))))('replays the $kind retention trace ending in $ending against the mounted card (v2=$retentionV2)', async ({ kind, ending, retentionV2 }) => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const waits: Array<{ resolve(evict: boolean): void; reject(error: Error): void }> = [];
  const mcpApps = vi.fn((_session: string, request: { op: string }) => request.op === 'wait-for-retention-release'
    ? new Promise<boolean>((resolve, reject) => { waits.push({ resolve, reject }); }) : Promise.resolve({}));
  vi.stubGlobal('electronAPI', {
    mcpAppRetentionV2: retentionV2,
    maker: { mcpApps },
    onWindowHiddenChange: (listener: (hidden: boolean) => void) => {
      state.windowHiddenListeners.add(listener);
      return () => { state.windowHiddenListeners.delete(listener); };
    },
  });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const scope = { viewId: 'view-1', caller: 'renderer:1', owner: 'owner', lastInteractionAt: 0 };
  let retained: readonly McpAppRetentionEntry[] = [];
  let generation = 0;
  let wasVisible = true;
  const replay = (windowVisible: boolean, intersecting: boolean) => {
    const result = decideMcpAppRetention(retained, { ...scope, generation: generation + 1 }, { layer: 'window',
      now: Date.now(), windowVisible, intersecting, wasVisible, regionVisible: true,
      revealed: true, localPlugin: true, eligible: true, resource: kind === 'resource',
    });
    retained = result.retained;
    generation = retained[0]?.generation ?? generation;
    wasVisible = result.visible;
    return result;
  };
  const setHidden = (hidden: boolean) => act(async () => {
    state.windowHiddenListeners.forEach(listener => listener(hidden));
  });
  try {
    await act(async () => root.render(<McpAppCard sessionId="task" clientId="card" title="Form"
      plugin={{ name: 'Form' }} source={kind === 'resource' ? { instanceId: 'form', viewId: 'resource' } : undefined} />));
    const intersect = [...state.intersections.values()][0];
    await act(async () => intersect([{ isIntersecting: true }]));
    const controller = state.controllers[0];
    await act(async () => {
      controller.message({ method: 'ui/notifications/initialized' });
      controller.message({ method: 'ui/notifications/sandbox-result-delivered' });
      controller.message({ method: 'ui/notifications/size-changed', params: { height: 420 } });
    });
    const frame = container.querySelector('iframe')!;
    const post = vi.spyOn(frame.contentWindow!, 'postMessage');
    const first = replay(true, false);
    await act(async () => intersect([{ isIntersecting: false }]));
    const firstExpiry = first.retained[0].expiresAt;
    expect(firstExpiry - Date.now()).toBe(5_000);
    expect(controller.suspend.mock.calls).toEqual([[first.suspend]]);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    const minimized = replay(false, false);
    await setHidden(true);
    expect(minimized.offscreenBeforeHide).toBe(true);
    expect(minimized.retained).toEqual(first.retained);
    expect(controller.suspend.mock.calls).toEqual([[false]]);

    await setHidden(false);
    replay(true, false);
    replay(true, true);
    await act(async () => intersect([{ isIntersecting: true }]));
    const second = replay(false, true);
    await setHidden(true);
    expect(controller.suspend.mock.calls).toEqual([[false], [second.suspend]]);
    expect(mcpApps).toHaveBeenLastCalledWith('task', expect.objectContaining({
      op: 'wait-for-retention-release', offscreenSince: second.retained[0].offscreenSince, windowHidden: true,
    }));
    await act(() => vi.advanceTimersByTimeAsync(firstExpiry - Date.now()));
    for (const event of ['timer', 'host-eviction'] as const) {
      expect(finishMcpAppRetention(retained, { ...scope, now: Date.now(), generation: 1, event }).close).toBeUndefined();
    }
    await act(async () => waits[0].resolve(true));
    expect(container.querySelector('iframe')).toBe(frame);
    expect(controller.close).not.toHaveBeenCalled();

    const signal = { ...scope, now: Date.now(), generation, event: ending };
    const hiddenActivity = (origin: string) => act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        origin, source: frame.contentWindow, data: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-hidden-activity' },
      }));
    });
    await hiddenActivity('cindy-mcp-app://view-1-view');
    expect(controller.close).not.toHaveBeenCalled();
    const finish = finishMcpAppRetention(retained, signal);
    if (ending === 'hidden-activity') {
      await hiddenActivity('cindy-mcp-app://view-1');
      await act(async () => waits[1].resolve(true));
    } else {
      await act(async () => waits[1].reject(new Error('IPC_TIMEOUT')));
      await hiddenActivity('cindy-mcp-app://view-1');
    }
    expect(finish.retained).toEqual([]);
    expect(finish.close?.retainedHandshake).toBe(false);
    expect(controller.close).toHaveBeenCalledTimes(Number(!!finish.close));
    expect(post).not.toHaveBeenCalledWith({ type: 'cindy:sandbox-close-retained' }, expect.anything());
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it.each(['success', 'failure', 'owner changed', 'hidden again', 'remounted', 'expired at restore'] as const)(
  'settles a retained View resume only while its display remains current (%s)', async outcome => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
      observe(element: Element) { state.intersections.set(element, this.callback); }
      disconnect() {}
    });
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const release = Promise.withResolvers<boolean>();
    const resume = Promise.withResolvers<void>();
    const mcpApps = vi.fn((_session: string, request: { op: string }) => request.op === 'wait-for-retention-release'
      ? release.promise : Promise.resolve({}));
    vi.stubGlobal('electronAPI', {
      mcpAppRetentionV2: true, maker: { mcpApps },
      onWindowHiddenChange: (listener: (hidden: boolean) => void) => {
        state.windowHiddenListeners.add(listener);
        return () => state.windowHiddenListeners.delete(listener);
      },
    });
    const previousOwner = getDataOwnerGeneration();
    setDataOwnerGeneration('resume-owner', 1);
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const render = (key: string) => act(async () => {
      root.render(<McpAppCard key={key} sessionId="resume-task" clientId="form" title="Form" plugin={{ name: 'Form' }} />);
    });
    const intersect = (isIntersecting: boolean) => act(async () => {
      [...state.intersections.values()].at(-1)!([{ isIntersecting }]);
    });
    const hide = (hidden: boolean) => act(async () => state.windowHiddenListeners.forEach(listener => listener(hidden)));
    try {
      await render('original');
      await intersect(true);
      const controller = state.controllers[0];
      const frame = container.querySelector('iframe')!;
      const post = vi.spyOn(frame.contentWindow!, 'postMessage');
      const unpause = { type: 'cindy:sandbox-window-paused', paused: false };
      await act(async () => {
        controller.message({ method: 'ui/notifications/initialized' });
        controller.message({ method: 'ui/notifications/sandbox-result-delivered' });
        controller.message({ method: 'ui/notifications/size-changed', params: { height: 420 } });
      });
      controller.resume.mockReturnValueOnce(resume.promise);
      await hide(true);
      expect(controller.suspend).toHaveBeenCalledExactlyOnceWith(true);
      if (outcome === 'expired at restore') {
        await act(async () => {
          vi.advanceTimersByTime(30_000);
          state.windowHiddenListeners.forEach(listener => listener(false));
        });
      } else await hide(false);
      expect(controller.resume).toHaveBeenCalledOnce();
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      if (outcome !== 'hidden again') await act(async () => release.resolve(true));
      expect(container.querySelector('iframe')).toBe(frame);
      expect(post).not.toHaveBeenCalledWith(unpause, expect.anything());
      if (outcome === 'owner changed') await act(async () => setDataOwnerGeneration('resume-owner', 2));
      if (outcome === 'hidden again') await hide(true);
      if (outcome === 'remounted') { await render('replacement'); await intersect(true); }

      await act(async () => {
        if (outcome === 'failure') resume.reject(new Error('IPC_TIMEOUT'));
        else resume.resolve();
      });
      if (outcome === 'success' || outcome === 'expired at restore') {
        expect(post.mock.calls.filter(([message]) => message.type === unpause.type && message.paused === false))
          .toEqual([[unpause, 'cindy-mcp-app://view-1']]);
        expect(container.querySelector('iframe')).toBe(frame);
      } else expect(post).not.toHaveBeenCalledWith(unpause, expect.anything());
      if (outcome === 'failure') {
        expect(controller.close).toHaveBeenCalledOnce();
        expect(post).not.toHaveBeenCalledWith({ type: 'cindy:sandbox-close-retained' }, expect.anything());
        await intersect(true);
        expect(state.controllers).toHaveLength(2);
      } else if (outcome === 'owner changed' || outcome === 'remounted') {
        expect(controller.close).toHaveBeenCalledOnce();
        expect(post).not.toHaveBeenCalledWith({ type: 'cindy:sandbox-close-retained' }, expect.anything());
        if (outcome === 'owner changed') {
          expect(state.controllers).toHaveLength(1);
          mcpApps.mockImplementation((_session, request) => request.op === 'wait-for-retention-release'
            ? new Promise(() => {}) : Promise.resolve({}));
          await intersect(true);
        }
        expect(state.controllers).toHaveLength(2);
        const newFrame = container.querySelector('iframe');
        expect(newFrame).not.toBeNull();
        expect(newFrame).not.toBe(frame);
        if (outcome === 'owner changed') {
          const next = state.controllers[1];
          await act(async () => {
            next.message({ method: 'ui/notifications/initialized' });
            next.message({ method: 'ui/notifications/sandbox-result-delivered' });
            next.message({ method: 'ui/notifications/size-changed', params: { height: 420 } });
          });
          await hide(true);
          expect(next.suspend).toHaveBeenCalledExactlyOnceWith(true);
          expect(container.querySelector('iframe')).toBe(newFrame);
          await hide(false);
          expect(next.resume).toHaveBeenCalledOnce();
          expect(container.querySelector('iframe')).toBe(newFrame);
        }
      } else expect(controller.close).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
    }
  },
);

it.each([false, true])('closes a hidden V2 card on same-account generation change and waits to reopen (expiry in same commit=%s)', async expires => {
  const previousOwner = getDataOwnerGeneration();
  setDataOwnerGeneration('same-owner', 1);
  const card = realRetentionCard(true);
  try {
    const frame = await card.open();
    const post = vi.spyOn(frame.contentWindow!, 'postMessage');
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await card.windowVisibility(true);
    expect(card.operations().filter(op => op === 'suspend' || op === 'resume')).toEqual(['suspend']);
    expect(card.operations()).toContain('wait-for-retention-release');
    expect(card.container.querySelector('iframe')).toBe(frame);
    await act(async () => {
      if (expires) vi.advanceTimersByTime(30_000);
      setDataOwnerGeneration('same-owner', 2);
    });
    expect(card.closed()).toEqual(['retention-view-1']);
    expect(card.teardowns()[0]).not.toHaveProperty('retentionRelease');
    expect(card.container.querySelector('iframe')).toBeNull();
    expect(post).not.toHaveBeenCalledWith({ type: 'cindy:sandbox-close-retained' }, expect.any(String));
    await card.intersect(true);
    expect(card.opened()).toBe(1);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    await card.windowVisibility(false);
    expect(card.opened()).toBe(2);
    expect(await card.ready(2)).not.toBe(frame);
    expect(card.closed()).toEqual(['retention-view-1']);
  } finally {
    await card.dispose();
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it.each([
  { owner: null, transition: 'signed out' },
  { owner: 'other-owner', transition: 'different account' },
  { owner: 'same-owner', transition: 'same account' },
])('keeps the legacy card mounted without an owner subscription ($transition)', async ({ owner }) => {
  const previousOwner = getDataOwnerGeneration();
  setDataOwnerGeneration('same-owner', 1);
  const subscribe = vi.spyOn(dataOwnerGeneration, 'subscribeDataOwnerGeneration');
  const card = realRetentionCard(false);
  try {
    const frame = await card.open();
    const operations = card.operations();
    await act(async () => setDataOwnerGeneration(owner, 2));
    expect(subscribe).not.toHaveBeenCalled();
    expect(card.operations()).toEqual(operations);
    expect(card.container.querySelector('iframe')).toBe(frame);
    expect(card.opened()).toBe(1);
    expect(card.closed()).toEqual([]);
  } finally {
    await card.dispose();
    subscribe.mockRestore();
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it.each([0, 2])('waits through a null owner snapshot after binding and reopens once on rollback (generation=%s)', async generation => {
  const previousOwner = getDataOwnerGeneration();
  setDataOwnerGeneration('account-a', 1);
  const card = realRetentionCard(true, undefined, undefined, true);
  try {
    const frame = await card.open();
    const post = vi.spyOn(frame.contentWindow!, 'postMessage');
    await card.windowVisibility(true);
    expect(card.operations()).toContain('wait-for-retention-release');
    await act(async () => setDataOwnerGeneration(null, generation));
    await card.windowVisibility(false);
    await card.intersect(true);
    expect(card.opened()).toBe(1);
    expect(card.closed()).toEqual(['retention-view-1']);
    expect(card.teardowns()[0]).not.toHaveProperty('retentionRelease');
    expect(card.container.querySelector('dialog, iframe')).toBeNull();
    expect(frame.isConnected).toBe(false);
    expect(post).not.toHaveBeenCalledWith({ type: 'cindy:sandbox-close-retained' }, expect.any(String));
    expect(post).not.toHaveBeenCalledWith({ type: 'cindy:sandbox-window-paused', paused: false }, expect.any(String));
    await act(async () => setDataOwnerGeneration('account-a', 1));
    expect(card.opened()).toBe(1);
    await card.intersect(true);
    expect(card.opened()).toBe(2);
    expect(await card.ready(2)).not.toBe(frame);
    expect(card.closed()).toEqual(['retention-view-1']);
  } finally {
    await card.dispose();
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it.each([
  { transition: true, replacement: 'new source' },
  { transition: true, replacement: 'new parent key' },
  { transition: false, replacement: 'new source' },
])('does not open old props after switching accounts (transition=$transition, $replacement)', async ({ transition, replacement }) => {
  const previousOwner = getDataOwnerGeneration();
  setDataOwnerGeneration('account-a', 1);
  const card = realRetentionCard(true, undefined, undefined, true);
  const expectBlocked = async () => {
    await card.windowVisibility(false);
    await card.intersect(true);
    expect(card.opened()).toBe(1);
    expect(card.closed()).toEqual(['retention-view-1']);
    expect(card.container.querySelector('dialog, iframe')).toBeNull();
  };
  try {
    const oldFrame = await card.open();
    if (transition) {
      await act(async () => setDataOwnerGeneration(null, 2));
      await expectBlocked();
    }
    await act(async () => setDataOwnerGeneration('account-b', transition ? 3 : 2));
    await expectBlocked();
    if (!transition) {
      await act(async () => setDataOwnerGeneration('account-a', 3));
      await expectBlocked();
    }
    await card.render('Form', replacement === 'new source' ? { sessionId: 'next-task' } : { key: 'next-card' });
    await card.intersect(true);
    expect(card.opened()).toBe(2);
    expect(await card.ready(2)).not.toBe(oldFrame);
    expect(card.closed()).toEqual(['retention-view-1']);
  } finally {
    await card.dispose();
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it.each([0, 2])('binds a newly mounted V2 card when the first account arrives (initial generation=%s)', async generation => {
  const previousOwner = getDataOwnerGeneration();
  setDataOwnerGeneration(null, generation);
  const card = realRetentionCard(true, undefined, undefined, true);
  try {
    await card.render();
    await card.intersect(true);
    const openedBeforeHydration = generation === 0 ? 1 : 0;
    expect(card.opened()).toBe(openedBeforeHydration);
    const oldFrame = generation === 0 ? await card.ready(1) : null;
    if (generation !== 0) {
      expect(card.container.querySelector('dialog, iframe')).toBeNull();
      await card.render('Form', { sessionId: 'next-task' });
      await card.intersect(true);
      expect(card.opened()).toBe(0);
    }
    await act(async () => setDataOwnerGeneration('account-a', generation + 1));
    expect(card.opened()).toBe(openedBeforeHydration);
    await card.intersect(true);
    expect(card.opened()).toBe(openedBeforeHydration + 1);
    expect(await card.ready(openedBeforeHydration + 1)).not.toBe(oldFrame);
    expect(card.closed()).toEqual(generation === 0 ? ['retention-view-1'] : []);
  } finally {
    await card.dispose();
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it.each([false, true])('reopens a retained session card every time its conversation is shown again (v2=%s)', async retentionV2 => {
  const card = realRetentionCard(retentionV2);
  const show = (sessionId: string) => card.renderNode(
    <RetainedSessionMessageStreams<RetainedStreamMetadata & { sessionId: string }>
      activeKey={sessionId}
      sessionId={sessionId}
      retainable
      streamProps={{ sessionId }}
      renderStream={props => props.sessionId === 'card-task'
        ? <McpAppCard sessionId="card-task" clientId="form" title="Form" plugin={{ name: 'Form' }} />
        : <p>{props.sessionId}</p>}
    />,
  );
  try {
    await show('card-task');
    await card.intersect(true);
    await card.ready(1);
    for (const view of [2, 3]) {
      await show('other-task');
      expect(card.closed()).toHaveLength(view - 1);
      await show('card-task');
      await card.intersect(true);
      await card.ready(view);
    }
  } finally { await card.dispose(); }
});

it('routes a local plugin view to a remote session target only when opening its resource', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
    observe(element: Element) { state.intersections.set(element, this.callback); }
    disconnect() {}
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const invoke = vi.fn(async (_session: string, input: { op: string }) =>
    input.op === 'open-resource' ? { viewId: 'plugin-view', transport: 'sandbox', prefersBorder: true } : {});
  vi.stubGlobal('electronAPI', { maker: { mcpApps: invoke } });
  state.deviceId = 'device-b';
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    const contextSource = { read: () => ({ context: { sessionId: 'task-b' } }), subscribe: () => () => {} };
    await act(async () => root.render(<McpAppCard sessionId="task-b" clientId="plugin:view" title="Plugin"
      source={{ instanceId: 'plugin', viewId: 'view' }} targetDeviceId="device-b" contextSource={contextSource} />));
    await act(async () => [...state.intersections.values()][0]([{ isIntersecting: true }]));
    expect(state.controllers).toHaveLength(1);
    const controller = state.controllers[0];
    expect(controller.open.mock.calls[0][0]).toMatchObject({
      cindy: { context: { sessionId: 'task-b', deviceId: 'device-b' } },
    });
    await controller.invoke('task-b', { op: 'open-resource', clientId: 'plugin:view', source: { instanceId: 'plugin', viewId: 'view' } });
    expect(invoke).toHaveBeenCalledWith('task-b', expect.objectContaining({
      op: 'open-resource', deviceId: 'device-b', source: { instanceId: 'plugin', viewId: 'view' },
    }));
    await controller.invoke('task-b', { op: 'poll', viewId: 'plugin-view', after: 0 });
    expect(invoke).toHaveBeenLastCalledWith('task-b', { op: 'poll', viewId: 'plugin-view', after: 0 });
    await controller.invoke('task-b', { op: 'teardown', viewId: 'plugin-view', alreadyNotified: true });
    expect(invoke).toHaveBeenLastCalledWith('task-b', { op: 'teardown', viewId: 'plugin-view', alreadyNotified: true });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
