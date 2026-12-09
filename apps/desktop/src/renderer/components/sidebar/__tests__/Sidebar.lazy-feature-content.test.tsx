// @vitest-environment jsdom

import { useContext, useMemo, type ReactNode } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FeatureSidebarSlotProvider,
  useOwnTopNavScrollableRows,
  useRegisterSidebarUpper,
} from '@/features/feature-context';
import type { SidebarPeekState } from '@/hooks/useSidebarPeek';
import { Sidebar } from '../Sidebar';
import { SidebarOverlayVisibilityContext } from '../sidebarOverlayVisibility';

const mocks = vi.hoisted(() => ({
  isSecondaryWindow: true,
}));

vi.mock('@/lib/secondaryWindow', () => ({
  isSecondaryWindow: () => mocks.isSecondaryWindow,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/hooks/useMacFullscreen', () => ({
  useMacFullscreen: () => ({ isMac: true, isFullscreen: false }),
}));

vi.mock('@/features/cc-agent/sidebar/conversationSearchContext', () => ({
  ConversationSearchProvider: ({ children }: { children: ReactNode }) => (
    <div data-testid="conversation-search-provider">{children}</div>
  ),
}));

vi.mock('../SidebarTopNav', () => ({
  SidebarTopNav: () => <div data-testid="sidebar-top-nav" />,
}));

vi.mock('../UpdateBanner', () => ({
  UpdateBanner: () => null,
}));

vi.mock('../UserInfoSection', () => ({
  UserInfoSection: () => null,
}));

vi.mock('@/components/title-bar/ChromeIconButton', () => ({
  ChromeIconButton: ({ tooltip: _tooltip, tooltipSide: _side, ...props }: Record<string, unknown>) => (
    <button type="button" {...props} />
  ),
}));

function UpperProbe() {
  const showOverlays = useContext(SidebarOverlayVisibilityContext);
  return <div data-testid="sidebar-upper">{showOverlays ? 'Overlays visible' : 'Overlays hidden'}</div>;
}

function RegisterUpper({ ownsTopNav = false }: { ownsTopNav?: boolean }) {
  const upper = useMemo(() => <UpperProbe />, []);
  useRegisterSidebarUpper(upper);
  useOwnTopNavScrollableRows(ownsTopNav);
  return null;
}

interface HarnessProps {
  isCollapsed: boolean;
  isRail?: boolean;
  peekState?: SidebarPeekState | null;
  forceMountFeatureContent?: boolean;
  ownsTopNav?: boolean;
}

function Harness({
  isCollapsed,
  isRail = false,
  peekState = null,
  forceMountFeatureContent = false,
  ownsTopNav = false,
}: HarnessProps) {
  return (
    <FeatureSidebarSlotProvider isCollapsed={peekState != null ? false : isCollapsed || isRail}>
      <RegisterUpper ownsTopNav={ownsTopNav} />
      <Sidebar
        isCollapsed={isCollapsed}
        isRail={isRail}
        peekState={peekState}
        forceMountFeatureContent={forceMountFeatureContent}
      />
    </FeatureSidebarSlotProvider>
  );
}

