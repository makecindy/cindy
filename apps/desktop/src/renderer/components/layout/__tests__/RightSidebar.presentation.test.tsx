// @vitest-environment jsdom
import { createRef } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/features/right-sidebar/RightSidebarShell', () => ({ RightSidebarShell: () => null }));
import { PaneFillProvider } from '@/layout/panePlacement';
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

it('fills its allocated cell without fixed width or horizontal chat maxWidth when PaneFill is active', () => {
  const ref = createRef<RightSidebarHandle>();
  const view = (collapsed: boolean) => (
    <PaneFillProvider value>
      <RightSidebar
        ref={ref}
        isCollapsed={collapsed}
        width={360}
        isMac
        sessionId="demo"
        workdir=""
        remoteHostId={null}
      />
    </PaneFillProvider>
  );
  const result = render(view(false));
  const aside = screen.getByLabelText('rightSidebar.ariaLabel');
  expect(aside.style.width).toBe('');
  expect(aside.style.maxWidth).toBe('');
  expect(aside.className).toContain('w-full');
  expect(aside.className).toContain('h-full');
  expect(aside.className).toContain('flex-1');

  ref.current!.requestAnimateNextChange();
  result.rerender(view(true));
  expect(aside.hasAttribute('data-pane-collapsed')).toBe(true);
  expect(aside.getAttribute('aria-hidden')).toBe('true');
  expect(aside.hasAttribute('inert')).toBe(true);
  expect(aside.className).toContain('w-0');
  expect(aside.className).toContain('h-0');
  expect(aside.className).toContain('flex-none');
  expect(aside.className).not.toContain('flex-1');
  expect(aside.className).not.toContain('transition-[width]');

  result.rerender(view(false));
  expect(aside.hasAttribute('data-pane-collapsed')).toBe(false);
  expect(aside.hasAttribute('inert')).toBe(false);
  expect(aside.style.width).toBe('');
  expect(aside.style.maxWidth).toBe('');
  expect(aside.className).toContain('w-full');
  expect(aside.className).toContain('h-full');
  expect(aside.className).toContain('flex-1');
  expect(aside.classList.contains('w-0')).toBe(false);
  expect(aside.classList.contains('h-0')).toBe(false);
});
