// @vitest-environment jsdom

import { MemoryRouter } from 'react-router-dom';
import { useLayoutEffect, useMemo, type ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FeatureSidebarSlotProvider,
  useOwnTopNavScrollableRows,
  useRegisterSidebarUpper,
} from '@/features/feature-context';
import type { ProjectNode } from '@/features/cc-agent/lib/projectGrouping';
import {
  registerSidebarProjectRestoreHandler,
  requestSidebarProjectRestore,
} from '@/features/cc-agent/lib/sidebarProjectRestore';
import type { SidebarPeekState } from '@/hooks/useSidebarPeek';
import {
  setHeaderProjectMenu,
  setProjectFolderRegistration,
  setProjectSettings,
} from '@/state/headerProjectMenu';
import { Sidebar } from '../Sidebar';

const mocks = vi.hoisted(() => ({
  isSecondaryWindow: true,
  peerInboxAvailable: false,
  openSearchModal: vi.fn(),
  searchModalOpen: false,
}));

vi.mock('@/lib/secondaryWindow', () => ({
  isSecondaryWindow: () => mocks.isSecondaryWindow,
}));

vi.mock('@/features/peer-inbox/usePeerInbox', () => ({
  usePeerInbox: () => ({
    snapshot: mocks.peerInboxAvailable
      ? { available: true, unreadCount: 0, latestAt: null, threads: [] }
      : null,
  }),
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
  useOptionalConversationSearchContext: () => ({
    modalOpen: mocks.searchModalOpen,
    openModal: mocks.openSearchModal,
    closeModal: vi.fn(),
  }),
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
  ChromeIconButton: ({
    tooltip: _tooltip,
    tooltipShortcut: _shortcut,
    tooltipSide: _side,
    ...props
  }: Record<string, unknown>) => (
    <button type="button" {...props} />
  ),
}));

