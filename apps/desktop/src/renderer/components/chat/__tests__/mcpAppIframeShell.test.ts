// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createMcpAppIframeShell } from '../mcpAppIframeShell';

const sandboxOrigin = 'cindy-mcp-app://app';
const cleanup = new Set<() => void>();

afterEach(() => {
  cleanup.forEach(dispose => dispose());
  cleanup.clear();
});

function fixture(interactive?: boolean) {
  const container = document.body.appendChild(document.createElement('div'));
  const callbacks = {
    onLoad: vi.fn(),
    onPetNotice: vi.fn(),
    onNotification: vi.fn(),
    onProxyReady: vi.fn(),
    onProxyRpc: vi.fn(),
  };
  const shell = createMcpAppIframeShell(window, {
    viewId: 'app', title: 'App', scheme: 'dark', backdrop: 'transparent', interactive, ...callbacks,
  });
  cleanup.add(() => { shell.dispose(); container.remove(); });
  shell.mount(container);
  const frame = container.querySelector('iframe')!;
  const source = frame.contentWindow!;
  const receive = (data: unknown, origin = sandboxOrigin, sender = source) => {
    window.dispatchEvent(new MessageEvent('message', { source: sender, origin, data }));
  };
  return { shell, frame, source, receive, ...callbacks };
}

it('routes the wrapper notifications in arrival order and ignores another frame at the same origin', () => {
  const { receive, onNotification, onProxyRpc, onProxyReady } = fixture();
  const notices = [
    { method: 'ui/notifications/sandbox-resource-loaded' },
    { method: 'ui/notifications/sandbox-handshake-started' },
    { method: 'ui/notifications/initialized' },
    { method: 'ui/notifications/sandbox-result-delivered' },
    { method: 'ui/notifications/sandbox-initial-tool-active', params: { active: true } },
    { method: 'ui/notifications/size-changed', params: { height: 398 } },
    { method: 'ui/notifications/host-context-changed', params: { displayMode: 'fullscreen' } },
    { method: 'ui/notifications/sandbox-interaction' },
    { method: 'ui/notifications/sandbox-escape' },
    { method: 'ui/notifications/sandbox-hidden-activity' },
    { method: 'ui/notifications/sandbox-failed', params: { code: 'MCP_PLUGIN_UNAVAILABLE' } },
  ].map(notice => ({ jsonrpc: '2.0', ...notice }));
  for (const notice of notices) {
    receive(notice, sandboxOrigin, window);
    receive(notice);
  }
  expect(onNotification.mock.calls).toEqual(notices.map(notice => [notice]));
  expect(onProxyRpc).not.toHaveBeenCalled();
  expect(onProxyReady).not.toHaveBeenCalled();
});

it('requires the wrapper origin for resource and retention signals and accepts the legacy proxy handshake separately', () => {
  const { receive, onNotification, onProxyReady, onProxyRpc } = fixture();
  for (const origin of ['null', 'cindy-mcp-app://app-view', 'cindy-mcp-app://another-view']) {
    for (const method of ['sandbox-resource-loaded', 'sandbox-initial-tool-active', 'sandbox-interaction', 'sandbox-hidden-activity']) {
      receive({ jsonrpc: '2.0', method: `ui/notifications/${method}`, params: { active: true } }, origin);
    }
  }
  receive({ jsonrpc: '2.0', method: 'ui/notifications/sandbox-initial-tool-active', params: { active: 'true' } });
  expect(onNotification).not.toHaveBeenCalled();
  const initialized = { jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} };
  const ready = { jsonrpc: '2.0', method: 'ui/notifications/sandbox-proxy-ready', params: {} };
  const rpc = { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'form/save' } };
  receive(ready, 'null', window);
  expect(onProxyReady).not.toHaveBeenCalled();
  receive(ready, 'null');
  receive(initialized, 'null');
  receive(rpc, 'null');
  expect(onProxyReady).toHaveBeenCalledExactlyOnceWith('cindy-mcp-app://app-view/resource');
  expect(onNotification).toHaveBeenCalledExactlyOnceWith(initialized);
  expect(onProxyRpc).toHaveBeenCalledExactlyOnceWith(rpc);
});

it('sends controls in order to the exact wrapper origin and keeps replies alive until close completes', () => {
  const { frame, source, shell, receive, onLoad, onProxyRpc } = fixture();
  const postMessage = vi.spyOn(source, 'postMessage');
  expect(frame.getAttribute('src')).toBe('cindy-mcp-app://app/sandbox?scheme=dark');
  expect(frame.style.opacity).toBe('0');
  expect(frame.style.pointerEvents).toBe('none');
  frame.dispatchEvent(new Event('load'));
  frame.dispatchEvent(new Event('load'));
  expect(onLoad).toHaveBeenCalledOnce();
  shell.reveal();
  expect(frame.style.opacity).toBe('1');
  expect(frame.style.pointerEvents).toBe('auto');

  shell.send({ type: 'cindy:sandbox-color-scheme', scheme: 'light' });
  shell.send({ type: 'cindy:sandbox-window-paused', paused: true });
  shell.send({ type: 'cindy:sandbox-close-retained' });
  shell.hideForClose();
  const teardown = { jsonrpc: '2.0', method: 'ui/resource-teardown', id: 41 } as const;
  shell.postProxyRpc(teardown);
  expect(postMessage.mock.calls).toEqual([
    [{ type: 'cindy:sandbox-color-scheme', scheme: 'light' }, sandboxOrigin],
    [{ type: 'cindy:sandbox-window-paused', paused: true }, sandboxOrigin],
    [{ type: 'cindy:sandbox-close-retained' }, sandboxOrigin],
    [teardown, '*'],
  ]);
  expect(frame.isConnected).toBe(true);
  expect(frame.style.opacity).toBe('0');
  expect(frame.style.pointerEvents).toBe('none');
  expect(frame.inert).toBe(true);
  const reply = { jsonrpc: '2.0', id: teardown.id, result: {} };
  receive(reply);
  shell.dispose();
  receive(reply);
  expect(frame.isConnected).toBe(false);
  expect(onProxyRpc).toHaveBeenCalledExactlyOnceWith(reply);
});

it('keeps the pet shell inert and accepts only typed pet messages from its own origin', () => {
  const { frame, source, shell, receive, onPetNotice, onProxyRpc } = fixture(false);
  const post = vi.spyOn(source, 'postMessage');
  shell.reveal();
  expect(frame.tabIndex).toBe(-1);
  expect(frame.inert).toBe(true);
  expect(frame.style.pointerEvents).toBe('none');
  expect(frame.style.opacity).toBe('1');
  expect(frame.style.backgroundColor).toBe('transparent');

  const command = { type: 'cindy:composer-pet', version: 1, event: { kind: 'tap' } } as const;
  shell.send(command);
  expect(post).toHaveBeenCalledExactlyOnceWith(command, sandboxOrigin);

  const position = { type: 'cindy:pet-position', left: 20, lift: 15, settled: true };
  const visibility = { type: 'cindy:pet-visibility', visible: false };
  for (const message of [position, visibility]) {
    receive(message, 'null');
    receive(message, sandboxOrigin, window);
  }
  receive({ ...position, left: Infinity });
  receive({ ...position, lift: '15' });
  receive({ ...visibility, visible: 'false' });
  expect(onPetNotice).not.toHaveBeenCalled();
  receive(position);
  receive(visibility);
  expect(onPetNotice.mock.calls).toEqual([[position], [visibility]]);
  expect(onProxyRpc).not.toHaveBeenCalled();
});
