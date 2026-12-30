// @vitest-environment jsdom
import { createRef, useEffect, type Ref } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { type InstalledGhost } from '../../../shared/ghost';

const presenter = vi.hoisted(() => ({ active: true, updates: [] as Array<Record<string, unknown>>,
  card: undefined as undefined | { deviceId?: string; targetDeviceId?: string; sessionId?: string | null },
  source: undefined as undefined | { read(): Record<string, unknown>; subscribe(changed: () => void): () => void } }));
vi.mock('@/components/chat/McpAppCard', () => ({ McpAppCard: ({ contextSource, deviceId, targetDeviceId, sessionId, sidebarHeight, sidebarHeightPreview, sidebarHeightCommitVersion, sidebarViewportRef, source }: {
  contextSource: { read(): Record<string, unknown>; subscribe(changed: () => void): () => void };
  deviceId?: string; targetDeviceId?: string; sessionId?: string | null;
  sidebarHeight?: number;
  sidebarHeightPreview?: boolean;
  sidebarHeightCommitVersion?: number;
  sidebarViewportRef?: Ref<HTMLDivElement>;
  source: { messageActionId?: string };
}) => {
  presenter.card = { deviceId, targetDeviceId, sessionId };
  presenter.source = contextSource;
  useEffect(() => {
    if (presenter.active) return contextSource.subscribe(() => presenter.updates.push(contextSource.read()));
  }, [contextSource, presenter.active]);
  return sidebarViewportRef ? <div ref={sidebarViewportRef} style={{ height: sidebarHeight }} data-preview={String(sidebarHeightPreview)} data-commit={String(sidebarHeightCommitVersion)} data-action-id={source.messageActionId} /> : null;
} }));
import { PluginUiView } from '../PluginUiView';

afterEach(() => { cleanup(); vi.useRealTimers(); presenter.active = true; presenter.updates = []; presenter.card = undefined; presenter.source = undefined; });
const ghost: InstalledGhost = { enabled: true, dir: '/fixture',
  approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'planner', name: 'Planner',
    kind: 'chip', entry: 'main.js', version: '1', tools: [], mcpApps: {
      ui: { resources: [{ uri: 'ui://view', file: 'view.html' }], tools: {} },
      host: { views: [{ id: 'view', title: 'View', resourceUri: 'ui://view', scope: 'task' }], capabilities: ['context'] },
    } } };


it('forwards the sidebar viewport and height alongside the message action source', () => {
  const viewport = createRef<HTMLDivElement>();
  const view = (height: number, preview = false, commitVersion = 0) => <PluginUiView ghost={ghost} viewId="view" sessionId="task" sizing="sidebar-section"
    sidebarHeight={height} sidebarHeightPreview={preview} sidebarHeightCommitVersion={commitVersion} sidebarViewportRef={viewport} messageActionId="reply-action" />;
  const { rerender } = render(view(280, true, 1));
  const mountedViewport = viewport.current;
  expect(mountedViewport?.style.height).toBe('280px');
  expect(mountedViewport?.dataset.preview).toBe('true');
  expect(mountedViewport?.dataset.commit).toBe('1');
  expect(mountedViewport?.dataset.actionId).toBe('reply-action');
  rerender(view(360, false, 2));
  expect(viewport.current).toBe(mountedViewport);
  expect(viewport.current?.style.height).toBe('360px');
  expect(viewport.current?.dataset.preview).toBe('false');
  expect(viewport.current?.dataset.commit).toBe('2');
});

it('coalesces streaming content, flushes completion, and skips unchanged message values', () => {
  vi.useFakeTimers();
  const view = (content: string, isStreaming: boolean) => <PluginUiView ghost={ghost} viewId="view" sessionId="task"
    context={() => ({ message: { clientId: 'message', role: 'assistant', content, isStreaming } })} />;
  const h = render(view('', true));
  for (let token = 1; token <= 10; token++) {
    h.rerender(view('x'.repeat(token), true));
    act(() => vi.advanceTimersByTime(16));
  }
  expect(presenter.updates.length).toBeLessThanOrEqual(2);
  h.rerender(view('Completed', false));
  expect(presenter.updates.at(-1)).toMatchObject({ context: { message: { content: 'Completed', isStreaming: false } } });
  const count = presenter.updates.length;
  for (let render = 0; render < 10; render++) h.rerender(view('Completed', false));
  act(() => vi.runAllTimers());
  expect(presenter.updates).toHaveLength(count);
});

it('does no context work without a visible presenter and cancels a pending update on release', () => {
  vi.useFakeTimers(); presenter.active = false;
  const context = vi.fn(() => ({ message: { content: 'Streaming', isStreaming: true } }));
  const view = () => <PluginUiView ghost={ghost} viewId="view" sessionId="task" context={context} />;
  const h = render(view());
  h.rerender(view());
  expect(context).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  presenter.active = true; h.rerender(view());
  context.mockReturnValue({ message: { content: 'Next', isStreaming: true } });
  h.rerender(<PluginUiView ghost={ghost} viewId="view" sessionId="task" context={() => context()} />);
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  h.unmount(); const count = presenter.updates.length;
  act(() => vi.runAllTimers());
  expect(presenter.updates).toHaveLength(count);
});

it('passes the remote target device and session context to the plugin card without local selection', () => {
  render(<PluginUiView ghost={ghost} viewId="view" sessionId="remote-task" deviceId="device-b" />);
  expect(presenter.card).toEqual({ deviceId: 'device-b', targetDeviceId: 'device-b', sessionId: 'remote-task' });
  expect(presenter.source?.read()).toMatchObject({
    context: { sessionId: 'remote-task', deviceId: 'device-b' }, selection: '',
  });
});
