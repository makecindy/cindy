// @vitest-environment jsdom
import { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultLayout, ensureTabGroupPane, type Layout } from '../../../shared/layoutTree';
import { BuiltinPanelBridgeProvider } from '../../panels/BuiltinPanelBridge';
import { __resetBuiltinPanelsForTest } from '../../panels/builtinPanels';
import { __resetPanelRegistryForTest, registerPanelKind } from '../../panels/registry';
import { LayoutRoot } from '../LayoutRoot';
import { usePanelMaximize } from '../panelMaximize';
import { usePaneVisible } from '../panePlacement';

vi.mock('../../cindy-brain/ghostPanels', () => ({
  ensureGhostPanelsRegistered: () => undefined,
  useGhostPanelsSync: () => 0,
}));

let layout: Layout;
const setLayout = vi.fn(async () => undefined);
let mounts: Record<string, number>;
function Panel({ id }: { id: string }) {
  const maximize = usePanelMaximize();
  const visible = usePaneVisible();
  useEffect(() => { mounts[id] = (mounts[id] ?? 0) + 1; }, [id]);
  return <section data-testid={id} data-visible={visible}>
    <textarea aria-label={id} defaultValue={'unsaved-' + id} />
    {id === 'bottom' && <button onClick={() => maximize?.toggle('tab-group:bottom')}>Toggle bottom</button>}
  </section>;
}
const ancestors = (el: HTMLElement) => {
  const result: Element[] = [];
  for (let parent = el.parentElement; parent; parent = parent.parentElement) result.push(parent);
  return result;
};
function View({ maximized = false }: { maximized?: boolean }) {
  return <BuiltinPanelBridgeProvider value={{ sessionList: null, chatMain: <Panel id="chat" />, rightTabs: <Panel id="right" /> }}>
    <LayoutRoot rightTabsMaximized={maximized} sidebarExpansionReady={false} />
  </BuiltinPanelBridgeProvider>;
}
beforeEach(() => {
  mounts = {};
  layout = ensureTabGroupPane(createDefaultLayout(), 'bottom').layout;
  setLayout.mockClear();
  registerPanelKind({ kind: 'tab-group:bottom', Component: () => <Panel id="bottom" />, collapseMemory: 'none' });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    layout: { getStateSync: () => ({ layout }), set: setLayout, onChanged: () => () => undefined },
  };
});
afterEach(() => {
  cleanup();
  __resetPanelRegistryForTest();
  __resetBuiltinPanelsForTest();
  vi.useRealTimers();
});

describe('native pane maximize preserves the mounted tree', () => {
  it.each(['right', 'left'])('right-tabs positioned on the %s fills the root without remounting siblings', (position) => {
    if (position === 'left' && layout.content.type === 'split') layout.content.children.reverse();
    const beforeTree = JSON.stringify(layout);
    const view = render(<View />);
    const nodes = ['chat', 'right', 'bottom'].map(id => screen.getByTestId(id));
    const parents = nodes.map(ancestors);
    const column = document.querySelector('[data-layout-root-child-id="chat-column"]')!;
    const right = document.querySelector('[data-layout-root-child-id="right"]')!;
    for (let cycle = 0; cycle < 2; cycle++) {
      view.rerender(<View maximized />);
      expect(column.getAttribute('aria-hidden')).toBe('true');
      expect(column.hasAttribute('inert')).toBe(true);
      expect(column.className).toContain('w-0');
      expect(right.className).toContain('flex-1');
      expect(screen.getByTestId('bottom').dataset.visible).toBe('false');
      expect(screen.getByTestId('right').dataset.visible).toBe('true');
      expect(screen.queryAllByTestId('layout-divider')).toHaveLength(0);
      view.rerender(<View />);
      expect(column.hasAttribute('inert')).toBe(false);
      expect(screen.getByTestId('bottom').dataset.visible).toBe('true');
      nodes.forEach((node, i) => {
        expect(screen.getByTestId(node.dataset.testid!)).toBe(node);
        expect(ancestors(node)).toEqual(parents[i]);
      });
    }
    expect(mounts).toEqual({ chat: 1, right: 1, bottom: 1 });
    expect(JSON.stringify(layout)).toBe(beforeTree);
    expect(setLayout).not.toHaveBeenCalled();
  });

  it('bottom-pane maximize also keeps root wrappers and all inputs mounted', () => {
    render(<View />);
    const right = screen.getByTestId('right');
    const parents = ancestors(right);
    const draft = screen.getByRole('textbox', { name: 'bottom' }) as HTMLTextAreaElement;
    fireEvent.change(draft, { target: { value: 'edited draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Toggle bottom' }));
    expect(right.dataset.visible).toBe('false');
    expect(screen.getByTestId('chat').dataset.visible).toBe('false');
    expect(screen.getByTestId('bottom').dataset.visible).toBe('true');
    expect(document.querySelector('[data-layout-root-child-id="right"]')?.hasAttribute('inert')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Toggle bottom' }));
    expect(ancestors(right)).toEqual(parents);
    expect(right.dataset.visible).toBe('true');
    expect(screen.getByRole('textbox', { name: 'bottom' })).toBe(draft);
    expect(draft.value).toBe('edited draft');
    expect(mounts).toEqual({ chat: 1, right: 1, bottom: 1 });
  });

  it('does not persist temporary maximized geometry during resize settling', () => {
    vi.useFakeTimers();
    render(<View maximized />);
    vi.spyOn(screen.getByTestId('layout-root-content'), 'getBoundingClientRect').mockReturnValue({ width: 320 } as DOMRect);
    act(() => { window.dispatchEvent(new Event('resize')); vi.advanceTimersByTime(1000); });
    expect(setLayout).not.toHaveBeenCalled();
  });
});
