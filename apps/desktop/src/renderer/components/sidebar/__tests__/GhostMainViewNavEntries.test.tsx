/** @vitest-environment jsdom */

import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { __ingestGhostBadgeForTest, __resetGhostUnreadForTest } from '@/cindy-brain/ghostUnreadStore';

const items = [
  {
    ghostId: 'alpha',
    instanceId: 'alpha',
    title: 'Alpha',
    icon: 'puzzle',
    manifest: { id: 'alpha', name: 'Alpha Plugin' },
    installedGhost: {},
  },
  {
    ghostId: 'workspace',
    instanceId: '_ns__team__workspace',
    title: 'Workspace',
    icon: 'globe',
    manifest: { id: 'workspace', name: 'Workspace Plugin' },
    installedGhost: {},
  },
];

vi.mock('@/cindy-brain/ghostMainViews', () => ({
  useGhostMainViews: () => ({ declared: items, routeCapable: items, sidebarVisible: items }),
}));
const placementMock = vi.hoisted(() => ({
  target: 'page' as 'page' | 'sidebar' | 'window',
  focusExistingPluginTab: vi.fn(() => false),
  openPluginInSidebar: vi.fn(),
  openPluginInWindow: vi.fn(),
  resetPluginPlacementAndReturn: vi.fn(),
  hasMemory: false,
}));
vi.mock('@/features/right-sidebar/globalTabs', () => ({
  hasPluginPlacementMemory: () => placementMock.hasMemory,
  useGlobalTabs: () => [],
}));
vi.mock('@/features/right-sidebar/tabGroups', () => ({
  useTabGroupAssignments: () => ({}),
}));
vi.mock('@/features/right-sidebar/pluginPlacement', () => ({
  resolvePluginOpenTarget: () => placementMock.target,
  focusExistingPluginTab: placementMock.focusExistingPluginTab,
  openPluginInSidebar: placementMock.openPluginInSidebar,
  openPluginInWindow: placementMock.openPluginInWindow,
  resetPluginPlacementAndReturn: placementMock.resetPluginPlacementAndReturn,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { name?: string }) =>
      key === 'settings.ghosts.page.manageAria' ? `Manage ${options?.name}` : key,
  }),
}));

import { GhostMainViewNavEntries } from '../GhostMainViewNavEntries';

afterEach(__resetGhostUnreadForTest);

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

