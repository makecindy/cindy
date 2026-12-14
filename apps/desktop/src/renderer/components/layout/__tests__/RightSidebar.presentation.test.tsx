// @vitest-environment jsdom
import { createRef } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/features/right-sidebar/RightSidebarShell', () => ({
  RightSidebarShell: () => <button type="button" data-testid="retained-sidebar-control">Sidebar action</button>,
}));
import { SidebarPresentationContext } from '@/layout/sidebarPresentation';
import { RightSidebar, type RightSidebarHandle } from '../RightSidebar';
afterEach(cleanup);
it('commits native expansion without a second width transition or collapsed frame', () => {
  const ref = createRef<RightSidebarHandle>();
  const view = (requested: boolean, presented: boolean) => (
    <SidebarPresentationContext.Provider value={{ collapsed: presented, instant: true }}>
      <RightSidebar ref={ref} isCollapsed={requested} width={600} isMac
        sessionId="demo" workdir="" remoteHostId={null} />
    </SidebarPresentationContext.Provider>
  );
  const result = render(view(true, true));
  ref.current!.requestAnimateNextChange();
  result.rerender(view(false, true));
  expect(screen.getByLabelText('rightSidebar.ariaLabel').hasAttribute('data-pane-collapsed')).toBe(true);
  result.rerender(view(false, false));
  const aside = screen.getByLabelText('rightSidebar.ariaLabel');
  expect(aside.hasAttribute('data-pane-collapsed')).toBe(false);
  expect(aside.style.width).toBe('600px');
  expect(aside.className).not.toContain('transition-[width]');
});

it('makes the retained sidebar noninteractive until native presentation opens it', () => {
  const view = (requested: boolean, presented: boolean) => (
    <SidebarPresentationContext.Provider value={{ collapsed: presented, instant: true }}>
      <RightSidebar isCollapsed={requested} width={600} isMac
        sessionId="demo" workdir="" remoteHostId={null} />
    </SidebarPresentationContext.Provider>
  );
  const result = render(view(true, true));
  const pane = screen.getByLabelText('rightSidebar.ariaLabel');
  const control = screen.getByTestId('retained-sidebar-control');
  expect(control.closest('[inert]')).toBe(pane);
  expect(pane.getAttribute('aria-hidden')).toBe('true');

  result.rerender(view(false, true));
  expect(control.closest('[inert]')).toBe(pane);

  result.rerender(view(false, false));
  expect(screen.getByTestId('retained-sidebar-control')).toBe(control);
  expect(control.closest('[inert]')).toBeNull();
  expect(pane.getAttribute('aria-hidden')).toBeNull();

  result.rerender(view(true, false));
  expect(pane.hasAttribute('data-pane-collapsed')).toBe(false);
  expect(control.closest('[inert]')).toBe(pane);
  expect(pane.getAttribute('aria-hidden')).toBe('true');
});

it('blocks retained controls as soon as an animated close is requested', () => {
  vi.useFakeTimers();
  try {
    const ref = createRef<RightSidebarHandle>();
    const view = (collapsed: boolean) => (
      <RightSidebar ref={ref} isCollapsed={collapsed} width={600} isMac
        sessionId="demo" workdir="" remoteHostId={null} />
    );
    const result = render(view(false));
    const pane = screen.getByLabelText('rightSidebar.ariaLabel');
    const control = screen.getByTestId('retained-sidebar-control');
    expect(control.closest('[inert]')).toBeNull();

    ref.current!.requestAnimateNextChange();
    result.rerender(view(true));
    expect(pane.hasAttribute('data-pane-collapsed')).toBe(false);
    expect(control.closest('[inert]')).toBe(pane);

    act(() => vi.advanceTimersByTime(32));
    expect(pane.hasAttribute('data-pane-collapsed')).toBe(true);
    expect(screen.getByTestId('retained-sidebar-control')).toBe(control);
    expect(control.closest('[inert]')).toBe(pane);

    ref.current!.requestAnimateNextChange();
    result.rerender(view(false));
    expect(control.closest('[inert]')).toBe(pane);

    act(() => vi.advanceTimersByTime(32));
    expect(pane.hasAttribute('data-pane-collapsed')).toBe(false);
    expect(screen.getByTestId('retained-sidebar-control')).toBe(control);
    expect(control.closest('[inert]')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
