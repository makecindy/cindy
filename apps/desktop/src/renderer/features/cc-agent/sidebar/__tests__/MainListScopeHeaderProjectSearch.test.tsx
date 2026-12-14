// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { ChevronsUpDown } from 'lucide-react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useTaskListMode } from '@/hooks/useTaskListMode';
import { consumePendingProjectFocus, requestProjectFocus, useProjectLocated } from '@/state/pendingProjectFocus';
import type { UseSidebarFilterReturn } from '../../hooks/useSidebarFilter';
import { useSidebarProjectFocus } from '../../hooks/useSidebarProjectFocus';
import type { ProjectNode } from '../../lib/projectGrouping';
import {
  mergeFocusableSidebarProjects,
  prepareSidebarFiltersForProjectLocate,
  type LocateProjectFilterControls,
} from '../../lib/sidebarProjectSearch';
import { MainListScopeHeader, type MainListScopeHeaderProjectSearch } from '../MainListScopeHeader';
import { resetSidebarDeviceViewForTest } from '../deviceViewPrefs';

const mocks = vi.hoisted(() => ({ navigateToView: vi.fn(), toastWarning: vi.fn(), storage: new Map<string, string>(), t: (key: string) => key }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.t }) }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'owner-1' }), useOptionalAuthDeviceId: () => null }));
vi.mock('@/lib/sidebarOwnerStorage', () => ({
  readSidebarOwnerStorage: (k: string, o: string | null) => mocks.storage.get(`${k}:${o}`) ?? null,
  writeSidebarOwnerStorage: (k: string, o: string | null, v: string) => { mocks.storage.set(`${k}:${o}`, v); return true; },
  sidebarOwnerStorageKey: (k: string, o: string) => `${k}:${o}`,
}));
vi.mock('@/features/device-link/useMachineSwitcher', () => ({
  useMachineSwitcher: () => ({ devices: [], selectedDeviceId: 'all', select: vi.fn(), toggle: vi.fn() }),
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: () => undefined,
  useInitialRemoteRecentWorkdirsLoading: () => new Map(),
}));
vi.mock('@/hooks/useActiveMainView', () => ({ useActiveMainView: () => ({ navigateToView: mocks.navigateToView }) }));
vi.mock('@/lib/toast', () => ({ toast: { warning: mocks.toastWarning } }));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ text, children }: { text?: React.ReactNode; children: React.ReactNode }) =>
    typeof text === 'string' ? <span data-tip={text}>{children}</span> : <>{children}</>,
}));
vi.mock('../MachineSwitcherMenu', () => ({ MachineSwitcherMenu: () => <span>all-tasks-menu</span> }));
vi.mock('../SidebarFilterPopover', () => ({ SidebarFilterPopover: () => <button type="button">display-settings</button> }));

const TRIGGER = 'ccAgent.sidebar.projectSearch.trigger';
const PLACEHOLDER = 'ccAgent.sidebar.projectSearch.placeholder';
const RESULTS = 'ccAgent.sidebar.projectSearch.resultsAria';
const RESTORE = 'ccAgent.sidebar.projectSearch.restoreAndLocate';

function makeProject(index: number, overrides: Partial<ProjectNode> = {}): ProjectNode {
  const workingDir = overrides.workingDir ?? `/Users/dev/proj-${String(index).padStart(3, '0')}`;
  return {
    projectKey: overrides.projectKey ?? `local:${workingDir}`, scope: 'local', workingDir,
    remoteHostId: null, deviceLinkDeviceId: null, deviceLinkDeviceName: null, deviceLinkConnectionStatus: null,
    displayName: `Project ${String(index).padStart(3, '0')}`, segments: 1, sessions: [],
    latestActivityAt: '2026-12-01T10:00:00.000Z', ...overrides,
  };
}

function renderSearchHeader(projectSearch: MainListScopeHeaderProjectSearch, allKnownProjects: ProjectNode[] = []) {
  const filter = { status: 'active', projects: 'all', vendor: 'all', lastActivity: 'all', creators: 'all', hideAutomations: false, hideTaskCreated: false } as UseSidebarFilterReturn;
  return render(
    <MemoryRouter initialEntries={['/cc-agent/new']}>
      <MainListScopeHeader filter={filter} allKnownProjects={allKnownProjects} hasRemoteDevices={false}
        fold={{ label: 'fold', Icon: ChevronsUpDown, onClick: vi.fn(), disabled: false }} projectSearch={projectSearch} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  mocks.storage.clear();
  resetSidebarDeviceViewForTest();
  consumePendingProjectFocus();
  const listMode = renderHook(useTaskListMode);
  act(() => listMode.result.current.setMode('tasks'));
  vi.clearAllMocks();
});
afterEach(() => { consumePendingProjectFocus(); vi.unstubAllGlobals(); cleanup(); });