describe('GhostMainViewNavEntries', () => {
  it('renders the shared order, active state and encoded navigation', () => {
    render(
      <MemoryRouter initialEntries={['/apps/alpha']}>
        <Routes>
          <Route
            path="*"
            element={
              <>
                <GhostMainViewNavEntries variant="row" />
                <LocationProbe />
              </>
            }
          />
        </Routes>
      </MemoryRouter>,
    );

    const alphaButton = screen.getByRole('button', { name: 'Alpha' });
    const workspaceButton = screen.getByRole('button', { name: 'Workspace' });
    expect(alphaButton.getAttribute('aria-current')).toBe('page');
    expect(alphaButton.getAttribute('title')).toBe('Alpha');
    expect(alphaButton.getAttribute('data-native-title')).toBe('truncated-text');
    expect(alphaButton.querySelector('.lucide-puzzle')).toBeTruthy();
    expect(workspaceButton.querySelector('.lucide-globe')).toBeTruthy();
    expect(alphaButton.querySelector('svg')?.getAttribute('width')).toBe('15');
    expect(alphaButton.querySelector('img')).toBeNull();

    fireEvent.click(workspaceButton);
    expect(screen.getByTestId('location').textContent).toBe('/apps/_ns__team__workspace');

    const manageAlphaButton = screen.getByRole('button', { name: 'Manage Alpha Plugin' });
    expect(manageAlphaButton.querySelector('.lucide-sliders-horizontal')).toBeTruthy();
    fireEvent.click(manageAlphaButton);
    expect(screen.getByTestId('location').textContent).toBe('/settings?tab=ghosts&ghost=alpha');
  });

  it.each(['row', 'rail'] as const)('tracks the exact plugin instance badge in the %s', (variant) => {
    render(
      <MemoryRouter initialEntries={['/apps/alpha']}>
        <GhostMainViewNavEntries variant={variant} />
      </MemoryRouter>,
    );
    const workspace = screen.getByRole('button', { name: 'Workspace' });
    const alpha = screen.getByRole('button', { name: 'Alpha' });
    const dot = '[class*="--card-status-done"]';
    expect(workspace.querySelector(dot)).toBeNull();

    act(() => {
      __ingestGhostBadgeForTest(items[1].ghostId, { unread: true, summary: 'Wrong instance' });
    });
    expect(workspace.querySelector(dot)).toBeNull();

    act(() => {
      __ingestGhostBadgeForTest(items[1].instanceId, { unread: true, summary: 'Two new updates' });
    });
    expect(workspace.querySelector(dot)).toBeTruthy();
    expect(alpha.querySelector(dot)).toBeNull();
    expect(workspace.getAttribute('aria-description')).toBe('bots.avatarStatus.unread');
    if (variant === 'row') expect(workspace.getAttribute('title')).toBe('Workspace');

    fireEvent.click(workspace);
    expect(workspace.querySelector(dot)).toBeTruthy();

    const actionDot = '[class*="--card-status-error"]';
    act(() => {
      __ingestGhostBadgeForTest(items[1].instanceId, { unread: true, needsAction: true });
    });
    expect(workspace.querySelector(dot)).toBeNull();
    expect(workspace.querySelector(actionDot)).toBeTruthy();
    expect(alpha.querySelector(actionDot)).toBeNull();

    act(() => {
      __ingestGhostBadgeForTest(items[1].instanceId, { unread: false });
    });
    expect(workspace.querySelector(dot)).toBeNull();
    expect(workspace.querySelector(actionDot)).toBeNull();
    expect(workspace.getAttribute('aria-description')).toBeNull();
  });

  it('offers page / sidebar / window from the context menu and resets placement when remembered', () => {
    placementMock.hasMemory = true;
    render(
      <MemoryRouter initialEntries={['/apps/alpha']}>
        <Routes>
          <Route path="*" element={<GhostMainViewNavEntries variant="row" />} />
        </Routes>
      </MemoryRouter>,
    );
    const entry = screen.getByRole('button', { name: 'Workspace' });
    fireEvent.contextMenu(entry);
    fireEvent.click(screen.getByText('ghostMainView.openInSidebar'));
    expect(placementMock.openPluginInSidebar).toHaveBeenCalledWith(items[1].installedGhost);
    fireEvent.contextMenu(entry);
    fireEvent.click(screen.getByText('ghostMainView.openInWindow'));
    expect(placementMock.openPluginInWindow).toHaveBeenCalledWith(items[1].installedGhost);
    fireEvent.contextMenu(entry);
    fireEvent.click(screen.getByText('ghostMainView.resetPlacement'));
    expect(placementMock.resetPluginPlacementAndReturn).toHaveBeenCalledWith(items[1].installedGhost);
    placementMock.hasMemory = false;
  });

  it('routes a click by the resolved open target and focuses an existing tab instead of reopening', () => {
    const view = render(
      <MemoryRouter initialEntries={['/apps/alpha']}>
        <Routes>
          <Route
            path="*"
            element={
              <>
                <GhostMainViewNavEntries variant="row" />
                <LocationProbe />
              </>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    const entry = () => screen.getByRole('button', { name: 'Workspace' });
    placementMock.target = 'window';
    fireEvent.click(entry());
    expect(placementMock.openPluginInWindow).toHaveBeenCalledWith(items[1].installedGhost);
    expect(screen.getByTestId('location').textContent).toBe('/apps/alpha');

    placementMock.target = 'sidebar';
    fireEvent.click(entry());
    expect(placementMock.openPluginInSidebar).toHaveBeenCalledWith(items[1].installedGhost);

    placementMock.focusExistingPluginTab.mockReturnValueOnce(true);
    placementMock.openPluginInSidebar.mockClear();
    fireEvent.click(entry());
    expect(placementMock.openPluginInSidebar).not.toHaveBeenCalled();

    placementMock.target = 'page';
    fireEvent.click(entry());
    expect(screen.getByTestId('location').textContent).toBe('/apps/_ns__team__workspace');
    view.unmount();
  });

  it('uses the native 18px rail icon geometry without a fallback tile', () => {
    render(
      <MemoryRouter initialEntries={['/apps/alpha']}>
        <GhostMainViewNavEntries variant="rail" />
      </MemoryRouter>,
    );

    const railIcon = screen.getByRole('button', { name: 'Alpha' }).querySelector('svg');
    expect(railIcon?.classList.contains('lucide-puzzle')).toBe(true);
    expect(railIcon?.getAttribute('width')).toBe('18');
  });
});
