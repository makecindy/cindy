// @vitest-environment jsdom
// #16314: drive the Review opener, maximize control and sidebar shortcut; the
// plugin preference tests do not exercise a built-in tab or the sidebar width.
import { useEffect, useState, useSyncExternalStore } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { openTurnReview } from '@/features/right-sidebar/lib/openTurnReview';
import { _resetStore, getBucket, subscribe } from '@/features/right-sidebar/store';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import { RightSidebar } from '../RightSidebar';
import { RightSidebarMaximize } from '../RightSidebarMaximize';
import { useRememberedPluginMaximize } from '../useRememberedPluginMaximize';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/features/right-sidebar/RightSidebarShell', () => ({ RightSidebarShell: () => null }));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: React.PropsWithChildren) => children,
}));

const sessionId = 'review-task';
function Scene() {
  const bucket = useSyncExternalStore(subscribe, () => getBucket(sessionId));
  const [collapsed, setCollapsed] = useState(true);
  const [maximized, setMaximized] = useState(false);
  const memory = useRememberedPluginMaximize({
    sessionId,
    maximized,
    setMaximized,
    sidebarPresent: true,
    collapsed,
  });
  useEffect(
    () => memory.onActiveTabChange(bucket.activeTabId),
    [memory.onActiveTabChange, bucket.activeTabId],
  );
  useAppShortcut('toggle-right-sidebar', () => {
    if (!collapsed) memory.onUserCollapse();
    setCollapsed(!collapsed);
    return true;
  });
  return (
    <>
      <main hidden={maximized}>
        <button
          onClick={async () => {
            await openTurnReview(sessionId, ['change']);
            setCollapsed(false);
          }}
        >
          Review
        </button>
      </main>
      <RightSidebar
        isCollapsed={collapsed}
        isMaximized={maximized}
        width={520}
        sessionId={sessionId}
        isMac
        workdir=""
        remoteHostId={null}
      />
      <RightSidebarMaximize onMaximize={memory.toggleMaximize} isMaximized={maximized} />
    </>
  );
}

afterEach(() => {
  cleanup();
  _resetStore();
  vi.unstubAllGlobals();
});

it.each([false, true])(
  'restores the Review layout after two sidebar shortcuts (maximized=%s)',
  async (maximize) => {
    vi.stubGlobal('electronAPI', { platform: 'darwin' });
    render(<Scene />);
    fireEvent.click(screen.getByRole('button', { name: 'Review' }));
    const aside = await screen.findByRole('complementary');
    expect(
      getBucket(sessionId).tabs.find((tab) => tab.id === getBucket(sessionId).activeTabId)?.kind,
    ).toBe('review');
    const toggle = () =>
      fireEvent.keyDown(document.body, { key: 'b', code: 'KeyB', metaKey: true, shiftKey: true });
    if (maximize) fireEvent.click(screen.getByLabelText('rightSidebar.tabs.controls.maximizeAria'));
    const checkLayout = () => {
      expect(aside.getAttribute('aria-hidden')).toBeNull();
      expect(aside.classList.contains('flex-1')).toBe(maximize);
      expect(aside.style.width).toBe(maximize ? '' : '520px');
      expect(Boolean(screen.queryByRole('main'))).toBe(!maximize);
    };
    await waitFor(checkLayout);
    toggle();
    expect(aside.getAttribute('aria-hidden')).toBe('true');
    expect(screen.getByRole('main')).toBeTruthy();
    toggle();
    await waitFor(checkLayout);
  },
);