describe('MainListScopeHeader inline project quick search', () => {
  it('expands compact inline input, filters 120+ projects by alias, and locates visible matches via click or keyboard without opening a dialog or draft', () => {
    const projects = Array.from({ length: 120 }, (_, i) => makeProject(i + 1));
    projects[104] = makeProject(105, { displayName: 'Checkout Alias', workingDir: '/Users/dev/repos/checkout-service' });
    const onLocateProject = vi.fn();
    const onRestoreAndLocateProject = vi.fn().mockResolvedValue(true);
    renderSearchHeader({ searchableProjects: projects, hiddenProjectKeys: new Set(), projectKeyScope: 'darwin', onLocateProject, onRestoreAndLocateProject }, projects);

    fireEvent.click(screen.getByRole('button', { name: TRIGGER }));
    expect(screen.queryByRole('dialog')).toBeNull();
    const input = screen.getByRole('textbox', { name: PLACEHOLDER });
    expect(document.activeElement).toBe(input);

    fireEvent.change(input, { target: { value: 'no-such-project-xyz' } });
    expect(screen.getByText('ccAgent.sidebar.projectSearch.empty')).toBeTruthy();

    fireEvent.change(input, { target: { value: 'checkout alias' } });
    fireEvent.click(within(screen.getByRole('region', { name: RESULTS })).getByRole('button', { name: /Checkout Alias/ }));
    expect(onLocateProject).toHaveBeenCalledWith(projects[104]);
    expect(onRestoreAndLocateProject).not.toHaveBeenCalled();
    expect(mocks.navigateToView).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox', { name: PLACEHOLDER })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: TRIGGER }));
    const kbInput = screen.getByRole('textbox', { name: PLACEHOLDER });
    fireEvent.change(kbInput, { target: { value: 'Project 00' } });
    fireEvent.keyDown(kbInput, { key: 'ArrowDown' });
    fireEvent.keyDown(kbInput, { key: 'Enter' });
    expect(onLocateProject).toHaveBeenLastCalledWith(projects[1]);
  });

  it('requires explicit Restore & locate for hidden projects and never mutates hidden state on search, Enter, clear, close, or Escape', async () => {
    const visible = makeProject(1, { displayName: 'Visible Portal' });
    const hidden = makeProject(2, { displayName: 'Hidden Vault', workingDir: '/Users/dev/secret-vault' });
    const hiddenKeys = new Set<string>([hidden.projectKey]);
    const onLocateProject = vi.fn();
    const onRestoreAndLocateProject = vi.fn().mockResolvedValue(true);
    renderSearchHeader({ searchableProjects: [visible, hidden], hiddenProjectKeys: hiddenKeys, projectKeyScope: 'darwin', onLocateProject, onRestoreAndLocateProject }, [visible]);

    fireEvent.click(screen.getByRole('button', { name: TRIGGER }));
    const input = screen.getByRole('textbox', { name: PLACEHOLDER });
    fireEvent.change(input, { target: { value: 'Hidden Vault' } });
    expect(within(screen.getByRole('region', { name: RESULTS })).getByText('ccAgent.sidebar.projectSearch.hiddenBadge')).toBeTruthy();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onLocateProject).not.toHaveBeenCalled();
    expect(onRestoreAndLocateProject).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'commonUi.clearSearch' }));
    expect(screen.queryByRole('region', { name: RESULTS })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.projectSearch.close' }));
    expect(screen.queryByRole('textbox', { name: PLACEHOLDER })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: TRIGGER }));
    const secondInput = screen.getByRole('textbox', { name: PLACEHOLDER });
    fireEvent.change(secondInput, { target: { value: 'Hidden Vault' } });
    fireEvent.keyDown(secondInput, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: PLACEHOLDER })).toBeNull();
    expect(onRestoreAndLocateProject).not.toHaveBeenCalled();
    expect(hiddenKeys.has(hidden.projectKey)).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: TRIGGER }));
    fireEvent.change(screen.getByRole('textbox', { name: PLACEHOLDER }), { target: { value: 'Hidden Vault' } });
    fireEvent.click(screen.getByRole('button', { name: RESTORE }));
    await waitFor(() => expect(onRestoreAndLocateProject).toHaveBeenCalledWith(hidden));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: PLACEHOLDER })).toBeNull());
  });

  it('keeps search open when restore fails and hides search in inbox mode', async () => {
    const hidden = makeProject(1, { displayName: 'Locked Repo' });
    const onRestoreAndLocateProject = vi.fn().mockResolvedValue(false);
    renderSearchHeader({ searchableProjects: [hidden], hiddenProjectKeys: new Set([hidden.projectKey]), projectKeyScope: 'darwin', onLocateProject: vi.fn(), onRestoreAndLocateProject });

    fireEvent.click(screen.getByRole('button', { name: TRIGGER }));
    fireEvent.change(screen.getByRole('textbox', { name: PLACEHOLDER }), { target: { value: 'Locked Repo' } });
    fireEvent.click(screen.getByRole('button', { name: RESTORE }));
    await waitFor(() => expect(onRestoreAndLocateProject).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('textbox', { name: PLACEHOLDER })).toBeTruthy();

    const listMode = renderHook(useTaskListMode);
    act(() => listMode.result.current.setMode('inbox'));
    expect(screen.queryByRole('button', { name: TRIGGER })).toBeNull();
    expect(screen.queryByRole('textbox', { name: PLACEHOLDER })).toBeNull();
  });

  it('expands, scrolls, and highlights a located project via useSidebarProjectFocus', async () => {
    const target = makeProject(88, { displayName: 'Core Engine', workingDir: '/Users/dev/core-engine' });
    const scrollTo = vi.fn();
    const expand = vi.fn();
    const container = document.createElement('div');
    container.scrollTo = scrollTo;
    container.getBoundingClientRect = () => ({ top: 0, bottom: 200, left: 0, right: 240, width: 240, height: 200, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    const projectEl = document.createElement('div');
    projectEl.setAttribute('data-project-workingdir', target.projectKey);
    projectEl.getBoundingClientRect = () => ({ top: 480, bottom: 512, left: 0, right: 240, width: 240, height: 32, x: 0, y: 480, toJSON: () => ({}) }) as DOMRect;
    container.appendChild(projectEl);
    document.body.appendChild(container);
    try {
      const locatedHook = renderHook(() => useProjectLocated(target.projectKey));
      renderHook(() => useSidebarProjectFocus({
        projects: [target], projectKeyScope: 'darwin', expand, sidebarScrollRef: { current: container },
        selectedMachineId: 'all', isLoadingSessions: false, isLoadingSidebarSessions: false,
      }));
      renderSearchHeader({
        searchableProjects: [target], hiddenProjectKeys: new Set(), projectKeyScope: 'darwin',
        onLocateProject: (project) => { expand(project.projectKey); requestProjectFocus(project.projectKey); },
        onRestoreAndLocateProject: vi.fn().mockResolvedValue(true),
      }, [target]);

      fireEvent.click(screen.getByRole('button', { name: TRIGGER }));
      fireEvent.change(screen.getByRole('textbox', { name: PLACEHOLDER }), { target: { value: 'Core Engine' } });
      fireEvent.click(screen.getByRole('button', { name: /Core Engine/ }));
      expect(expand).toHaveBeenCalledWith(target.projectKey);
      await waitFor(() => expect(locatedHook.result.current).toBe(true));
      expect(scrollTo).toHaveBeenCalled();
      expect(mocks.toastWarning).not.toHaveBeenCalled();
    } finally { container.remove(); }
  });

  it('clears active content filters before focusing a project excluded by lastActivity/vendor/creators', async () => {
    const target = makeProject(91, { displayName: 'Filtered Repo', workingDir: '/Users/dev/filtered-repo' });
    const expand = vi.fn();
    let lastActivity: '1d' | 'all' = '1d';
    let vendor: 'all' | string[] = ['codex'];
    let creators: 'all' | string[] = ['bot-1'];
    const ensureProjectIncluded = vi.fn();
    const filterControls: LocateProjectFilterControls = {
      groupBy: 'project', projects: ['local:/other'], lastActivity, creators, vendor, hideAutomations: false, hideTaskCreated: false,
      setGroupBy: vi.fn(), ensureProjectIncluded,
      setLastActivity: (next) => { lastActivity = next as '1d' | 'all'; },
      setCreatorsAll: () => { creators = 'all'; },
      setVendor: (next) => { vendor = next; },
      setHideAutomations: vi.fn(), setHideTaskCreated: vi.fn(),
    };
    const focusHook = renderHook(
      ({ active }: { active: boolean }) => useSidebarProjectFocus({
        projects: active ? [target] : [], projectKeyScope: 'darwin', expand,
        sidebarScrollRef: { current: null }, selectedMachineId: 'all', isLoadingSessions: false, isLoadingSidebarSessions: false,
      }),
      { initialProps: { active: false } },
    );
    const locatedHook = renderHook(() => useProjectLocated(target.projectKey));
    renderSearchHeader({
      searchableProjects: [target], hiddenProjectKeys: new Set(), projectKeyScope: 'darwin',
      onLocateProject: (project) => {
        prepareSidebarFiltersForProjectLocate({
          projectKey: project.projectKey, filter: filterControls, isPinned: false,
          inFilteredGroups: lastActivity === 'all' && creators === 'all', matchesVendor: vendor === 'all',
        });
        focusHook.rerender({ active: lastActivity === 'all' && creators === 'all' && vendor === 'all' });
        expand(project.projectKey);
        requestProjectFocus(project.projectKey);
      },
      onRestoreAndLocateProject: vi.fn().mockResolvedValue(true),
    }, [target]);

    fireEvent.click(screen.getByRole('button', { name: TRIGGER }));
    fireEvent.change(screen.getByRole('textbox', { name: PLACEHOLDER }), { target: { value: 'Filtered Repo' } });
    fireEvent.click(screen.getByRole('button', { name: /Filtered Repo/ }));

    expect(ensureProjectIncluded).toHaveBeenCalledWith(target.projectKey);
    expect(lastActivity).toBe('all');
    expect(vendor).toBe('all');
    expect(creators).toBe('all');
    expect(expand).toHaveBeenCalledWith(target.projectKey);
    await waitFor(() => expect(locatedHook.result.current).toBe(true));
    expect(mocks.toastWarning).not.toHaveBeenCalled();
  });

  it('locates a pinned project excluded by active content filters without clearing filters or warning', async () => {
    const pinned = makeProject(92, { displayName: 'Pinned Core', workingDir: '/Users/dev/pinned-core' });
    const expand = vi.fn();
    const setLastActivity = vi.fn();
    const setVendor = vi.fn();
    const setCreatorsAll = vi.fn();
    const filterControls: LocateProjectFilterControls = {
      groupBy: 'project', projects: 'all', lastActivity: '1d', creators: ['bot-1'], vendor: ['codex'],
      hideAutomations: true, hideTaskCreated: true,
      setGroupBy: vi.fn(), ensureProjectIncluded: vi.fn(), setLastActivity, setCreatorsAll, setVendor,
      setHideAutomations: vi.fn(), setHideTaskCreated: vi.fn(),
    };
    const locatedHook = renderHook(() => useProjectLocated(pinned.projectKey));
    renderHook(() => useSidebarProjectFocus({
      projects: mergeFocusableSidebarProjects([], [pinned], 'darwin'),
      projectKeyScope: 'darwin', expand, sidebarScrollRef: { current: null },
      selectedMachineId: 'all', isLoadingSessions: false, isLoadingSidebarSessions: false,
    }));
    renderSearchHeader({
      searchableProjects: [pinned], hiddenProjectKeys: new Set(), projectKeyScope: 'darwin',
      onLocateProject: (project) => {
        prepareSidebarFiltersForProjectLocate({
          projectKey: project.projectKey, filter: filterControls, isPinned: true,
          inFilteredGroups: false, matchesVendor: false,
        });
        expand(project.projectKey);
        requestProjectFocus(project.projectKey);
      },
      onRestoreAndLocateProject: vi.fn().mockResolvedValue(true),
    }, [pinned]);

    fireEvent.click(screen.getByRole('button', { name: TRIGGER }));
    fireEvent.change(screen.getByRole('textbox', { name: PLACEHOLDER }), { target: { value: 'Pinned Core' } });
    fireEvent.click(screen.getByRole('button', { name: /Pinned Core/ }));

    expect(setLastActivity).not.toHaveBeenCalled();
    expect(setVendor).not.toHaveBeenCalled();
    expect(setCreatorsAll).not.toHaveBeenCalled();
    expect(expand).toHaveBeenCalledWith(pinned.projectKey);
    await waitFor(() => expect(locatedHook.result.current).toBe(true));
    expect(mocks.toastWarning).not.toHaveBeenCalled();
  });
});