describe('Sidebar secondary-window lazy feature content', () => {
  beforeEach(() => {
    mocks.isSecondaryWindow = true;
  });

  it('hides overlays while the main sidebar closes and restores eligibility when docked', () => {
    mocks.isSecondaryWindow = false;
    const view = render(<Harness isCollapsed peekState="peeking" />);
    const upper = screen.getByTestId('sidebar-upper');
    expect(upper.textContent).toBe('Overlays visible');

    view.rerender(<Harness isCollapsed peekState="peekClosing" />);
    expect(upper.textContent).toBe('Overlays hidden');
    view.rerender(<Harness isCollapsed />);
    expect(screen.getByTestId('sidebar-upper')).toBe(upper);
    expect(upper.textContent).toBe('Overlays hidden');

    view.rerender(<Harness isCollapsed={false} peekState="pinning" />);
    expect(upper.textContent).toBe('Overlays visible');
    view.rerender(<Harness isCollapsed={false} />);
    expect(upper.textContent).toBe('Overlays visible');
  });

  it('does not mount hidden task-list content until a secondary sidebar expands', () => {
    const view = render(<Harness isCollapsed />);

    expect(screen.queryByTestId('conversation-search-provider')).toBeNull();
    expect(screen.queryByTestId('sidebar-upper')).toBeNull();

    view.rerender(<Harness isCollapsed={false} />);

    expect(screen.getByTestId('conversation-search-provider')).toBeTruthy();
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();
  });

  it('unmounts the task-list content when the secondary sidebar is hidden again', () => {
    const view = render(<Harness isCollapsed={false} />);
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();

    view.rerender(<Harness isCollapsed />);
    expect(screen.queryByTestId('sidebar-upper')).toBeNull();

    view.rerender(<Harness isCollapsed={false} />);
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();
  });

  it('contains upper-slot render crashes inside Sidebar and recovers on retry or reset key change', () => {
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.isSecondaryWindow = false;
    let shouldCrash = true;
    let parentMounts = 0;

    function VolatileUpper({ version }: { version: number }) {
      void version;
      if (shouldCrash) throw new Error('sidebar row crash');
      return <div data-testid="recovered-upper" />;
    }

    function RegisterVolatileUpper({ version }: { version: number }) {
      const upper = useMemo(() => <VolatileUpper version={version} />, [version]);
      useRegisterSidebarUpper(upper);
      return null;
    }

    function Shell({ resetKey, version }: { resetKey: string; version: number }) {
      useMemo(() => {
        parentMounts += 1;
      }, []);
      return (
        <FeatureSidebarSlotProvider isCollapsed={false}>
          <RegisterVolatileUpper version={version} />
          <div data-testid="shell-sibling">alive</div>
          <Sidebar isCollapsed={false} contentErrorResetKey={resetKey} />
        </FeatureSidebarSlotProvider>
      );
    }

    try {
      const view = render(<Shell resetKey="/cc-agent/a" version={1} />);
      expect(parentMounts).toBe(1);
      expect(screen.getByTestId('shell-sibling')).toBeTruthy();
      expect(screen.getByTestId('sidebar-top-nav')).toBeTruthy();
      expect(screen.getByText('appError.title')).toBeTruthy();

      shouldCrash = false;
      fireEvent.click(screen.getByRole('button', { name: 'appError.reload' }));
      expect(screen.getByTestId('recovered-upper')).toBeTruthy();
      expect(parentMounts).toBe(1);

      shouldCrash = true;
      view.rerender(<Shell resetKey="/cc-agent/b" version={2} />);
      expect(screen.getByText('appError.title')).toBeTruthy();
      expect(screen.getByTestId('shell-sibling')).toBeTruthy();

      shouldCrash = false;
      view.rerender(<Shell resetKey="/cc-agent/c" version={3} />);
      expect(screen.getByTestId('recovered-upper')).toBeTruthy();
      expect(parentMounts).toBe(1);
    } finally {
      silence.mockRestore();
    }
  });

  it('keeps feature content mounted in a secondary rail sidebar', () => {
    render(<Harness isCollapsed={false} isRail />);

    expect(screen.getByTestId('conversation-search-provider')).toBeTruthy();
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();
  });

  it('keeps the feature owner mounted for a hidden new-task sidebar', () => {
    render(<Harness isCollapsed forceMountFeatureContent />);

    expect(screen.getByTestId('conversation-search-provider')).toBeTruthy();
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();
  });

  it.each<SidebarPeekState>(['peeking', 'peekClosing', 'pinning'])(
    'keeps feature content mounted while the secondary sidebar is %s',
    (peekState) => {
      render(<Harness isCollapsed peekState={peekState} />);

      expect(screen.getByTestId('conversation-search-provider')).toBeTruthy();
      expect(screen.getByTestId('sidebar-upper')).toBeTruthy();
    },
  );

  it("preserves the primary window's collapsed mounting behavior", () => {
    mocks.isSecondaryWindow = false;

    render(<Harness isCollapsed />);

    expect(screen.getByTestId('conversation-search-provider')).toBeTruthy();
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();
  });

  it('sends visible sidebar width, deduplicates it and clears material on unmount', () => {
    const previous = window.electronAPI;
    const send = vi.fn();
    let notify = () => {};
    let rect = { left: 0, right: 260, height: 800 };
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(() => rect as DOMRect);
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { notify = callback; }
      observe() {}
      disconnect() {}
    });
    window.electronAPI = { ...previous, platform: 'darwin',
      theme: { ...previous?.theme, setSidebarWidth: send } } as typeof previous;
    const view = render(<Harness isCollapsed={false} />);
    try {
      expect(send).toHaveBeenLastCalledWith(260);
      expect(document.documentElement.style.getPropertyValue('--sidebar-visible-width')).toBe('260px');
      act(() => notify());
      expect(send).toHaveBeenCalledTimes(1);
      rect = { left: 0, right: 78, height: 800 };
      act(() => notify());
      expect(send).toHaveBeenLastCalledWith(78);
      rect = { left: -200, right: 60, height: 800 };
      act(() => notify());
      expect(send).toHaveBeenLastCalledWith(60);
      rect = { left: -260, right: 0, height: 800 };
      act(() => notify());
      expect(send).toHaveBeenLastCalledWith(0);
      expect(document.documentElement.style.getPropertyValue('--sidebar-visible-width')).toBe('0px');
    } finally {
      view.unmount();
      window.electronAPI = previous;
      bounds.mockRestore();
      vi.unstubAllGlobals();
    }
    expect(send).toHaveBeenLastCalledWith(0);
    expect(document.documentElement.style.getPropertyValue('--sidebar-visible-width')).toBe('');
  });

  it('ignores bubbled child transitions and avoids post-write getAnimations during own transitions', () => {
    const previous = window.electronAPI;
    const send = vi.fn();
    let rect = { left: 0, right: 260, height: 800 };
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(() => rect as DOMRect);
    const getAnimations = vi.fn(() => [{ playState: 'running' }]);
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    }));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    window.electronAPI = { ...previous, platform: 'darwin',
      theme: { ...previous?.theme, setSidebarWidth: send } } as typeof previous;
    const view = render(<Harness isCollapsed={false} />);
    try {
      const aside = view.container.querySelector('aside')!;
      Object.defineProperty(aside, 'getAnimations', { configurable: true, value: getAnimations });
      const child = aside.querySelector('div')!;

      const childTransition = new Event('transitionrun', { bubbles: true });
      Object.defineProperty(childTransition, 'propertyName', { value: 'width' });
      child.dispatchEvent(childTransition);
      child.dispatchEvent(new Event('animationstart', { bubbles: true }));
      expect(rafCallbacks).toHaveLength(0);

      const colorTransition = new Event('transitionrun', { bubbles: true });
      Object.defineProperty(colorTransition, 'propertyName', { value: 'background-color' });
      aside.dispatchEvent(colorTransition);
      expect(rafCallbacks).toHaveLength(0);

      const widthRun = new Event('transitionrun', { bubbles: true });
      Object.defineProperty(widthRun, 'propertyName', { value: 'width' });
      aside.dispatchEvent(widthRun);
      expect(rafCallbacks).toHaveLength(1);

      rect = { left: 0, right: 140, height: 800 };
      act(() => rafCallbacks.shift()!(16));
      expect(document.documentElement.style.getPropertyValue('--sidebar-visible-width')).toBe('140px');
      expect(getAnimations).not.toHaveBeenCalled();

      const widthEnd = new Event('transitionend', { bubbles: true });
      Object.defineProperty(widthEnd, 'propertyName', { value: 'width' });
      rect = { left: 0, right: 0, height: 800 };
      aside.dispatchEvent(widthEnd);
      expect(document.documentElement.style.getPropertyValue('--sidebar-visible-width')).toBe('0px');
      expect(window.cancelAnimationFrame).toHaveBeenCalled();
    } finally {
      view.unmount();
      window.electronAPI = previous;
      bounds.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('shows the inbox toggle in the top row only for the task list, outside the rail', () => {
    mocks.isSecondaryWindow = false;
    localStorage.removeItem('sidebar.taskListMode');
    localStorage.removeItem('featureIntro.taskInbox.seen');
    const intro = () => document.querySelector('[data-feature-intro]');
    const toggle = () => document.querySelector<HTMLButtonElement>('[data-task-list-mode-toggle]');
    const view = render(<Harness isCollapsed={false} />);
    expect(toggle()).toBeNull();
    view.rerender(<Harness isCollapsed={false} isRail ownsTopNav />);
    expect(toggle()).toBeNull();
    view.rerender(<Harness isCollapsed={false} ownsTopNav />);
    expect(toggle()!.getAttribute('aria-pressed')).toBe('false');
    expect(toggle()!.getAttribute('data-mode')).toBe('tasks');
    expect(toggle()!.querySelector('[data-mode-icon="inbox"] svg')).not.toBeNull();
    expect(toggle()!.querySelector('[data-mode-icon="tasks"] svg')).not.toBeNull();
    act(() => { fireEvent.click(toggle()!); });
    expect(localStorage.getItem('sidebar.taskListMode')).toBe('inbox');
    expect(toggle()!.getAttribute('aria-pressed')).toBe('true');
    expect(toggle()!.getAttribute('data-mode')).toBe('inbox');
    expect(intro()).not.toBeNull();
    act(() => { fireEvent.keyDown(intro()!, { key: 'Escape' }); });
    expect(intro()).toBeNull();
    act(() => { fireEvent.click(toggle()!); });
    expect(localStorage.getItem('sidebar.taskListMode')).toBe('tasks');
    expect(toggle()!.getAttribute('data-mode')).toBe('tasks');
    act(() => { fireEvent.click(toggle()!); });
    expect(intro()).toBeNull();
  });
});
