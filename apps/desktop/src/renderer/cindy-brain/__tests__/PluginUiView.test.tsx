// @vitest-environment jsdom
import { useEffect } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { type InstalledGhost } from '../../../shared/ghost';

const presenter = vi.hoisted(() => ({
  active: true,
  updates: [] as Array<Record<string, unknown>>,
  lastProps: null as Record<string, unknown> | null,
}));
vi.mock('@/components/chat/McpAppCard', () => ({ McpAppCard: (props: {
  contextSource: { read(): Record<string, unknown>; subscribe(changed: () => void): () => void };
  initialHeight?: unknown;
  revision?: string;
  panelHeightDiscriminator?: string;
  sizing?: string;
  onRevealStateChange?: (state: 'loading' | 'ready' | 'error') => void;
}) => {
  presenter.lastProps = props;
  useEffect(() => {
    if (presenter.active) return props.contextSource.subscribe(() => presenter.updates.push(props.contextSource.read()));
  }, [props.contextSource, presenter.active]);
  return null;
} }));
import { PluginUiView } from '../PluginUiView';

afterEach(() => { cleanup(); vi.useRealTimers(); presenter.active = true; presenter.updates = []; presenter.lastProps = null; });
const ghost: InstalledGhost = { enabled: true, dir: '/fixture',
  approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'planner', name: 'Planner',
    kind: 'chip', entry: 'main.js', version: '1', tools: [], mcpApps: {
      ui: { resources: [{ uri: 'ui://view', file: 'view.html' }], tools: {} },
      host: { views: [{ id: 'view', title: 'View', resourceUri: 'ui://view', scope: 'task' }], capabilities: ['context'] },
    } } };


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

it('forwards declared resource initialHeight, sizing, and reveal callback to McpAppCard', () => {
  const onRevealStateChange = vi.fn();
  const withInitialHeight: InstalledGhost = {
    ...ghost,
    manifest: {
      ...ghost.manifest,
      mcpApps: {
        ui: { resources: [{ uri: 'ui://view', file: 'view.html', initialHeight: 184 }], tools: {} },
        host: { views: [{ id: 'view', title: 'View', resourceUri: 'ui://view', scope: 'task' }], capabilities: ['context'] },
      },
    },
  };
  const view = render(
    <PluginUiView
      ghost={withInitialHeight}
      viewId="view"
      sessionId="task"
      chrome="panel"
      sizing="popover"
      input={{ fixed: 'same', value: 'item-a' }}
      onRevealStateChange={onRevealStateChange}
    />,
  );
  expect(presenter.lastProps?.initialHeight).toBe(184);
  expect(presenter.lastProps?.revision).toBe('one');
  expect(presenter.lastProps?.sizing).toBe('popover');
  expect(presenter.lastProps?.onRevealStateChange).toBe(onRevealStateChange);
  const keyA = presenter.lastProps?.panelHeightDiscriminator;
  expect(keyA).toBe('{"fixed":"same","value":"item-a"}');

  view.rerender(
    <PluginUiView
      ghost={withInitialHeight}
      viewId="view"
      sessionId="task"
      chrome="panel"
      sizing="popover"
      input={{ value: 'item-a', fixed: 'same' }}
      onRevealStateChange={onRevealStateChange}
    />,
  );
  expect(presenter.lastProps?.panelHeightDiscriminator).toBe(keyA);

  view.rerender(
    <PluginUiView
      ghost={{ ...withInitialHeight, approval: { state: 'approved', revision: 'two' } }}
      viewId="view"
      sessionId="task"
      chrome="panel"
      sizing="popover"
      input={{ fixed: 'same', value: 'item-b' }}
      onRevealStateChange={onRevealStateChange}
    />,
  );
  expect(presenter.lastProps?.revision).toBe('two');
  expect(presenter.lastProps?.panelHeightDiscriminator).toBe('{"fixed":"same","value":"item-b"}');
  expect(presenter.lastProps?.panelHeightDiscriminator).not.toBe(keyA);
});