function UpperProbe() {
  return <div data-testid="sidebar-upper" />;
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
    mocks.peerInboxAvailable = false;
    mocks.searchModalOpen = false;
    mocks.openSearchModal.mockClear();
  });

  afterEach(() => {
    setHeaderProjectMenu(null);
    setProjectSettings(null);
    setProjectFolderRegistration(null);
  });

  it('does not mount hidden task-list content until a secondary sidebar expands', () => {
    const view = render(<Harness isCollapsed />);

    expect(screen.queryByTestId('conversation-search-provider')).toBeNull();
    expect(screen.queryByTestId('sidebar-upper')).toBeNull();

    view.rerender(<Harness isCollapsed={false} />);

    expect(screen.getByTestId('conversation-search-provider')).toBeTruthy();
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();
  });

  it('retains the same navigation through the docked width transition and releases it when hidden', async () => {
    const view = render(<Harness isCollapsed={false} />);
    const upper = screen.getByTestId('sidebar-upper');
    const nav = screen.getByTestId('sidebar-top-nav');
    const collapse = Promise.withResolvers<void>();
    const other = Promise.withResolvers<void>();
    Object.defineProperty(screen.getByRole('complementary'), 'getAnimations', {
      value: () => [
        { transitionProperty: 'opacity', finished: other.promise },
        { transitionProperty: 'width', finished: collapse.promise },
      ],
    });

    view.rerender(<Harness isCollapsed />);
    expect(screen.getByTestId('sidebar-upper')).toBe(upper);
    expect(screen.getByTestId('sidebar-top-nav')).toBe(nav);
    expect(nav.closest('aside')?.hasAttribute('inert')).toBe(true);

    await act(async () => collapse.resolve());
    expect(screen.queryByTestId('sidebar-upper')).toBeNull();
    expect(screen.queryByTestId('sidebar-top-nav')).toBeNull();
    other.resolve();
  });

  it('ignores a canceled collapse after reopening, including during the next collapse', async () => {
    const view = render(<Harness isCollapsed={false} />);
    const upper = screen.getByTestId('sidebar-upper');
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    let current = first;
    Object.defineProperty(screen.getByRole('complementary'), 'getAnimations', {
      value: () => [{ transitionProperty: 'width', finished: current.promise }],
    });

    view.rerender(<Harness isCollapsed />);
    view.rerender(<Harness isCollapsed={false} />);
    expect(screen.getByTestId('sidebar-upper')).toBe(upper);
    expect(upper.closest('aside')?.hasAttribute('inert')).toBe(false);
    current = second;
    view.rerender(<Harness isCollapsed />);
    await act(async () => first.reject(new DOMException('Canceled', 'AbortError')));
    expect(screen.getByTestId('sidebar-upper')).toBe(upper);
    await act(async () => second.reject(new DOMException('Canceled', 'AbortError')));
    expect(screen.queryByTestId('sidebar-upper')).toBeNull();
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

  it('unmounts feature content when the primary window sidebar collapses and remounts on expand, rail, or peek', () => {
    mocks.isSecondaryWindow = false;

    const view = render(<Harness isCollapsed />);

    expect(screen.queryByTestId('conversation-search-provider')).toBeNull();
    expect(screen.queryByTestId('sidebar-upper')).toBeNull();

    view.rerender(<Harness isCollapsed={false} />);
    expect(screen.getByTestId('conversation-search-provider')).toBeTruthy();
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();

    view.rerender(<Harness isCollapsed={false} isRail />);
    expect(screen.getByTestId('conversation-search-provider')).toBeTruthy();
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();

    view.rerender(<Harness isCollapsed peekState="peeking" />);
    expect(screen.getByTestId('conversation-search-provider')).toBeTruthy();
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();

    view.rerender(<Harness isCollapsed />);
    expect(screen.queryByTestId('conversation-search-provider')).toBeNull();
    expect(screen.queryByTestId('sidebar-upper')).toBeNull();
  });

  it('mounts feature content transiently in a collapsed primary window for header project actions and releases it afterward', () => {
    mocks.isSecondaryWindow = false;
    const project = { projectKey: 'local:/workspace/cindy' } as ProjectNode;

    render(<Harness isCollapsed />);
    expect(screen.queryByTestId('sidebar-upper')).toBeNull();

    act(() => {
      setHeaderProjectMenu({ project, anchor: document.createElement('button') });
    });
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();

    act(() => {
      setHeaderProjectMenu(null);
    });
    expect(screen.queryByTestId('sidebar-upper')).toBeNull();

    act(() => {
      setProjectSettings(project);
    });
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();

    act(() => {
      setProjectSettings(null);
    });
    expect(screen.queryByTestId('sidebar-upper')).toBeNull();

    act(() => {
      setProjectFolderRegistration({
        directory: '/workspace/cindy',
        projectGrantScope: 'scope-1',
        owner: { dataOwnerId: 'owner-1', generation: 1 },
      });
    });
    expect(screen.getByTestId('sidebar-upper')).toBeTruthy();

    act(() => {
      setProjectFolderRegistration(null);
    });
    expect(screen.queryByTestId('sidebar-upper')).toBeNull();
  });

  it.each([false, true])(
    'mounts the restore owner on demand while collapsed (secondary=%s) and unmounts after completion',
    async (secondary) => {
      mocks.isSecondaryWindow = secondary;
      let resolveRestore!: (restored: boolean) => void;
      const restoreHandler = vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            resolveRestore = resolve;
          }),
      );

      function RestoreOwner() {
        useLayoutEffect(() => registerSidebarProjectRestoreHandler(restoreHandler), []);
        return <div data-testid="restore-owner" />;
      }

      function RegisterRestoreOwner() {
        const upper = useMemo(() => <RestoreOwner />, []);
        useRegisterSidebarUpper(upper);
        return null;
      }

      render(
        <FeatureSidebarSlotProvider isCollapsed>
          <RegisterRestoreOwner />
          <Sidebar isCollapsed />
        </FeatureSidebarSlotProvider>,
      );

      expect(screen.queryByTestId('restore-owner')).toBeNull();

      let pendingRestore!: Promise<boolean>;
      act(() => {
        pendingRestore = requestSidebarProjectRestore('local:/workspace/cindy');
      });

      await waitFor(() => {
        expect(screen.getByTestId('restore-owner')).toBeTruthy();
      });
      expect(restoreHandler).toHaveBeenCalledWith('local:/workspace/cindy');

      await act(async () => {
        resolveRestore(true);
        await expect(pendingRestore).resolves.toBe(true);
      });

      await waitFor(() => {
        expect(screen.queryByTestId('restore-owner')).toBeNull();
      });
    },
  );

  it('settles on-demand project restore to false and unmounts when upper content registers no handler', async () => {
    mocks.isSecondaryWindow = false;
    render(<Harness isCollapsed />);
    expect(screen.queryByTestId('sidebar-upper')).toBeNull();

    let result = true;
    await act(async () => {
      result = await requestSidebarProjectRestore('local:/workspace/cindy');
    });

    expect(result).toBe(false);
    expect(screen.queryByTestId('sidebar-upper')).toBeNull();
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
    const view = render(<Harness isCollapsed={false} />, { wrapper: MemoryRouter });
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

  it('places the icon-only search trigger to the left of the notification bell and opens the search modal on click', () => {
    mocks.isSecondaryWindow = false;
    mocks.peerInboxAvailable = true;
    render(<Harness isCollapsed={false} ownsTopNav />, { wrapper: MemoryRouter });

    const searchBtn = document.querySelector<HTMLButtonElement>('[data-sidebar-search-button]');
    const bellBtn = document.querySelector<HTMLButtonElement>('[data-peer-inbox-bell]');
    const toggleBtn = document.querySelector<HTMLButtonElement>('[data-task-list-mode-toggle]');
    expect(searchBtn).not.toBeNull();
    expect(bellBtn).not.toBeNull();
    expect(toggleBtn).not.toBeNull();
    expect(searchBtn!.textContent).toBe('');
    expect(searchBtn!.querySelector('svg')).not.toBeNull();
    expect(
      Boolean(searchBtn!.compareDocumentPosition(bellBtn!) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(
      Boolean(bellBtn!.compareDocumentPosition(toggleBtn!) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    fireEvent.click(searchBtn!);
    expect(mocks.openSearchModal).toHaveBeenCalledWith({ clearLock: true });
  });
});
